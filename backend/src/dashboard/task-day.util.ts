import { Connection, Types } from 'mongoose';
import { businessDayOf, businessDayRange, validTimeZone } from '../common/business-day';

// Shared by TasksService (To-Do board, EOD summary) and
// StoreSettingsService.sendEodEmail, so the page and the EOD email count the
// same tasks the same way.

/**
 * The time zone a caller's DailyReports are dated in. StoreSettingsService
 * stamps DailyReport.date with the store's own zone (todayStamp(store.timezone)),
 * so "today" for the To-Do/EOD pages must use that zone too, not UTC. Mirrors
 * OrganizationsService.resolveStoreForUser: the caller's own store, else the
 * organization's first store. With no store at all, or no readable
 * connection (stand-in models in unit tests), stays UTC, the previous behavior.
 */
export async function storeTimeZoneFor(
  db: Pick<Connection, 'collection'> | undefined,
  organizationId: string,
  storeId?: string,
): Promise<string> {
  if (!db?.collection) return 'UTC';
  try {
    const stores = db.collection('stores');
    let store: Record<string, unknown> | null = null;
    if (storeId && Types.ObjectId.isValid(storeId)) {
      store = await stores.findOne({ _id: new Types.ObjectId(storeId), organizationId }, { projection: { timezone: 1 } });
    }
    if (!store) {
      store = await stores.findOne({ organizationId }, { projection: { timezone: 1 }, sort: { createdAt: 1 } });
    }
    return store && typeof store.timezone === 'string' ? validTimeZone(store.timezone) : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The "YYYY-MM-DD" day it is now in the zone. */
export function todayIn(timeZone: string): string {
  return businessDayOf(timeZone, new Date());
}

/** Half-open [start, end) instants covering the whole "YYYY-MM-DD" day in the zone. */
export function dayRangeIn(timeZone: string, date: string): { start: Date; end: Date } {
  return businessDayRange(timeZone, date, date);
}

const STATUS_RANK: Record<string, number> = { todo: 0, in_progress: 1, done: 2 };

function normalizedTitle(title: string): string {
  return (title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * One task per (day, title). A day's morning and EOD reports are generated
 * separately, and the EOD crew often repeats a morning task word for word,
 * which made the board show it twice and the EOD summary count it twice.
 * Keeps the first occurrence's position; when a later copy is further along
 * (in_progress/done beats todo) that copy wins, so completed work is never
 * hidden behind an untouched duplicate. Tasks with different titles are never
 * merged: titles are AI-written, and only an exact (case/space-insensitive)
 * match is safe to treat as the same task.
 */
export function dedupeDayTasks<T extends { title: string; status: string }>(tasks: T[], dayOf: (task: T) => string): T[] {
  const kept: T[] = [];
  const indexByKey = new Map<string, number>();
  for (const task of tasks) {
    const key = `${dayOf(task)}|${normalizedTitle(task.title)}`;
    const at = indexByKey.get(key);
    if (at === undefined) {
      indexByKey.set(key, kept.length);
      kept.push(task);
    } else if ((STATUS_RANK[task.status] ?? 0) > (STATUS_RANK[kept[at].status] ?? 0)) {
      kept[at] = task;
    }
  }
  return kept;
}

/** The status a regenerated task carries over from the same report's previous
 * version, matched by title, so re-running a report never resets work done. */
export function carriedStatus(previous: { title: string; status: string }[] | undefined): (title: string) => string | undefined {
  const byTitle = new Map<string, string>();
  for (const t of previous ?? []) {
    const key = normalizedTitle(t.title);
    const prev = byTitle.get(key);
    if (prev === undefined || (STATUS_RANK[t.status] ?? 0) > (STATUS_RANK[prev] ?? 0)) byTitle.set(key, t.status);
  }
  return (title: string) => byTitle.get(normalizedTitle(title));
}

/** Morning before EOD on the same day, days in order: the order dedupe keeps. */
export function compareReports(a: { date: string; reportType: string }, b: { date: string; reportType: string }): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.reportType === b.reportType) return 0;
  return a.reportType === 'morning' ? -1 : 1;
}

const MANAGING_ROLES = ['owner', 'admin', 'manager'];

/** Owners, admins and managers may review the whole shared board and act on
 * anyone's task; every other role sees and changes only their own and the
 * still-unassigned ones. */
export function canManageAllTasks(roles: string[] | undefined): boolean {
  return (roles ?? []).some((r) => MANAGING_ROLES.includes(r));
}
