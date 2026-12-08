import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { businessDayOf, nextDay, startOfBusinessDay } from '../../common/business-day';
import { AutomationConfigValues, SourceTask } from '../task-types';

export interface CollectContext {
  organizationId: string;
  /** Only this employee's work (login sync), or every employee of the organization when absent (scheduled sync). */
  userId?: string;
  now: Date;
  config: AutomationConfigValues;
  /** The organization's business timezone (IANA). Date-only deadlines and "today" are read in it. */
  timezone: string;
}

export interface CollectResult {
  /** Open work, plus recently closed work (so the sync can record completion with its evidence). */
  tasks: SourceTask[];
  /**
   * True when `tasks` is the complete set of open work in the requested scope.
   * Only then may the sync deactivate previously collected tasks that are absent.
   * An adapter that hit a limit or a partial read must say false.
   */
  complete: boolean;
  /** Assignments seen in the source that could not be tied to an employee (also recorded for admin resolution). */
  unresolved: number;
  /**
   * Parts of the scope this run could NOT check against the source (a mailbox
   * that failed to read, a CRM whose own sync is failing, ...). Open tasks of this
   * adapter matching an entry read "Unable to verify" instead of keeping a stale
   * verdict; everything else seen in this run is marked verified now.
   * staleData: what this run did return for that scope is itself out of date
   * (e.g. the CRM's own import is failing), so even tasks it listed are unverified.
   * Without it only tasks the run did not see are affected (a partial read).
   */
  unverified?: { userId?: string; sourcePlatform?: string; reason: string; staleData?: boolean }[];
}

/** One integration as one employee has it: connected, not connected, or needing to sign in again. */
export interface SourceConnection {
  state: 'connected' | 'not_connected' | 'needs_reauth' | 'error';
  /** Plain-language detail shown to the employee and their manager. */
  detail?: string;
  /** Platforms behind this source for this person (e.g. pantheras, hoops). */
  platforms?: string[];
}

/**
 * A source of assigned work. Add a platform by implementing this and
 * registering it in WorkAutomationModule (see SOURCE_ADAPTERS) — the sync,
 * To-Do, EOD and dashboards discover it from the registry; nothing else changes. An adapter must only return work whose assignee it has
 * verified, never one matched on a display name.
 */
export interface TaskSourceAdapter {
  /** Stable id used in the organization's enabledSources setting. */
  readonly id: string;
  readonly label: string;
  /** What this adapter reads and how ownership is verified (shown on the admin page). */
  readonly description: string;
  /** The sourceType values this adapter produces. A sync may only deactivate tasks of these types. */
  readonly sourceTypes: readonly string[];
  collect(ctx: CollectContext): Promise<CollectResult>;
  /** Whether this employee has the integration connected (discovery for the To-Do page and the manager view). */
  connection(organizationId: string, userId: string): Promise<SourceConnection>;
}

export const SOURCE_ADAPTERS = 'WORK_AUTOMATION_SOURCE_ADAPTERS';

/** Read-only access to other modules' collections, so adapters never import (or risk cycles with) those modules. Replaceable in tests. */
export abstract class RecordReader {
  abstract find(collection: string, filter: Record<string, unknown>, opts?: { limit?: number; sort?: Record<string, 1 | -1> }): Promise<Record<string, any>[]>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

@Injectable()
export class MongoRecordReader extends RecordReader {
  constructor(@InjectConnection() private connection: Connection) {
    super();
  }

  async find(collection: string, filter: Record<string, unknown>, opts: { limit?: number; sort?: Record<string, 1 | -1> } = {}) {
    let cursor = this.connection.collection(collection).find(filter);
    if (opts.sort) cursor = cursor.sort(opts.sort);
    return (await cursor.limit(opts.limit ?? 1000).toArray()) as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}

export const MAX_SOURCE_ROWS = 1000;

/** Maps a CRM data-source provider id to the platform name shown to people. */
export function platformLabel(provider: string | undefined): string {
  if (!provider || provider === 'haive_native') return 'haive';
  if (provider === 'prospectconnect') return 'pantheras';
  return provider;
}

/** The last millisecond of the business day that `instant` falls on, in `timezone`. */
export function endOfBusinessDay(timezone: string, instant: Date): Date {
  return new Date(startOfBusinessDay(timezone, nextDay(businessDayOf(timezone, instant))).getTime() - 1);
}

/**
 * A date-only deadline ("2026-11-24", the CRMs' own format) as the last
 * millisecond of THAT calendar day in the organization's timezone — so it is
 * overdue only once that day has fully ended where the business is, not at
 * midnight UTC. Unparseable input gives undefined.
 */
export function dateOnlyDeadline(value: unknown, timezone: string): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined;
  const ymd = value.slice(0, 10);
  const d = new Date(startOfBusinessDay(timezone, nextDay(ymd)).getTime() - 1);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}
