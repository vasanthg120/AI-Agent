import { EodAssessment, EodSections, PlatformSummary, TaskSnapshot } from './schemas/eod-report.schema';
import { DayView, TaskView } from './task-query.service';

const FOLLOW_UP_TYPES = new Set(['follow_up_reminder', 'email_reply_owed', 'gmail_reply_owed', 'gmail_promise']);
const NEXT_DAY_LIMIT = 10;

export function snapshot(t: TaskView): TaskSnapshot {
  return {
    taskId: t.id,
    title: t.title,
    priority: t.priority,
    status: t.effectiveStatus,
    dueDate: t.dueDate,
    sourcePlatform: t.sourcePlatform,
    sourceType: t.sourceType,
    sourceUrl: t.sourceUrl,
    evidence: t.completionEvidence
      ? { type: t.completionEvidence.type, detail: t.completionEvidence.detail, at: t.completionEvidence.at, verifiedBy: t.completionEvidence.verifiedBy }
      : undefined,
    assignedDate: t.assignedDate,
    lastVerifiedAt: t.lastVerifiedAt,
    verificationNote: t.effectiveStatus === 'unable_to_verify' ? t.verificationNote : undefined,
  };
}

const CRM_PLATFORMS = new Set(['haive', 'pantheras', 'hoops', 'hubspot', 'salesforce', 'zoho']);

/**
 * Platform-wise breakdown: every platform that had tracked work today or reported
 * verified activity. Activity is only attributed where the platform itself
 * records it (Outlook replies sent, CRM activity log, calendar meetings).
 */
export function platformSummary(day: Pick<DayView, 'open' | 'overdue' | 'completed'> & { unableToVerify?: TaskView[] }, extra: ExtraFacts): PlatformSummary[] {
  const rows = new Map<string, PlatformSummary>();
  const row = (platform: string) => {
    if (!rows.has(platform)) rows.set(platform, { platform, completed: 0, pending: 0, overdue: 0, blocked: 0, unableToVerify: 0, activity: 0 });
    return rows.get(platform)!;
  };
  for (const t of day.completed) row(t.sourcePlatform).completed += 1;
  for (const t of day.overdue) row(t.sourcePlatform).overdue += 1;
  for (const t of day.unableToVerify ?? []) row(t.sourcePlatform).unableToVerify += 1;
  for (const t of day.open) {
    if (t.effectiveStatus === 'blocked') row(t.sourcePlatform).blocked += 1;
    else row(t.sourcePlatform).pending += 1;
  }
  if (extra.repliesSent > 0) Object.assign(row('outlook'), { activity: extra.repliesSent, activityLabel: 'customer replies sent' });
  if (extra.crmUpdates.length > 0) {
    const crm = [...rows.keys()].find((p) => CRM_PLATFORMS.has(p)) ?? 'crm';
    const r = row(crm);
    r.activity += extra.crmUpdates.length;
    r.activityLabel = 'CRM updates recorded';
  }
  if (extra.meetings.items.length > 0) Object.assign(row('outlook_calendar'), { activity: extra.meetings.items.length, activityLabel: 'meetings on the calendar' });
  return [...rows.values()].sort((a, b) => a.platform.localeCompare(b.platform));
}

export interface ExtraFacts {
  meetings: EodSections['meetings'];
  repliesSent: number;
  crmUpdates: EodSections['crmUpdates'];
  /** Task actions the person themself took today (status changes, verification requests). */
  ownActions?: number;
  /** Whether every activity source (mail, CRM log) could be read. */
  activityReadable?: boolean;
  syncHealth?: EodAssessment['syncHealth'];
  syncNotes?: string[];
}

/**
 * Reads the day without turning missing data into a verdict on the person.
 * "sync_unreliable" wins whenever a source could not be read and nothing was
 * verifiably completed: with no data we cannot say "no work" or "no results".
 */
export function assess(counts: EodSections['counts'], extra: ExtraFacts): EodAssessment {
  const syncHealth = extra.syncHealth ?? 'ok';
  const openCount = counts.pending + counts.overdue + counts.blocked + counts.awaitingVerification + (counts.unableToVerify ?? 0);
  const assignedWork = openCount + counts.completed > 0;
  const completedWork = counts.completed > 0;
  const activityDetected = (extra.repliesSent ?? 0) > 0 || extra.crmUpdates.length > 0 || extra.meetings.items.length > 0 || (extra.ownActions ?? 0) > 0;
  const activitySignals = extra.meetings.source === 'outlook_calendar' && extra.activityReadable !== false ? 'complete' : 'partial';
  let headline: EodAssessment['headline'];
  if (completedWork) headline = 'worked';
  else if (syncHealth !== 'ok') headline = 'sync_unreliable';
  else if (assignedWork) headline = 'no_completed_work';
  else headline = 'no_assigned_work';
  return { headline, assignedWork, completedWork, activityDetected, activitySignals, syncHealth, syncNotes: extra.syncNotes ?? [] };
}

/** One plain sentence for the headline — never a productivity judgement. */
export function headlineSentence(a: EodAssessment, counts: EodSections['counts']): string {
  switch (a.headline) {
    case 'sync_unreliable':
      return 'This report cannot show what was assigned or done: at least one connected source could not be read or has not synchronized. It says nothing about the employee’s productivity.';
    case 'no_assigned_work':
      return a.activityDetected
        ? 'No work is assigned to this person in the connected platforms. Some activity was detected today (listed below).'
        : 'No work is assigned to this person in the connected platforms, and no activity was detected. This is not a statement about their productivity: work done outside the connected platforms is not visible here.';
    case 'no_completed_work':
      return `${counts.pending + counts.overdue + counts.blocked + counts.awaitingVerification + (counts.unableToVerify ?? 0)} task(s) are assigned and none was completed with verified evidence today.${a.activityDetected ? ' Other activity was detected today (listed below).' : ' No other activity was detected.'}`;
    default:
      return '';
  }
}

/**
 * Turns one person's verified day into the report sections. Completed means
 * completed in the tracked data with its evidence; nothing is inferred. Open work
 * is split by its real state, and next-day priorities are the most urgent open
 * work (overdue first) — a ranking of existing tasks, not new commitments.
 */
export function buildSections(day: Omit<DayView, 'unableToVerify'> & { unableToVerify?: TaskView[] }, extra: ExtraFacts): EodSections {
  const unverifiable = day.unableToVerify ?? [];
  const openAll = [...day.overdue, ...day.open, ...unverifiable];
  // Blocked is the source's own state; overdue wins over it (it is listed once, as overdue).
  const pending = day.open.filter((t) => t.status !== 'blocked');
  const blocked = day.open.filter((t) => t.status === 'blocked');
  const counts = {
    completed: day.completed.length,
    pending: pending.length,
    overdue: day.overdue.length,
    blocked: blocked.length,
    awaitingVerification: 0,
    unableToVerify: unverifiable.length,
  };
  const followUp = (t: TaskView) => FOLLOW_UP_TYPES.has(t.sourceType);
  return {
    completed: day.completed.map(snapshot),
    pending: pending.map(snapshot),
    overdue: day.overdue.map(snapshot),
    blocked: blocked.map(snapshot),
    awaitingVerification: [],
    unableToVerify: unverifiable.map(snapshot),
    platforms: platformSummary(day, extra),
    meetings: extra.meetings,
    customerFollowUps: {
      repliesSent: extra.repliesSent,
      completed: day.completed.filter(followUp).map(snapshot),
      pending: openAll.filter(followUp).map(snapshot),
    },
    crmUpdates: extra.crmUpdates,
    nextDayPriorities: [...day.overdue, ...day.open].slice(0, NEXT_DAY_LIMIT).map(snapshot),
    counts,
    assessment: assess(counts, extra),
  };
}

/** The narrative when the AI is unavailable (or not paid for): plain facts from the same sections. */
export function deterministicSummary(name: string, date: string, s: EodSections): string {
  const parts: string[] = [];
  const c = s.counts;
  if (s.assessment && s.assessment.headline !== 'worked') parts.push(headlineSentence(s.assessment, c));
  parts.push(`${name}'s end-of-day for ${date}: ${c.completed} task(s) completed, ${c.pending} pending, ${c.overdue} overdue${c.blocked ? `, ${c.blocked} blocked` : ''}${c.unableToVerify ? `, ${c.unableToVerify} unable to verify` : ''}.`);
  if (s.customerFollowUps.repliesSent) parts.push(`${s.customerFollowUps.repliesSent} customer email repl${s.customerFollowUps.repliesSent === 1 ? 'y was' : 'ies were'} sent.`);
  if (s.meetings.items.length) parts.push(`${s.meetings.items.length} meeting(s) on the calendar.`);
  if (s.crmUpdates.length) parts.push(`${s.crmUpdates.length} CRM update(s) recorded.`);
  if (s.nextDayPriorities.length) parts.push(`Top next-day priorities: ${s.nextDayPriorities.slice(0, 3).map((t) => t.title).join('; ')}.`);
  return parts.join(' ');
}
