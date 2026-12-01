// The governance audit trail (6.5): one hash chain per organization, shared with
// python-agent/app/agent/governance/audit.py. The hashed form must match byte
// for byte (test: agent-governance.spec.ts and the Python contract fixture).
//
// Tamper-EVIDENT, not tamper-proof: verify() finds a changed, removed or
// inserted record, but someone with database write access who also holds the
// HMAC key could rewrite a chain.

import { createHmac } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import {
  AUDIT_CHECKPOINTS,
  AUDIT_EVENTS,
  AUDIT_HEADS,
  DEFAULT_RETENTION_DAYS,
  governanceEnabled,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  POLICIES,
} from './governance.constants';
import { forLog } from './redaction';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';

export const AUDIT_FIELDS = [
  'organizationId', 'eventType', 'occurredAt', 'actorUserId', 'correlationId', 'parentExecutionId',
  'executionId', 'agentId', 'specialistId', 'tool', 'capability', 'category', 'outcome', 'reason',
] as const;
type AuditField = (typeof AUDIT_FIELDS)[number];

export type AuditInput = Partial<Record<Exclude<AuditField, 'organizationId' | 'eventType' | 'occurredAt'>, string>> & {
  details?: Record<string, unknown>;
};

export interface AuditEvent extends Record<AuditField, string> {
  _id: string;
  seq: number;
  prevHash: string;
  hash: string;
  details: Record<string, string>;
}

export interface AuditFilters {
  eventType?: string;
  actorUserId?: string;
  correlationId?: string;
  agentId?: string;
  tool?: string;
  outcome?: string;
  /** Free text over the event type, reason and tool. */
  search?: string;
  from?: Date;
  to?: Date;
}

const MAX_ATTEMPTS = 40;
const MAX_EXPORT = 10_000;
const MAX_DETAIL_CHARS = 4000;
const AUDIT_KEY_LABEL = 'haive/governance/audit/v1';

function auditKey(): Buffer {
  const dedicated = process.env.AUDIT_HMAC_SECRET ?? '';
  if (dedicated) {
    if (dedicated.length < 32) throw new Error('AUDIT_HMAC_SECRET must be at least 32 characters');
    return Buffer.from(dedicated, 'utf8');
  }
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return createHmac('sha256', secret).update(AUDIT_KEY_LABEL).digest();
}

const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text, 'utf8').digest('hex');

export function sign(text: string): string {
  return hmac(auditKey(), text);
}

/** The keys verify() accepts, oldest first, the current one last. Records are
 * only ever SIGNED with the current one. AUDIT_HMAC_SECRET_PREVIOUS lists
 * replaced keys, comma separated, oldest first; "jwt-derived" stands for the key
 * that was in use before a dedicated secret was set. */
function verificationKeys(): Buffer[] {
  const replaced = (process.env.AUDIT_HMAC_SECRET_PREVIOUS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      if (value === 'jwt-derived') {
        const secret = process.env.JWT_SECRET;
        if (!secret) throw new Error('JWT_SECRET is not set');
        return createHmac('sha256', secret).update(AUDIT_KEY_LABEL).digest();
      }
      if (value.length < 32) throw new Error('Each AUDIT_HMAC_SECRET_PREVIOUS value must be at least 32 characters');
      return Buffer.from(value, 'utf8');
    });
  return [...replaced, auditKey()];
}

/** Which key made this signature, else -1. */
const signedBy = (keys: Buffer[], text: string, signature: string) => keys.findIndex((key) => hmac(key, text) === signature);

/** Keys sorted, no spaces, as Python's json.dumps(sort_keys=True,
 * separators=(",", ":"), ensure_ascii=False) writes it. */
function stable(value: unknown): string {
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonical(record: Pick<AuditEvent, AuditField | 'seq' | 'details' | 'prevHash'>): string {
  const body: Record<string, unknown> = { seq: record.seq, details: record.details, prevHash: record.prevHash };
  for (const name of AUDIT_FIELDS) body[name] = record[name];
  return stable(body);
}

// A lone surrogate would be encoded differently by the two services.
const clean = (text: string) => text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '?');

export function buildRecord(organizationId: string, eventType: string, input: AuditInput = {}): Record<AuditField, string> & { details: Record<string, string> } {
  const record = Object.fromEntries(AUDIT_FIELDS.map((name) => [name, ''])) as Record<AuditField, string>;
  Object.assign(record, { organizationId, eventType, occurredAt: new Date().toISOString() });
  const { details, ...fields } = input;
  for (const [name, value] of Object.entries(fields)) {
    const text = value === undefined || value === null ? '' : String(value);
    record[name as AuditField] = clean(name === 'reason' ? forLog(text) : text.slice(0, 200));
  }
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(details ?? {}).slice(0, 20)) {
    if (value === undefined || value === null || value === '') continue;
    // Longer than python-agent keeps: a policy or permission change records its
    // before and after here. Each record is hashed as stored.
    safe[key.slice(0, 60)] = clean(forLog(typeof value === 'object' ? JSON.stringify(value) : value, MAX_DETAIL_CHARS));
  }
  return { ...record, details: safe };
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A spreadsheet runs a cell that starts like a formula.
const csvCell = (value: unknown) => {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};

@Injectable()
export class AuditTrailService {
  private readonly logger = new Logger(AuditTrailService.name);
  private readonly queues = new Map<string, Promise<unknown>>();
  private indexed = false;

  constructor(@InjectConnection() private connection: Connection) {}

  private events() {
    return this.connection.collection<AuditEvent>(AUDIT_EVENTS);
  }

  private marker(name: string) {
    return this.connection.collection<{ _id: string; seq: number; hash: string; signature: string }>(name);
  }

  /** Writes an event without failing what it describes. */
  async record(organizationId: string, eventType: string, input: AuditInput = {}): Promise<void> {
    try {
      await this.append(organizationId, eventType, input);
    } catch (err) {
      this.logger.error(`An audit event couldn't be written (${eventType}): ${(err as Error).name}`);
    }
  }

  /** Writes an event, or throws. Writers of one organization take turns here;
   * across processes the unique "<org>:<seq>" id keeps the chain single. */
  append(organizationId: string, eventType: string, input: AuditInput = {}): Promise<AuditEvent> {
    const built = buildRecord(organizationId, eventType, input);
    const previous = this.queues.get(organizationId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.insert(built));
    this.queues.set(organizationId, next.catch(() => undefined));
    return next;
  }

  private async insert(record: ReturnType<typeof buildRecord>): Promise<AuditEvent> {
    await this.ensureIndexes();
    const org = record.organizationId;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const last = await this.lastPosition(org);
      const body = { ...record, seq: last.seq + 1, prevHash: last.hash };
      const document: AuditEvent = { ...body, hash: sign(canonical(body)), _id: `${org}:${body.seq}` };
      try {
        await this.events().insertOne({ ...document });
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 * (attempt + 1)));
        continue;
      }
      await this.advanceHead(org, document.seq, document.hash).catch((err: Error) =>
        this.logger.warn(`The audit head couldn't be updated: ${err.name}`),
      );
      return document;
    }
    throw new Error('too much contention on the audit chain');
  }

  private async lastPosition(organizationId: string): Promise<{ seq: number; hash: string }> {
    const [newest, head, checkpoint] = await Promise.all([
      this.events().find({ organizationId }).sort({ seq: -1 }).limit(1).next(),
      this.marker(AUDIT_HEADS).findOne({ _id: organizationId }),
      this.marker(AUDIT_CHECKPOINTS).findOne({ _id: organizationId }),
    ]);
    // The head or checkpoint counts when records after it are gone, so a
    // removal leaves a gap that verify() reports.
    return [newest, head, checkpoint].reduce<{ seq: number; hash: string }>(
      (best, item) => (item && Number(item.seq) > best.seq ? { seq: Number(item.seq), hash: item.hash } : best),
      { seq: 0, hash: '' },
    );
  }

  private async advanceHead(organizationId: string, seq: number, hash: string): Promise<void> {
    const update = { $set: { seq, hash, signature: sign(`head:${organizationId}:${seq}:${hash}`) } };
    const moved = await this.marker(AUDIT_HEADS).updateOne({ _id: organizationId, seq: { $lt: seq } }, update);
    if (moved.matchedCount) return;
    try {
      await this.marker(AUDIT_HEADS).updateOne({ _id: organizationId }, { $setOnInsert: update.$set }, { upsert: true });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    await this.marker(AUDIT_HEADS).updateOne({ _id: organizationId, seq: { $lt: seq } }, update);
  }

  private async ensureIndexes(): Promise<void> {
    if (this.indexed) return;
    await Promise.all([
      this.events().createIndex({ organizationId: 1, seq: -1 }),
      this.events().createIndex({ organizationId: 1, occurredAt: -1 }),
      this.events().createIndex({ organizationId: 1, correlationId: 1 }),
    ]);
    this.indexed = true;
  }

  // --- reading: every query is bound to one organization ---

  private filter(organizationId: string, filters: AuditFilters): Record<string, unknown> {
    const query: Record<string, unknown> = {};
    for (const key of ['eventType', 'actorUserId', 'agentId', 'tool', 'outcome'] as const) {
      if (filters[key]) query[key] = String(filters[key]);
    }
    const clauses: Record<string, unknown>[] = [];
    if (filters.correlationId) {
      const id = String(filters.correlationId);
      clauses.push({ $or: [{ correlationId: id }, { executionId: id }, { parentExecutionId: id }] });
    }
    if (filters.search) {
      const pattern = { $regex: escapeRegex(String(filters.search)).slice(0, 200), $options: 'i' };
      clauses.push({ $or: [{ eventType: pattern }, { reason: pattern }, { tool: pattern }] });
    }
    if (filters.from || filters.to) {
      query.occurredAt = {
        ...(filters.from ? { $gte: filters.from.toISOString() } : {}),
        ...(filters.to ? { $lte: filters.to.toISOString() } : {}),
      };
    }
    if (clauses.length) query.$and = clauses;
    // Last, so no filter can widen it.
    query.organizationId = organizationId;
    return query;
  }

  async search(
    organizationId: string,
    filters: AuditFilters,
    page = 1,
    limit = 50,
  ): Promise<{ items: AuditEvent[]; total: number; page: number; limit: number }> {
    const size = Math.min(Math.max(limit, 1), 200);
    const current = Math.max(page, 1);
    const query = this.filter(organizationId, filters);
    const [items, total] = await Promise.all([
      this.events().find(query, { projection: { _id: 0 } }).sort({ seq: -1 }).skip((current - 1) * size).limit(size).toArray(),
      this.events().countDocuments(query),
    ]);
    return { items: items as unknown as AuditEvent[], total, page: current, limit: size };
  }

  async export(organizationId: string, filters: AuditFilters, format: 'csv' | 'json', actorUserId: string) {
    const rows = await this.events()
      .find(this.filter(organizationId, filters), { projection: { _id: 0 } })
      .sort({ seq: 1 })
      .limit(MAX_EXPORT + 1)
      .toArray();
    const truncated = rows.length > MAX_EXPORT;
    const items = rows.slice(0, MAX_EXPORT);
    // Taking the data out is itself an event.
    await this.append(organizationId, 'audit_exported', {
      actorUserId, outcome: 'completed', details: { format, records: String(items.length) },
    });
    if (format === 'json') return { truncated, content: JSON.stringify(items, null, 2) };
    const columns = ['seq', ...AUDIT_FIELDS, 'details', 'prevHash', 'hash'];
    const lines = items.map((row) =>
      columns
        .map((c) => csvCell(c === 'details' ? JSON.stringify(row.details) : (row as unknown as Record<string, unknown>)[c]))
        .join(','),
    );
    return { truncated, content: [columns.join(','), ...lines].join('\r\n') };
  }

  /** Recomputes the whole chain of one organization. */
  async verify(organizationId: string) {
    const problems: string[] = [];
    const report = (text: string) => problems.length < 20 && problems.push(text);
    const [checkpoint, head] = await Promise.all([
      this.marker(AUDIT_CHECKPOINTS).findOne({ _id: organizationId }),
      this.marker(AUDIT_HEADS).findOne({ _id: organizationId }),
    ]);
    let seq = 0;
    let hash = '';
    const keys = verificationKeys();
    // The newest key seen so far: a chain only ever moves to newer keys.
    let newestKey = 0;
    let unsigned = 0;
    if (checkpoint) {
      if (signedBy(keys, `checkpoint:${organizationId}:${checkpoint.seq}:${checkpoint.hash}`, checkpoint.signature) < 0) {
        report('The retention checkpoint has been altered.');
      }
      seq = checkpoint.seq;
      hash = checkpoint.hash;
    }
    let checked = 0;
    let headSeen = !head || head.seq <= seq;
    for await (const event of this.events().find({ organizationId, seq: { $gt: seq } }).sort({ seq: 1 })) {
      checked += 1;
      if (event.seq !== seq + 1) report(`Records ${seq + 1} to ${event.seq - 1} are missing.`);
      else if (event.prevHash !== hash) report(`Record ${event.seq} doesn't follow the one before it.`);
      const key = signedBy(keys, canonical(event), event.hash);
      if (key < 0) {
        unsigned += 1;
        report(`Record ${event.seq} has been altered.`);
      } else if (key < newestKey) {
        report(`Record ${event.seq} is signed with a replaced key, after records signed with a newer one.`);
      } else newestKey = key;
      if (head && event.seq === head.seq) headSeen = event.hash === head.hash;
      seq = event.seq;
      hash = event.hash;
    }
    if (head) {
      if (signedBy(keys, `head:${organizationId}:${head.seq}:${head.hash}`, head.signature) < 0) report('The chain head has been altered.');
      if (head.seq > seq) report(`The newest records (up to ${head.seq}) are missing.`);
      else if (!headSeen) report('The chain head doesn’t match its record.');
    } else if (checked) {
      report('The chain head is missing.');
    }
    if (unsigned && unsigned === checked) {
      // Far likelier than every record being changed. Names settings, never values.
      problems.unshift(
        'No record matches this service’s key. Check that AUDIT_HMAC_SECRET is the same in the backend and python-agent, and list any replaced key in AUDIT_HMAC_SECRET_PREVIOUS.',
      );
    }
    return { ok: problems.length === 0, checked, lastSeq: seq, problems };
  }

  /** Whether the records up to `upTo`, everything retention is about to remove,
   * still chain and verify. */
  private async intactUpTo(organizationId: string, upTo: number): Promise<boolean> {
    const keys = verificationKeys();
    const checkpoint = await this.marker(AUDIT_CHECKPOINTS).findOne({ _id: organizationId });
    if (
      checkpoint &&
      signedBy(keys, `checkpoint:${organizationId}:${checkpoint.seq}:${checkpoint.hash}`, checkpoint.signature) < 0
    ) return false;
    let seq = checkpoint?.seq ?? 0;
    let hash = checkpoint?.hash ?? '';
    const range = { organizationId, seq: { $gt: seq, $lte: upTo } };
    for await (const event of this.events().find(range).sort({ seq: 1 })) {
      if (event.seq !== seq + 1 || event.prevHash !== hash || signedBy(keys, canonical(event), event.hash) < 0) return false;
      seq = event.seq;
      hash = event.hash;
    }
    return seq === Math.max(upTo, checkpoint?.seq ?? 0);
  }

  // --- retention ---

  /** Removes the oldest records past the organization's retention, leaving a
   * signed checkpoint so what remains still verifies. Only ever from the front. */
  async purge(organizationId: string, retentionDays: number, now = new Date()): Promise<number> {
    const days = Math.min(Math.max(retentionDays || DEFAULT_RETENTION_DAYS, MIN_RETENTION_DAYS), MAX_RETENTION_DAYS);
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const firstKept = await this.events().find({ organizationId, occurredAt: { $gte: cutoff } }).sort({ seq: 1 }).limit(1).next();
    const boundary = firstKept
      ? await this.events().find({ organizationId, seq: { $lt: firstKept.seq } }).sort({ seq: -1 }).limit(1).next()
      : await this.events().find({ organizationId }).sort({ seq: -1 }).limit(1).next();
    if (!boundary) return 0;
    // Removing a broken stretch would destroy the evidence, and a new checkpoint
    // would make what is left verify as if nothing had happened.
    if (!(await this.intactUpTo(organizationId, boundary.seq))) {
      this.logger.error(`Audit retention skipped for organization ${organizationId}: the records to remove don't verify. Run Check integrity.`);
      return 0;
    }
    await this.marker(AUDIT_CHECKPOINTS).updateOne(
      { _id: organizationId },
      { $set: { seq: boundary.seq, hash: boundary.hash, signature: sign(`checkpoint:${organizationId}:${boundary.seq}:${boundary.hash}`) } },
      { upsert: true },
    );
    const removed = await this.events().deleteMany({ organizationId, seq: { $lte: boundary.seq } });
    await this.record(organizationId, 'audit_retention_applied', {
      outcome: 'completed', details: { removed: String(removed.deletedCount), retentionDays: String(days) },
    });
    return removed.deletedCount;
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  @ReportsJobFailures('audit_retention')
  async applyRetention(): Promise<void> {
    if (!governanceEnabled()) return;
    const policies = await this.connection
      .collection<{ _id: string; auditRetentionDays?: number }>(POLICIES)
      .find({}, { projection: { auditRetentionDays: 1 } })
      .toArray();
    for (const policy of policies) {
      try {
        await this.purge(String(policy._id), policy.auditRetentionDays ?? DEFAULT_RETENTION_DAYS);
      } catch (err) {
        reportJobFailure(err, 'audit_retention', String(policy._id));
        this.logger.error(`Audit retention failed for one organization: ${(err as Error).name}`);
      }
    }
  }
}
