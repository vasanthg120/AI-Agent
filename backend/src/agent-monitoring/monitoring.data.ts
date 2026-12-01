// What the monitoring services share: the collections, the date range, display
// names and a short cache.

import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, mongo } from 'mongoose';
import {
  BUILT_IN_AGENT_NAMES,
  DEFAULT_RANGE_DAYS,
  MAX_RANGE_DAYS,
  QUERY_TIMEOUT_MS,
} from './monitoring.constants';

// Mongoose's own driver, so ids and results match the connection's.
export type Document = mongo.BSON.Document;
export const ObjectId = mongo.ObjectId;

const DAY_MS = 86_400_000;
const CACHE_MS = 30_000;
const CACHE_ENTRIES = 200;
const MAX_HEAVY_AT_ONCE = 4;

export interface Range {
  from: Date;
  to: Date;
}

export function resolveRange(query: { from?: string; to?: string }, now = new Date()): Range {
  const to = query.to ? new Date(query.to) : now;
  const from = query.from ? new Date(query.from) : new Date(to.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Invalid date.');
  if (from >= to) throw new BadRequestException('"from" must be before "to".');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw new BadRequestException(`Choose a range of ${MAX_RANGE_DAYS} days or less.`);
  }
  return { from, to };
}

export const between = (range: Range) => ({ $gte: range.from, $lt: range.to });

/** UTC buckets. */
export const dayOf = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', date: field } });
export const monthOf = (field: string) => ({ $dateToString: { format: '%Y-%m', date: field } });

export const countIf = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });
export const sumOf = (field: string) => ({ $sum: { $ifNull: [field, 0] } });

export const round = (value: number, places = 6) => Math.round(value * 10 ** places) / 10 ** places;

/** A share as a percentage, or null when there is nothing to take a share of. */
export const percent = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

export const isObjectId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);

export function paging(query: { page?: number; pageSize?: number }) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 25;
  return { page, pageSize, skip: (page - 1) * pageSize };
}

/** A relative range ("the last 30 days") arrives as a start with no end, taken
 * from the viewer's clock to the millisecond, so no two requests would ever
 * share a cached answer. Such starts are keyed to the cache's own window: the
 * shared answer is no staler than any cached one, and says which range it
 * covers. A range with an end is keyed exactly. */
export function cacheKey(name: string, query: object): string {
  const { from, to } = query as { from?: string; to?: string };
  const start = from && !to ? Date.parse(from) : NaN;
  const filters = Object.entries(query)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]): [string, unknown] => [k, k === 'from' && !Number.isNaN(start) ? Math.floor(start / CACHE_MS) : v])
    .sort(([a], [b]) => a.localeCompare(b));
  return `${name}:${JSON.stringify(filters)}`;
}

@Injectable()
export class MonitoringData {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private heavyRunning = 0;
  private readonly heavyWaiting: (() => void)[] = [];

  constructor(@InjectConnection() private readonly connection: Connection) {}

  collection(name: string): mongo.Collection<Document> {
    return this.connection.db!.collection<Document>(name);
  }

  aggregate<T extends Document>(name: string, pipeline: Document[]): Promise<T[]> {
    return this.collection(name).aggregate<T>(pipeline, { allowDiskUse: true, maxTimeMS: QUERY_TIMEOUT_MS }).toArray();
  }

  /** For an aggregation that joins every request in the range. Only a few run
   * at once: started together they slow each other down until all of them pass
   * the time limit. One waiting its turn isn't running, so its limit hasn't
   * started. The limit is per backend process. */
  async heavy<T extends Document>(name: string, pipeline: Document[]): Promise<T[]> {
    if (this.heavyRunning >= MAX_HEAVY_AT_ONCE) {
      await new Promise<void>((resolve) => this.heavyWaiting.push(resolve));
    } else {
      this.heavyRunning++;
    }
    try {
      return await this.aggregate<T>(name, pipeline);
    } finally {
      // The slot passes straight to the next in line.
      const next = this.heavyWaiting.shift();
      if (next) next();
      else this.heavyRunning--;
    }
  }

  /** Dashboard figures for a few seconds, so several widgets or admins don't
   * repeat an aggregation. Admin-only data keyed by every filter. Live lists
   * and detail views are never cached. */
  cached<T>(name: string, query: object, load: () => Promise<T>): Promise<T> {
    const key = cacheKey(name, query);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => this.cache.delete(key));
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private async namesById(collection: string, ids: (string | null | undefined)[], fields: Document) {
    const valid = [...new Set(ids.filter(isObjectId))];
    if (!valid.length) return [];
    return this.collection(collection)
      .find({ _id: { $in: valid.map((id) => new ObjectId(id)) } }, { projection: fields })
      .toArray();
  }

  async organizationNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const rows = await this.namesById('organizations', ids, { name: 1 });
    return new Map(rows.map((r) => [String(r._id), String(r.name ?? '')]));
  }

  async userNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const rows = await this.namesById('users', ids, { name: 1, email: 1 });
    return new Map(rows.map((r) => [String(r._id), String(r.name || r.email || '')]));
  }

  async agentNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const rows = await this.namesById('agent_roles', ids, { name: 1 });
    return new Map([
      ...Object.entries(BUILT_IN_AGENT_NAMES),
      ...rows.map((r) => [String(r._id), String(r.name ?? '')] as [string, string]),
    ]);
  }

  /** The keys an organization's wallet rows may be stored under: its own id,
   * or its users' ids where wallets aren't organization-scoped. */
  async walletKeys(organizationId: string): Promise<string[]> {
    const users = await this.collection('users')
      .find({ organizationId: { $in: this.idForms(organizationId) } }, { projection: { _id: 1 }, limit: 5000 })
      .toArray();
    return [organizationId, ...users.map((u) => String(u._id))];
  }

  private idForms(id: string): unknown[] {
    return isObjectId(id) ? [id, new ObjectId(id)] : [id];
  }
}
