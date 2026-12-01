// Phase 7.4: failures that happen only in the backend. They go into the same
// collection, in the same shape and with the same record ids, as the ones
// python-agent writes (app/observability/monitoring/recorder.py).
//
// A plain function, not an injected service, so recording a failure changes no
// constructor. It does nothing until FailureIngestModule gives it a database
// and while AGENT_MONITORING_ENABLED is off. It never throws and never makes
// its caller wait: records are queued and written one at a time.

import { createHash, randomUUID } from 'crypto';
import { mongo } from 'mongoose';
import { scrub } from '../../common/security/redact';
import { FAILURE_CATEGORIES, FAILURES, monitoringEnabled, RUNS } from '../monitoring.constants';

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export interface FailureContext {
  /** Where it was caught, e.g. 'chat_gateway' or 'cron:renewals'. */
  source: string;
  /** Used when the error itself doesn't say what kind it is. */
  category?: FailureCategory;
  /** The category is what the caller says, whatever the error looks like. */
  forceCategory?: boolean;
  errorCode?: string;
  /** Only ever from a verified token or the server's own records. */
  organizationId?: string | null;
  userId?: string | null;
  executionId?: string | null;
  /** With these three, the execution is looked up in the organization's own records. */
  conversationId?: string | null;
  since?: Date;
  /** Skip when an execution record exists: python-agent recorded this one. */
  unlessExecution?: boolean;
  /** The same event reported twice is counted once. */
  eventId?: string;
  /** Replaces the error's own text. */
  message?: string;
}

export interface FailureDatabase {
  /** Null while there is no usable connection. */
  collection(name: string): mongo.Collection<mongo.BSON.Document> | null;
}

const MAX_QUEUE = 500;
const MAX_EVENTS = 50;
const RETRY_MS = 15_000;
// An outage raises the same error many times a second. With no execution to tie
// them to, one write every half minute is enough to show it.
const REPEAT_MS = 30_000;
const MESSAGE_LIMIT = 300;
const LOOKBACK_MS = 5_000;

interface Pending {
  at: Date;
  context: FailureContext;
  details: { category: FailureCategory; errorType: string; errorCode: string; statusCode: number | null; message: string };
}

let database: FailureDatabase | null = null;
const queue: Pending[] = [];
const recent = new Map<string, number>();
let reported = new WeakSet<object>();
let draining: Promise<void> | null = null;
let retry: NodeJS.Timeout | null = null;
let indexesReady = false;
export let droppedFailures = 0;

export function configureFailureReporter(source: FailureDatabase | null): void {
  database = source;
  if (!source) resetFailureReporter();
}

export function resetFailureReporter(): void {
  queue.length = 0;
  recent.clear();
  reported = new WeakSet<object>();
  if (retry) clearTimeout(retry);
  retry = null;
  indexesReady = false;
  droppedFailures = 0;
}

function retentionDays(): number {
  const value = Number.parseInt(process.env.AGENT_MONITORING_RETENTION_DAYS ?? '', 10);
  return Number.isFinite(value) ? Math.min(Math.max(value, 1), 730) : 90;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Judged by error names and codes. A database error's text can quote the
 * document it was working on, so its values are cut out. */
export function describeError(error: unknown, context: FailureContext): Pending['details'] {
  const err = (error ?? {}) as any;
  const name = String(err.name || err.constructor?.name || 'Error');
  const status: unknown = err.response?.status ?? (typeof err.getStatus === 'function' ? err.getStatus() : undefined);
  const statusCode = typeof status === 'number' ? status : null;
  const fallback: FailureCategory = context.category ?? 'internal';
  let category = fallback;
  if (!context.forceCategory) {
    if (/^(Mongo|Mongoose|BSON)|^(CastError|VersionError|DocumentNotFoundError)$/.test(name)) category = 'database';
    else if (/^(ReplyError|MaxRetriesPerRequestError|ClusterAllFailedError)$/.test(name)) category = 'redis';
    else if (statusCode === 429) category = 'rate_limit';
  }
  const code =
    context.errorCode ??
    (statusCode ? `http_${statusCode}` : typeof err.code === 'string' || typeof err.code === 'number' ? String(err.code) : name);
  let text = context.message ?? String(err.message ?? (typeof error === 'string' ? error : name));
  if (category === 'database' && context.message === undefined) {
    text = text.replace(/\{[\s\S]*\}/, '{…}').replace(/"[^"]*"/g, '"…"');
  }
  return {
    category,
    errorType: name.slice(0, 80),
    errorCode: code.slice(0, 80),
    statusCode,
    message: scrub(text.slice(0, 8000).replace(/\s+/g, ' ').trim(), MESSAGE_LIMIT),
  };
}

/** The same id python-agent derives for the same failure. */
export function failureId(
  organizationId: string,
  reference: string,
  parts: { category?: string; errorCode?: string; provider?: string; model?: string; tool?: string; agentInstanceId?: string },
): string {
  const keys = ['category', 'errorCode', 'provider', 'model', 'tool', 'agentInstanceId'] as const;
  const joined = [organizationId, reference, ...keys.map((key) => parts[key] || '')].join('\x1f');
  return `err-${createHash('sha256').update(joined, 'utf8').digest('hex').slice(0, 32)}`;
}

export function reportFailure(error: unknown, context: FailureContext): void {
  try {
    if (!database || !monitoringEnabled()) return;
    // One error object passing two boundaries is one failure.
    if (error !== null && typeof error === 'object') {
      if (reported.has(error)) return;
      reported.add(error);
    }
    const at = new Date();
    const details = describeError(error, context);
    if (!context.executionId && !context.conversationId && !context.eventId) {
      const key = [context.organizationId, context.source, details.category, details.errorCode].join('|');
      if (at.getTime() - (recent.get(key) ?? 0) < REPEAT_MS) return;
      recent.set(key, at.getTime());
      if (recent.size > MAX_QUEUE) recent.delete(recent.keys().next().value!);
    }
    if (queue.length >= MAX_QUEUE) {
      droppedFailures++;
      return;
    }
    queue.push({ at, context: { ...context }, details });
    void drain();
  } catch {
    // Telemetry never reaches the code that was already handling an error.
  }
}

/** Waits until what is queued has been written, or can't be for now. */
export async function flushFailures(): Promise<void> {
  await drain();
}

function drain(): Promise<void> {
  if (draining) return draining;
  draining = (async () => {
    // Let the caller finish handling its error first.
    await new Promise((resolve) => setImmediate(resolve));
    while (queue.length) {
      const failures = database?.collection(FAILURES);
      const runs = database?.collection(RUNS);
      if (!failures || !runs) {
        later(); // kept in memory until the database is back
        return;
      }
      const next = queue[0];
      try {
        await write(failures, runs, next);
      } catch (err) {
        if (/ServerSelection|Network|NotConnected|Topology/.test((err as Error).name)) {
          later();
          return;
        }
        droppedFailures++;
      }
      queue.shift();
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      draining = null;
    });
  return draining;
}

function later(): void {
  if (retry) return;
  retry = setTimeout(() => {
    retry = null;
    void drain();
  }, RETRY_MS);
  retry.unref?.();
}

// The same definitions as python-agent's, so whichever service writes first, the
// records still expire. Creating an index that exists does nothing.
async function ensureIndexes(failures: mongo.Collection<mongo.BSON.Document>): Promise<void> {
  if (indexesReady) return;
  indexesReady = true;
  try {
    await failures.createIndex({ createdAt: -1 });
    await failures.createIndex({ organizationId: 1, createdAt: -1 });
    await failures.createIndex({ organizationId: 1, executionId: 1 });
    await failures.createIndex({ executionId: 1 });
    await failures.createIndex({ category: 1, createdAt: -1 });
    await failures.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });
  } catch {
    // a missing index makes reads slower; it doesn't stop the record
  }
}

async function findRun(runs: mongo.Collection<mongo.BSON.Document>, context: FailureContext, at: Date) {
  const organizationId = context.organizationId;
  if (!organizationId) return null;
  if (context.executionId) return runs.findOne({ organizationId, executionId: context.executionId });
  if (!context.conversationId || !context.userId) return null;
  const since = new Date((context.since ?? at).getTime() - LOOKBACK_MS);
  return runs.findOne(
    { organizationId, createdAt: { $gte: since }, userId: context.userId, conversationId: context.conversationId },
    { sort: { createdAt: -1 } },
  );
}

async function write(
  failures: mongo.Collection<mongo.BSON.Document>,
  runs: mongo.Collection<mongo.BSON.Document>,
  { at, context, details }: Pending,
): Promise<void> {
  await ensureIndexes(failures);
  const organizationId = context.organizationId ?? '';
  const run = await findRun(runs, context, at);
  if (run && context.unlessExecution) return;
  const executionId = String(run?.executionId ?? (organizationId ? context.executionId ?? '' : ''));
  // With no execution, one record per failure and hour.
  const reference = executionId || `none:${context.source}:${at.toISOString().slice(0, 13)}`;
  const identity = failureId(organizationId, reference, details);
  const recovery = !run
    ? 'unknown'
    : !run.endedAt
      ? 'pending'
      : run.status === 'completed'
        ? 'recovered'
        : 'unresolved';
  const eventId = context.eventId ?? randomUUID();
  try {
    await failures.updateOne(
      { _id: identity as never, eventIds: { $ne: eventId }, [`eventIds.${MAX_EVENTS - 1}`]: { $exists: false } },
      {
        $setOnInsert: {
          errorId: identity,
          organizationId,
          executionId,
          parentExecutionId: run?.parentExecutionId ?? null,
          executionType: run?.executionType ?? null,
          userId: context.userId ?? run?.userId ?? '',
          agentId: run?.agentId ?? '',
          agentInstanceId: null,
          agentName: '',
          specialist: '',
          provider: '',
          model: '',
          tool: '',
          category: details.category,
          errorType: details.errorType,
          errorCode: details.errorCode,
          statusCode: details.statusCode,
          source: context.source.slice(0, 120),
          createdAt: at,
          firstSeenAt: at,
          expireAt: new Date(at.getTime() + retentionDays() * 86_400_000),
          langfuseTraceId: run?.langfuseTraceId ?? null,
        },
        $set: {
          lastSeenAt: at,
          message: details.message,
          retryCount: 0,
          recoveryStatus: recovery,
          taskCompleted: recovery === 'recovered' ? true : recovery === 'unresolved' ? false : null,
        },
        $addToSet: { eventIds: eventId },
        $inc: { occurrences: 1 },
      },
      { upsert: true },
    );
  } catch (err) {
    // The record exists and this event is already on it, or it is full.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

/**
 * For a @Cron method, written below @Cron: a run that throws is recorded and
 * the error is thrown on exactly as before.
 */
export function ReportsJobFailures(job: string): MethodDecorator {
  return (_target, _key, descriptor: TypedPropertyDescriptor<any>) => {
    const run = descriptor.value;
    descriptor.value = async function (this: unknown, ...args: unknown[]) {
      try {
        return await run.apply(this, args);
      } catch (err) {
        reportFailure(err, { source: `cron:${job}`, category: 'scheduled_task' });
        throw err;
      }
    };
    return descriptor;
  };
}

/** For a catch block inside a scheduled job, with the organization the job's own
 * record belongs to. */
export function reportJobFailure(error: unknown, job: string, organizationId?: string | null): void {
  reportFailure(error, { source: `cron:${job}`, category: 'scheduled_task', organizationId });
}
