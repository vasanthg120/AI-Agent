// Follow-up automation rules: the Customer 360° follow-up plan (customer-lifecycle.ts followUpPlan) → Tasks. Pure.
//
// Planning and task creation only. Nothing here sends an email or a WhatsApp message: a task is a reminder for a person.
// Idempotent by construction: every task carries a cycle key (`quote:<id>#<attempt>`), so the same due follow-up
// can never become two tasks, and the next one only appears after the previous follow-up was really sent.

import type { PlannedFollowUp } from '../customer-intelligence/customer-lifecycle';

export interface AutomationSettings {
  /** Off by default: an administrator turns it on. */
  enabled: boolean;
  /** Working window, organization time zone. Tasks fall due inside it. */
  startHour: number;
  endHour: number;
  /** ISO weekday numbers that are working days (1 = Monday … 7 = Sunday). */
  workDays: number[];
  /** YYYY-MM-DD days off. */
  holidays: string[];
  /** Addresses never followed up (e.g. asked not to be contacted). */
  suppressedEmails: string[];
  /** Give the task to the customer's rep when they have one. */
  assignToRep: boolean;
  /** At most this many new tasks per organization per run — a safety valve against floods. */
  maxTasksPerRun: number;
}

export const DEFAULT_AUTOMATION_SETTINGS: AutomationSettings = {
  enabled: false,
  startHour: 9,
  endHour: 17,
  workDays: [1, 2, 3, 4, 5],
  holidays: [],
  suppressedEmails: [],
  assignToRep: true,
  maxTasksPerRun: 100,
};

const clampInt = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);

export function cleanSettings(raw: Partial<AutomationSettings> | null | undefined): AutomationSettings {
  const d = DEFAULT_AUTOMATION_SETTINGS;
  const startHour = clampInt(raw?.startHour, 0, 23, d.startHour);
  const endHour = clampInt(raw?.endHour, 1, 24, d.endHour);
  const workDays = Array.isArray(raw?.workDays) ? [...new Set(raw!.workDays.filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort() : d.workDays;
  return {
    enabled: raw?.enabled === true,
    startHour,
    endHour: endHour > startHour ? endHour : Math.min(startHour + 1, 24),
    workDays: workDays.length ? workDays : d.workDays,
    holidays: Array.isArray(raw?.holidays) ? [...new Set(raw!.holidays.filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h)))].slice(0, 366) : [],
    suppressedEmails: Array.isArray(raw?.suppressedEmails) ? [...new Set(raw!.suppressedEmails.map((e) => String(e).trim().toLowerCase()).filter((e) => e.includes('@')))].slice(0, 5000) : [],
    assignToRep: raw?.assignToRep !== false,
    maxTasksPerRun: clampInt(raw?.maxTasksPerRun, 1, 1000, d.maxTasksPerRun),
  };
}

/** Local date parts of an instant in a time zone. */
function local(at: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday as string] ?? 1;
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute), weekday };
}

/** The instant a local wall-clock time (day, hour) is, in a time zone (DST-safe by correcting the offset twice). */
function instantOf(day: string, hour: number, timeZone: string): Date {
  let guess = new Date(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
  for (let i = 0; i < 2; i++) {
    const l = local(guess, timeZone);
    const wanted = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
    const seen = Date.parse(`${l.day}T${String(l.hour).padStart(2, '0')}:${String(l.minute).padStart(2, '0')}:00Z`);
    guess = new Date(guess.getTime() + (wanted - seen));
  }
  return guess;
}

/** `due` moved forward, if needed, into the next working window (working day, not a holiday, between the hours). */
export function nextWorkingTime(due: Date, settings: Pick<AutomationSettings, 'startHour' | 'endHour' | 'workDays' | 'holidays'>, timeZone: string): Date {
  let at = due;
  for (let i = 0; i < 400; i++) {
    const l = local(at, timeZone);
    const working = settings.workDays.includes(l.weekday) && !settings.holidays.includes(l.day);
    if (working && l.hour >= settings.startHour && l.hour < settings.endHour) return at;
    if (working && l.hour < settings.startHour) return instantOf(l.day, settings.startHour, timeZone);
    // After hours or a day off: the start of the next day.
    const next = new Date(Date.parse(`${l.day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    at = instantOf(next, settings.startHour, timeZone);
  }
  return due;
}

export interface OpenAutomationTask {
  id: string;
  cycleKey: string;
  key: string;
}

export interface AutomationDecision {
  create: { item: PlannedFollowUp; cycleKey: string; title: string; dueDate: Date }[];
  close: { task: OpenAutomationTask; reason: string }[];
  skipped: { item: PlannedFollowUp; reason: string }[];
}

export const cycleKeyOf = (item: Pick<PlannedFollowUp, 'key' | 'attempts'>) => `${item.key}#${item.attempts + 1}`;

/**
 * What to do for one customer: create a task for each follow-up that is due now (unless one exists for that very
 * cycle, open or done), and close open automation tasks that are no longer needed — the customer replied, the
 * quotation was decided, the balance was paid, the follow-up was sent (a new cycle began), or the customer opted out.
 */
export function decide(input: {
  plan: PlannedFollowUp[];
  openTasks: OpenAutomationTask[];
  /** Cycle keys that already had a task (open or done) — never recreated. */
  existingCycleKeys: Set<string>;
  optedOut: boolean;
  suppressed: boolean;
  now: Date;
  settings: AutomationSettings;
  timeZone: string;
}): AutomationDecision {
  const out: AutomationDecision = { create: [], close: [], skipped: [] };
  const byKey = new Map(input.plan.map((p) => [p.key, p]));
  const stop = input.optedOut ? 'The customer opted out of follow-ups.' : input.suppressed ? 'The customer’s address is on the suppression list.' : undefined;

  for (const task of input.openTasks) {
    const item = byKey.get(task.key);
    const reason =
      stop ??
      (!item
        ? 'No longer needed: nothing is outstanding on it any more.'
        : item.status === 'suppressed'
          ? `No longer needed: ${item.reason}`
          : item.status === 'limit_reached'
            ? `Stopped: ${item.reason}`
            : cycleKeyOf(item) !== task.cycleKey
              ? 'Done: the follow-up was sent.'
              : undefined);
    if (reason) out.close.push({ task, reason });
  }

  for (const item of input.plan) {
    if (item.status !== 'due') continue;
    if (stop) {
      out.skipped.push({ item, reason: stop });
      continue;
    }
    const cycleKey = cycleKeyOf(item);
    if (input.existingCycleKeys.has(cycleKey)) continue;
    const title =
      item.kind === 'quotation'
        ? `Follow up ${item.label}${item.attempts ? ` (follow-up ${item.attempts + 1} of ${item.maxAttempts})` : ''}`
        : `Payment reminder: ${item.label}${item.attempts ? ` (reminder ${item.attempts + 1} of ${item.maxAttempts})` : ''}`;
    out.create.push({ item, cycleKey, title, dueDate: nextWorkingTime(item.dueAt && item.dueAt > input.now ? item.dueAt : input.now, input.settings, input.timeZone) });
  }
  return out;
}
