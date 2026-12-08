import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { businessDayOf } from '../common/business-day';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { AutomationConfigService } from './automation-config.service';
import { EodDeliveryService } from './eod-delivery.service';
import { EodReportService } from './eod-report.service';
import { TaskSyncService } from './task-sync.service';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';
import { NotificationsService } from '../notifications/notifications.service';
import { EodReportDocument } from './schemas/eod-report.schema';
import { isWorkingDay } from './task-types';

export type DailyGenerationState = 'disabled' | 'not_due' | 'non_working_day' | 'done' | 'generated' | 'running' | 'retry';

export interface DayStatus {
  date: string;
  timezone: string;
  workdayStart: string;
  eodTime: string;
  /** When today's To-Do was generated for this person (at their first sign-in) or for the organization at the start of the working day (null: not yet). */
  todoGeneratedAt: Date | null;
  /** What generated today's To-Do: the person's own sign-in, or the start-of-day schedule. */
  todoGeneratedBy: 'login' | 'schedule' | null;
  /** Whether the configured EOD time has passed for this business day. */
  eodDue: boolean;
  enabled: boolean;
  /** Whether this business day is one of the organization's working days (no scheduled To-Do or EOD report otherwise). */
  workingDay: boolean;
}

/** Wall-clock minutes since midnight in a zone. */
export function minutesInZone(timeZone: string, instant: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute');
}

export const hhmmToMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** After this many minutes past the configured time a run is reported as "late" (the server was down, etc.). */
const LATE_AFTER_MINUTES = 30;
/** How far back a sign-in looks for EOD reports that were never generated (e.g. the server was down at EOD time). */
export const LOGIN_EOD_LOOKBACK_DAYS = 7;
/** A sign-in re-analyses the EOD at most this often per person (page reloads do not repeat the work). */
const LOGIN_EOD_MIN_INTERVAL_MS = 10 * 60 * 1000;

export interface LoginOutcome {
  date?: string;
  todo: 'disabled' | 'generated' | 'refreshed' | 'recently_synced' | 'already_running';
  /** EOD reports this sign-in generated (missed earlier days, or today once the EOD time has passed). */
  eodGenerated: string[];
  eod: 'disabled' | 'checked' | 'recently_checked';
}

const userTodoScope = (date: string, userId: string) => `todo-user:${date}:${userId}`;

/** The business day `days` before `date` (YYYY-MM-DD, calendar arithmetic). */
function dayBefore(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * The background jobs, built on the same primitives as the store
 * scheduler (@nestjs/schedule, atomic claim, timezone-aware business days):
 *  - every 10 minutes: once each organization's working day has started, generate
 *    the day's To-Do (a full sync of every employee) exactly once per business day.
 *    A login after that time runs the same idempotent check, so a missed job is
 *    caught up without duplicates;
 *  - every 30 minutes: reconcile every organization's task data against the sources;
 *  - every 10 minutes: for each organization whose EOD time has passed today,
 *    do one final sync, generate the report of every employee who has none yet,
 *    and deliver. "Has none yet" is re-evaluated each tick, so a crash,
 *    restart or late start simply resumes where it stopped until the day ends,
 *    and nothing is ever generated or sent twice.
 */
@Injectable()
export class WorkSchedulerService {
  private readonly logger = new Logger(WorkSchedulerService.name);

  constructor(
    @InjectModel(Organization.name) private orgs: Model<OrganizationDocument>,
    private config: AutomationConfigService,
    private sync: TaskSyncService,
    private eod: EodReportService,
    private delivery: EodDeliveryService,
    @Optional() private notifications?: NotificationsService,
  ) {}

  private async activeOrganizationIds(): Promise<string[]> {
    const rows = await this.orgs.find({ status: { $ne: 'archived' } }).select('_id status').limit(5000).lean().exec();
    return rows.filter((o) => (o as { status?: string }).status !== 'suspended').map((o) => o._id.toString());
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  @ReportsJobFailures('work_daily_todo')
  async dailyTodoTick(): Promise<void> {
    for (const organizationId of await this.activeOrganizationIds()) {
      try {
        await this.ensureDailyGeneration(organizationId);
      } catch (err) {
        reportJobFailure(err, 'work_daily_todo', organizationId);
        this.logger.error(`Daily To-Do generation failed for org ${organizationId}: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Generates today's To-Do for the whole organization once the working day has
   * started — at most once per business day (atomic claim keyed by the date).
   * Safe to call from the scheduler and on every login: an already generated day
   * is a no-op, and a run that could not start is given back for the next caller.
   */
  async ensureDailyGeneration(organizationId: string, opts: { now?: Date } = {}): Promise<{ state: DailyGenerationState; date?: string }> {
    const now = opts.now ?? new Date();
    const cfg = await this.config.get(organizationId);
    if (!cfg.enabled) return { state: 'disabled' };
    const timezone = await this.config.effectiveTimezone(organizationId, cfg);
    const date = businessDayOf(timezone, now);
    const scope = `todo-gen:${date}`;
    if (await this.sync.finishedAt(organizationId, scope)) return { state: 'done', date };
    if (!isWorkingDay(cfg, date)) return { state: 'non_working_day', date };
    if (minutesInZone(timezone, now) < hhmmToMinutes(cfg.workdayStart)) return { state: 'not_due', date };
    if (!(await this.sync.claim(organizationId, scope, 24 * 60 * 60 * 1000, now))) return { state: 'running', date };
    try {
      const outcome = await this.sync.syncOrganization(organizationId, 'daily', { now });
      if (outcome.skipped === 'already_running') {
        // Another organization-wide sync holds the lock: let the next tick (or login) generate the day.
        await this.sync.abandon(organizationId, scope);
        return { state: 'retry', date };
      }
      await this.sync.release(organizationId, scope);
      return { state: 'generated', date };
    } catch (err) {
      await this.sync.abandon(organizationId, scope).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Everything a sign-in does, for that one person, at the time they sign in —
   * in addition to (never instead of) the scheduled start-of-day and EOD runs:
   *  - To-Do: the first sign-in of the business day generates the person's To-Do
   *    right away from every connected source, whatever the configured start time;
   *    later sign-ins refresh it (throttled as before);
   *  - EOD: their reports for earlier days that were never generated (the server
   *    was down at the EOD time, ...) are generated now and delivered, flagged as
   *    late; once today's EOD time has passed, today's report is generated now if
   *    the scheduler has not done it yet. Before the EOD time nothing is stored:
   *    the EOD page analyses the day live instead (EodReportService.preview).
   * Idempotent: the per-day claims and the unique report per (person, day) mean a
   * sign-in never duplicates a To-Do or a report, whatever the schedule did.
   */
  async onLogin(organizationId: string, userId: string, opts: { now?: Date } = {}): Promise<LoginOutcome> {
    const now = opts.now ?? new Date();
    const cfg = await this.config.get(organizationId);
    if (!cfg.enabled) return { todo: 'disabled', eod: 'disabled', eodGenerated: [] };
    const timezone = await this.config.effectiveTimezone(organizationId, cfg);
    const date = businessDayOf(timezone, now);

    // To-Do: once per person per business day, generated at sign-in (the claim is the "already generated" marker).
    let todo: LoginOutcome['todo'];
    const scope = userTodoScope(date, userId);
    if (!(await this.sync.finishedAt(organizationId, scope)) && (await this.sync.claim(organizationId, scope, 24 * 60 * 60 * 1000, now))) {
      try {
        const res = await this.sync.syncUser(organizationId, userId, 'login', { force: true, now });
        if (res.skipped) {
          await this.sync.abandon(organizationId, scope);
          todo = res.skipped === 'disabled' ? 'disabled' : 'already_running';
        } else {
          await this.sync.release(organizationId, scope);
          todo = 'generated';
        }
      } catch (err) {
        await this.sync.abandon(organizationId, scope).catch(() => undefined);
        throw err;
      }
    } else {
      const res = await this.sync.syncUser(organizationId, userId, 'login', { now });
      todo = res.skipped === 'recently_synced' ? 'recently_synced' : res.skipped === 'already_running' ? 'already_running' : 'refreshed';
    }

    // EOD: at most once every few minutes per person.
    if (!(await this.sync.claim(organizationId, `eod-login:${userId}`, LOGIN_EOD_MIN_INTERVAL_MS, now))) return { date, todo, eod: 'recently_checked', eodGenerated: [] };
    const eodGenerated: string[] = [];
    try {
      const nowMinutes = minutesInZone(timezone, now);
      const eodMinutes = hhmmToMinutes(cfg.eodTime);
      const days: { day: string; wasMissed: boolean }[] = [];
      const since = await this.automationStart(organizationId, userId);
      // Earlier days only from the first day automation tracked this person (a new person never gets back-filled
      // reports), and only the organization's working days (no report for a weekend or other day off).
      for (let i = LOGIN_EOD_LOOKBACK_DAYS; i >= 1 && since; i -= 1) {
        const day = dayBefore(date, i);
        if (day < since || !isWorkingDay(cfg, day)) continue;
        days.push({ day, wasMissed: true });
      }
      if (nowMinutes >= eodMinutes && isWorkingDay(cfg, date)) days.push({ day: date, wasMissed: nowMinutes > eodMinutes + LATE_AFTER_MINUTES });

      for (const { day, wasMissed } of days) {
        if (await this.eod.hasReport(organizationId, userId, day)) continue;
        if (!(await this.eod.eligibleEmployees(organizationId, day)).includes(userId)) continue;
        const res = await this.eod.generateForUser(organizationId, userId, day, { now, wasMissed, trigger: 'login', maxAttempts: cfg.maxDeliveryAttempts });
        if (res.created && res.report) {
          eodGenerated.push(day);
          await this.delivery.enqueue(res.report);
          await this.notifyGenerated(res.report);
        }
      }
      if (eodGenerated.length) await this.delivery.processDue(organizationId, now);
    } finally {
      await this.sync.release(organizationId, `eod-login:${userId}`);
    }
    return { date, todo, eod: 'checked', eodGenerated };
  }

  /** The first business day automation tracked this person (their first task or report), so a sign-in never invents reports for days before it existed. */
  private async automationStart(organizationId: string, userId: string): Promise<string | null> {
    return this.eod.firstTrackedDay(organizationId, userId);
  }

  /** Today's schedule for the To-Do / EOD pages: when the day starts and ends, and whether the To-Do was generated. */
  async dayStatus(organizationId: string, opts: { now?: Date; date?: string; userId?: string } = {}): Promise<DayStatus> {
    const now = opts.now ?? new Date();
    const cfg = await this.config.get(organizationId);
    const timezone = await this.config.effectiveTimezone(organizationId, cfg);
    const today = businessDayOf(timezone, now);
    const date = opts.date ?? today;
    const orgAt = await this.sync.finishedAt(organizationId, `todo-gen:${date}`);
    const userAt = opts.userId ? await this.sync.finishedAt(organizationId, userTodoScope(date, opts.userId)) : null;
    // Whichever came first for this person: their own sign-in or the start-of-day run.
    const byLogin = !!userAt && (!orgAt || userAt.getTime() < orgAt.getTime());
    return {
      date,
      timezone,
      workdayStart: cfg.workdayStart,
      eodTime: cfg.eodTime,
      todoGeneratedAt: byLogin ? userAt : orgAt,
      todoGeneratedBy: byLogin ? 'login' : orgAt ? 'schedule' : null,
      eodDue: date < today || minutesInZone(timezone, now) >= hhmmToMinutes(cfg.eodTime),
      enabled: cfg.enabled,
      workingDay: isWorkingDay(cfg, date),
    };
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  @ReportsJobFailures('work_task_sync')
  async scheduledSync(): Promise<void> {
    for (const organizationId of await this.activeOrganizationIds()) {
      try {
        await this.sync.syncOrganization(organizationId, 'schedule');
      } catch (err) {
        reportJobFailure(err, 'work_task_sync', organizationId);
        this.logger.error(`Scheduled sync failed for org ${organizationId}: ${(err as Error).message}`);
      }
    }
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  @ReportsJobFailures('work_eod')
  async eodTick(): Promise<void> {
    for (const organizationId of await this.activeOrganizationIds()) {
      try {
        await this.runEodForOrganization(organizationId);
      } catch (err) {
        // One organization's failure never stops the others.
        reportJobFailure(err, 'work_eod', organizationId);
        this.logger.error(`EOD run failed for org ${organizationId}: ${(err as Error).message}`);
      }
    }
  }

  /** One pass for one organization. Exposed for tests and the admin "run now". */
  async runEodForOrganization(organizationId: string, opts: { now?: Date; force?: boolean } = {}): Promise<{ generated: number; delivered: number; skipped?: string }> {
    const now = opts.now ?? new Date();
    const cfg = await this.config.get(organizationId);
    if (!cfg.enabled) return { generated: 0, delivered: 0, skipped: 'disabled' };
    const timezone = await this.config.effectiveTimezone(organizationId, cfg);
    const eodMinutes = hhmmToMinutes(cfg.eodTime);
    const nowMinutes = minutesInZone(timezone, now);
    if (!opts.force && nowMinutes < eodMinutes) {
      // Not EOD yet — but deliveries that failed earlier may be due for retry.
      return { generated: 0, delivered: await this.delivery.processDue(organizationId, now), skipped: 'before_eod_time' };
    }
    const date = businessDayOf(timezone, now);
    if (!opts.force && !isWorkingDay(cfg, date)) {
      // A day off: no report — but deliveries that failed earlier may still be due for retry.
      return { generated: 0, delivered: await this.delivery.processDue(organizationId, now), skipped: 'non_working_day' };
    }

    // Only one pass per organization at a time (a lock, not a once-a-day claim: the next tick resumes unfinished work).
    if (!(await this.sync.claim(organizationId, 'eod', 0, now))) return { generated: 0, delivered: 0, skipped: 'already_running' };
    try {
      // Step 1: the final synchronization of the day (at most once per day).
      if (await this.sync.claim(organizationId, `eod-sync:${date}`, 24 * 60 * 60 * 1000, now)) {
        await this.sync.syncOrganization(organizationId, 'eod', { now }).catch((err) => {
          reportJobFailure(err, 'work_eod_final_sync', organizationId);
          this.logger.error(`Final sync failed for org ${organizationId}: ${(err as Error).message}`);
        });
      }

      // Steps 2-7: one report per employee with tracked work; each is generated at most once.
      const wasMissed = !opts.force && nowMinutes > eodMinutes + LATE_AFTER_MINUTES;
      let generated = 0;
      for (const userId of await this.eod.eligibleEmployees(organizationId, date)) {
        const res = await this.eod.generateForUser(organizationId, userId, date, { now, wasMissed, trigger: opts.force ? 'manual' : 'schedule', maxAttempts: cfg.maxDeliveryAttempts });
        if (res.created && res.report) {
          generated += 1;
          await this.delivery.enqueue(res.report);
          await this.notifyGenerated(res.report);
        } else if (res.status === 'already_generated' && res.report) {
          // Crash recovery: a generated report whose delivery rows were never created gets them now (idempotent).
          await this.delivery.enqueue(res.report);
        }
      }

      // Step 8: send (and retry what is due).
      const delivered = await this.delivery.processDue(organizationId, now);
      return { generated, delivered };
    } finally {
      await this.sync.release(organizationId, 'eod');
    }
  }

  /** In-app notice to the employee and their reporting manager that the EOD report exists. Never blocks generation. */
  private async notifyGenerated(report: EodReportDocument): Promise<void> {
    if (!this.notifications) return;
    const c = report.sections?.counts;
    const line = c ? `${c.completed} completed, ${c.pending} pending, ${c.overdue} overdue, ${c.blocked} blocked${c.unableToVerify ? `, ${c.unableToVerify} unable to verify` : ''}.` : 'Your end-of-day report is ready.';
    const send = (userId: string, title: string) =>
      this.notifications!.create(userId, { title, description: line, kind: 'system', source: 'work-eod' }, report.organizationId).catch((err: Error) => this.logger.warn(`EOD notification failed: ${err.message}`));
    await send(report.userId, `Your EOD report for ${report.date} is ready`);
    if (report.managerId && report.managerId !== report.userId) await send(report.managerId, `EOD report: ${report.employeeName ?? 'a team member'} (${report.date})`);
  }
}
