// How long the monitoring dashboards take at size, on a real MongoDB.
//
// Runs only when ANALYTICS_PERF_MONGO_URI names a THROWAWAY database whose name
// contains "analytics_perf". Settings:
//   ANALYTICS_PERF_EXECUTIONS  executions to seed (default 100000)
//   ANALYTICS_PERF_DAYS        days they are spread over (default 30)
//   ANALYTICS_PERF_OUT         a JSON file for the timings and the full results,
//                              to compare two versions on the same data
// The data is kept, and reused while the size matches, so a before and after run
// measure the same rows. The result cache is bypassed except where stated.

import { writeFileSync } from 'fs';
import mongoose, { Connection, Types } from 'mongoose';
import { CostAnalyticsService } from './cost-analytics.service';
import { ExecutionMonitorService } from './execution-monitor.service';
import { FailureAnalyticsService } from './failure-analytics.service';
import { MonitoringData } from './monitoring.data';
import { ObservabilityService } from './observability.service';
import { PerformanceAnalyticsService } from './performance-analytics.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const URI = process.env.ANALYTICS_PERF_MONGO_URI ?? '';
const EXECUTIONS = Number(process.env.ANALYTICS_PERF_EXECUTIONS ?? 100_000);
const DAYS = Number(process.env.ANALYTICS_PERF_DAYS ?? 30);
const OUT = process.env.ANALYTICS_PERF_OUT ?? '';
const suite = URI ? describe : describe.skip;

const DAY = 86_400_000;
const ORGS = 20;
const USERS_PER_ORG = 10;
const BATCH = 5_000;

const orgId = (o: number) => `a${String(o).padStart(23, '0')}`;
const userId = (o: number, u: number) => `b${String(o * 100 + u).padStart(23, '0')}`;

/** The same data every time. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function createIndexes(db: Connection) {
  const make = (name: string, specs: [Record<string, 1 | -1>, object?][]) =>
    Promise.all(specs.map(([keys, options]) => db.collection(name).createIndex(keys, options ?? {})));
  // As the application declares them (the schemas, and python-agent's recorder).
  await make('agent_executions', [
    [{ organizationId: 1 }], [{ userId: 1 }], [{ conversationId: 1 }], [{ requestId: 1 }], [{ kind: 1 }], [{ provider: 1 }],
    [{ occurredAt: 1 }], [{ organizationId: 1, occurredAt: -1 }], [{ organizationId: 1, userId: 1, occurredAt: -1 }],
  ]);
  await make('credit_reservations', [
    [{ organizationId: 1 }], [{ walletId: 1 }], [{ requestId: 1 }, { unique: true }], [{ conversationId: 1 }], [{ status: 1 }],
    [{ organizationId: 1, status: 1 }], [{ organizationId: 1, createdAt: -1 }],
  ]);
  await make('wallet_transactions', [
    [{ organizationId: 1 }], [{ walletId: 1 }], [{ type: 1 }], [{ reservationId: 1 }], [{ createdAt: 1 }],
    [{ organizationId: 1, createdAt: -1 }], [{ organizationId: 1, type: 1, createdAt: -1 }],
  ]);
  await make('agent_monitor_runs', [
    [{ organizationId: 1, executionId: 1 }, { unique: true }], [{ executionId: 1 }], [{ createdAt: -1 }],
    [{ organizationId: 1, createdAt: -1 }], [{ organizationId: 1, status: 1, createdAt: -1 }],
    [{ organizationId: 1, agentId: 1, createdAt: -1 }], [{ specialists: 1, createdAt: -1 }], [{ status: 1, createdAt: -1 }],
    [{ parentExecutionId: 1 }],
  ]);
  await make('agent_monitor_failures', [
    [{ createdAt: -1 }], [{ organizationId: 1, createdAt: -1 }], [{ organizationId: 1, executionId: 1 }], [{ executionId: 1 }],
    [{ category: 1, createdAt: -1 }],
  ]);
  await make('delegated_executions', [[{ completedAt: -1 }]]);
}

async function seed(db: Connection, anchor: Date) {
  await db.dropDatabase();
  const rnd = random(EXECUTIONS * 31 + DAYS);
  const pick = <T>(items: T[]) => items[Math.floor(rnd() * items.length)];
  await db.collection('organizations').insertMany(
    Array.from({ length: ORGS }, (_, o) => ({ _id: new Types.ObjectId(orgId(o)), name: `Org ${o}`, slug: `org-${o}`, status: 'active' })),
  );
  await db.collection('users').insertMany(
    Array.from({ length: ORGS * USERS_PER_ORG }, (_, i) => {
      const o = Math.floor(i / USERS_PER_ORG);
      return { _id: new Types.ObjectId(userId(o, i % USERS_PER_ORG)), organizationId: orgId(o), name: `User ${i}`, email: `u${i}@example.test` };
    }),
  );
  const batches: Record<string, any[]> = {};
  const add = async (name: string, doc: any) => {
    (batches[name] ??= []).push(doc);
    if (batches[name].length >= BATCH) await db.collection(name).insertMany(batches[name].splice(0), { ordered: false });
  };
  for (let i = 0; i < EXECUTIONS; i++) {
    const o = Math.floor(rnd() * ORGS);
    const organizationId = orgId(o);
    const user = userId(o, Math.floor(rnd() * USERS_PER_ORG));
    const requestId = `req-${i}`;
    const at = new Date(anchor.getTime() - Math.floor(rnd() * DAYS * DAY) - 60_000);
    const failed = rnd() < 0.06;
    const delegated = rnd() < 0.15;
    const durationMs = 500 + Math.floor(rnd() * 20_000);
    await add('agent_monitor_runs', {
      organizationId, executionId: requestId, userId: user, agentId: pick(['default', 'store_manager', 'sales_consultant']),
      executionType: delegated ? 'delegated_chat' : 'chat', status: failed ? 'failed' : 'completed', createdAt: at, startedAt: at,
      endedAt: new Date(at.getTime() + durationMs), lastEventAt: new Date(at.getTime() + durationMs), durationMs,
      retryCount: rnd() < 0.05 ? 1 : 0, replanCount: 0, delegationDepth: delegated ? 1 : 0, providers: ['anthropic'],
      specialists: delegated ? ['crm'] : [],
      ...(delegated ? { agents: { sub1: { agentId: 'sub1', specialist: 'crm', status: 'completed', attempt: 0, durationMs: 400 } } } : {}),
      ...(rnd() < 0.3 ? { langfuseTraceId: `t-${i}` } : {}),
    });
    // 1% of usage has no request id (not metered).
    const usageRequest = rnd() < 0.01 ? '' : requestId;
    let tokensIn = 0;
    let tokensOut = 0;
    for (let call = 0; call < 2; call++) {
      const input = 500 + Math.floor(rnd() * 5_000);
      const output = 50 + Math.floor(rnd() * 800);
      tokensIn += input;
      tokensOut += output;
      const haiku = call === 0 && rnd() < 0.5;
      await add('agent_executions', {
        organizationId, userId: user, conversationId: `c-${i}`, requestId: usageRequest, kind: 'llm', name: 'chat',
        provider: rnd() < 0.1 ? 'groq' : 'anthropic', model: haiku ? 'claude-haiku-4-5' : 'claude-sonnet-4-6',
        inputTokens: input, outputTokens: output, cacheReadInputTokens: rnd() < 0.2 ? 100 : 0, cacheCreationInputTokens: 0,
        costUsd: rnd() < 0.01 ? null : (input * 3 + output * 15) / 1_000_000,
        latencyMs: 200 + Math.floor(rnd() * 3_000), success: !(failed && call === 1), occurredAt: new Date(at.getTime() + call * 1_000),
        agentInstanceId: delegated && call === 1 ? 'sub1' : null, delegationDepth: delegated && call === 1 ? 1 : null,
      });
    }
    await add('agent_executions', {
      organizationId, userId: user, conversationId: `c-${i}`, kind: 'tool', name: pick(['crm_deal', 'web_search', 'search_documents']),
      latencyMs: 100, success: true, blocked: false, occurredAt: at,
    });
    if (rnd() < 0.97) {
      const state = rnd();
      const status = state < 0.92 ? 'settled' : state < 0.98 ? 'released' : 'pending';
      const settledCredits = Math.round((tokensIn * 3 + tokensOut * 15) / 1_000) / 100;
      await add('credit_reservations', {
        _id: new Types.ObjectId(), organizationId, walletId: `w-${o}`, requestId, conversationId: `c-${i}`, userId: user,
        estimatedCredits: 25, status, createdAt: at, expiresAt: new Date(anchor.getTime() + 365 * DAY),
        ...(status === 'settled' ? { settledCredits } : {}),
      });
      // A reservation's _id carries its creation time.
      const pending = batches.credit_reservations;
      if (pending?.length) {
        pending[pending.length - 1]._id = new Types.ObjectId(
          Math.floor(at.getTime() / 1000).toString(16).padStart(8, '0') + i.toString(16).padStart(16, '0'),
        );
      }
      if (status === 'settled') {
        await add('wallet_transactions', {
          organizationId, walletId: `w-${o}`, type: 'AI_USAGE', amountCredits: -settledCredits, reservationId: requestId,
          createdBy: user, createdAt: at, metadata: { executionCount: 1, totalInputTokens: tokensIn, totalOutputTokens: tokensOut },
        });
      }
    }
    if (rnd() < 0.2) {
      await add('agent_monitor_failures', {
        _id: `err-${i}`, errorId: `err-${i}`, organizationId, userId: user, executionId: requestId, agentId: 'default',
        category: pick(['tool', 'llm_provider', 'integration']), errorCode: 'E', provider: 'anthropic', tool: 'crm_deal',
        occurrences: 1, recoveryStatus: 'recovered', taskCompleted: true, createdAt: at, lastSeenAt: at,
      });
    }
  }
  for (const [name, rows] of Object.entries(batches)) if (rows.length) await db.collection(name).insertMany(rows, { ordered: false });
  await createIndexes(db);
  await db.collection('perf_meta').insertOne({ executions: EXECUTIONS, days: DAYS, anchor });
}

suite(`monitoring analytics performance, ${EXECUTIONS} executions over ${DAYS} days`, () => {
  let db: Connection;
  let anchor: Date;
  const timings: Record<string, number> = {};
  const results: Record<string, unknown> = {};

  beforeAll(async () => {
    if (!/analytics_perf/.test(URI.split('?')[0].split('/').pop() ?? '')) {
      throw new Error('ANALYTICS_PERF_MONGO_URI must name a throwaway database containing "analytics_perf".');
    }
    db = await mongoose.createConnection(URI, { autoIndex: false }).asPromise();
    const meta = await db.collection('perf_meta').findOne({});
    if (meta && meta.executions === EXECUTIONS && meta.days === DAYS) anchor = meta.anchor;
    else {
      anchor = new Date();
      await seed(db, anchor);
    }
  }, 3_600_000);

  afterAll(async () => {
    if (OUT) writeFileSync(OUT, JSON.stringify({ executions: EXECUTIONS, days: DAYS, timings, results }));
    // eslint-disable-next-line no-console
    process.stdout.write(`\n${Object.entries(timings).map(([k, v]) => `${k.padEnd(44)} ${String(v).padStart(7)} ms`).join('\n')}\n`);
    await db?.close();
  });

  /** A new data service each time, so the 30 s result cache never answers. */
  const fresh = () => {
    const data = new MonitoringData(db);
    return {
      data,
      costs: new CostAnalyticsService(data),
      performance: new PerformanceAnalyticsService(data),
      failures: new FailureAnalyticsService(data),
      observability: new ObservabilityService(data, { getStatus: async () => ({}) } as never),
      executions: new ExecutionMonitorService(data),
    };
  };
  const range = (days: number, extra: Record<string, unknown> = {}) => ({
    from: new Date(anchor.getTime() - days * DAY).toISOString(), to: anchor.toISOString(), ...extra,
  });

  async function timed<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
    const started = Date.now();
    try {
      const value = await run();
      timings[label] = Date.now() - started;
      return value;
    } catch (err) {
      timings[label] = Date.now() - started;
      timings[`${label} FAILED`] = 1;
      throw err;
    }
  }

  /** Ten different requests at once; the slowest is what's recorded. */
  const ten = (label: string, run: (i: number) => Promise<unknown>) =>
    timed(label, () => Promise.all(Array.from({ length: 10 }, (_, i) => run(i))));

  const ranges = [...new Set([1, 7, 30, Math.min(DAYS, 90)])];

  it('times the cost view for each range', async () => {
    for (const days of ranges) {
      results[`costs ${days}d`] = await timed(`costs ${days}d`, () => fresh().costs.summary(range(days) as never));
    }
    results['costs 30d one organization'] = await timed('costs 30d one organization', () =>
      fresh().costs.summary(range(30, { organizationId: orgId(3) }) as never),
    );
  }, 600_000);

  it('times ten different cost requests at once', async () => {
    for (const days of [7, 30]) {
      const shared = fresh();
      await ten(`costs ${days}d x10 different organizations`, (i) => shared.costs.summary(range(days, { organizationId: orgId(i) }) as never));
    }
    const shared = fresh();
    // Platform-wide, each a different range, so none shares a cache entry.
    await ten('costs ~30d x10 platform-wide', (i) => shared.costs.summary(range(30 - i * 0.01) as never));
  }, 600_000);

  it('times ten admins opening the same relative range a few seconds apart', async () => {
    const shared = fresh();
    // What the dashboard sends: "now minus 30 days", different to the millisecond.
    await ten('costs same preset x10 admins', (i) =>
      shared.costs.summary({ from: new Date(anchor.getTime() - 30 * DAY + i * 7).toISOString() } as never),
    );
  }, 600_000);

  it('times the other dashboard views', async () => {
    for (const days of ranges.filter((d) => d > 1)) {
      results[`performance ${days}d`] = await timed(`performance ${days}d`, () => fresh().performance.summary(range(days) as never));
      results[`failures ${days}d`] = await timed(`failures ${days}d`, () => fresh().failures.summary(range(days) as never));
      await timed(`observability ${days}d`, () => fresh().observability.summary(range(days) as never));
    }
    await timed('executions list page 1', () => fresh().executions.list(range(30) as never));
    await timed('executions list page 400', () => fresh().executions.list(range(30, { page: 400 }) as never));
    await timed('executions overview', () => fresh().executions.overview(range(30) as never));
    await timed('failure list page 1', () => fresh().failures.list(range(30) as never));
    await timed('reconciliation 7d', () => fresh().costs.reconcile(range(7) as never));
    const shared = fresh();
    await ten('performance 30d x10 different organizations', (i) => shared.performance.summary(range(30, { organizationId: orgId(i) }) as never));
  }, 900_000);
});
