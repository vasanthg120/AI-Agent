import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { businessDayOf, businessDayRange } from '../common/business-day';
import { AutomationConfigService } from './automation-config.service';
import { WorkTaskEvent, WorkTaskEventDocument } from './schemas/work-task-event.schema';
import { WorkTaskReason, WorkTaskReasonDocument } from './schemas/work-task-reason.schema';
import { WorkTask, WorkTaskDocument } from './schemas/work-task.schema';
import { effectiveStatus } from './task-lifecycle';
import { CompletionEvidence, EffectiveTaskStatus, TaskPriority, TaskStatus, VerificationState } from './task-types';

export interface TaskReasonView {
  reason: string;
  date: string;
  at: Date;
}

export interface TaskView {
  id: string;
  assignedTo: string;
  title: string;
  description?: string;
  priority: TaskPriority;
  dueDate?: Date;
  status: TaskStatus;
  effectiveStatus: EffectiveTaskStatus;
  sourcePlatform: string;
  sourceType: string;
  sourceRecordId: string;
  sourceUrl?: string;
  sourceStatus?: string;
  /** Business day the work first appeared on this person's To-Do. */
  assignedDate?: string;
  lastSyncedAt?: Date;
  /** Source verification: when the source last confirmed this task's state, or why it could not. */
  verification?: VerificationState;
  lastVerifiedAt?: Date;
  verificationNote?: string;
  completedAt?: Date;
  completionEvidence?: CompletionEvidence;
  /** The employee's latest incomplete-work reason (stored separately; never changes the status). */
  reason?: TaskReasonView;
}

export interface DayCounts {
  /** All open work: pending, in progress, blocked, overdue and unable to verify. */
  open: number;
  pending: number;
  inProgress: number;
  overdue: number;
  completed: number;
  blocked: number;
  unableToVerify: number;
  /** Legacy field kept for older clients; always 0 now that the manual verification flow is gone. */
  awaitingVerification: number;
}

export interface DayView {
  userId: string;
  date: string;
  timezone: string;
  /** Open work that is not late and could be verified (pending, in progress, blocked). */
  open: TaskView[];
  overdue: TaskView[];
  /** Open work whose source could not confirm its state on the last sync. */
  unableToVerify: TaskView[];
  /** Completed on this business day, each with its evidence. */
  completed: TaskView[];
  counts: DayCounts;
}

export interface ActivityView {
  at: Date;
  type: string;
  actor: string;
  taskId: string;
  taskTitle?: string;
  note?: string;
}

const PRIORITY_ORDER: Record<TaskPriority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const byUrgency = (a: TaskView, b: TaskView) =>
  PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity) || a.title.localeCompare(b.title);

export function toTaskView(t: WorkTaskDocument, now: Date, timezone?: string): TaskView {
  return {
    id: String(t._id),
    assignedTo: t.assignedTo,
    title: t.title,
    description: t.description,
    priority: t.priority,
    dueDate: t.dueDate,
    status: t.status,
    effectiveStatus: effectiveStatus(t, now),
    sourcePlatform: t.sourcePlatform,
    sourceType: t.sourceType,
    sourceRecordId: t.sourceRecordId,
    sourceUrl: t.sourceUrl,
    sourceStatus: t.sourceStatus,
    assignedDate: t.assignedDate ?? (timezone && t.firstSyncedAt ? businessDayOf(timezone, t.firstSyncedAt) : undefined),
    lastSyncedAt: t.lastSyncedAt,
    verification: t.verification,
    lastVerifiedAt: t.lastVerifiedAt,
    verificationNote: t.verificationNote,
    completedAt: t.completedAt,
    completionEvidence: t.completionEvidence,
  };
}

export function emptyCounts(): DayCounts {
  return { open: 0, pending: 0, inProgress: 0, overdue: 0, completed: 0, blocked: 0, unableToVerify: 0, awaitingVerification: 0 };
}

/** Read side of the work tasks. Callers must already have checked the viewer may see `userId` (WorkAccessService). */
@Injectable()
export class TaskQueryService {
  constructor(
    @InjectModel(WorkTask.name) private tasks: Model<WorkTaskDocument>,
    @InjectModel(WorkTaskEvent.name) private events: Model<WorkTaskEventDocument>,
    private config: AutomationConfigService,
    @InjectModel(WorkTaskReason.name) private reasons?: Model<WorkTaskReasonDocument>,
  ) {}

  /** One person's board for one business day (default: today in the organization's timezone). */
  /** When this person's first task was collected (null: never). */
  async firstTaskAt(organizationId: string, userId: string): Promise<Date | null> {
    const first = await this.tasks.findOne({ organizationId, assignedTo: userId }).sort({ createdAt: 1 }).select('createdAt').lean().exec();
    return (first as { createdAt?: Date } | null)?.createdAt ?? null;
  }

  async dayView(organizationId: string, userId: string, opts: { date?: string; now?: Date } = {}): Promise<DayView> {
    const now = opts.now ?? new Date();
    const timezone = await this.config.effectiveTimezone(organizationId);
    const date = opts.date ?? businessDayOf(timezone, now);
    const { start, end } = businessDayRange(timezone, date, date);

    const live = await this.tasks.find({ organizationId, assignedTo: userId, isActive: true, status: { $ne: 'completed' } }).limit(1000).exec();
    const done = await this.tasks.find({ organizationId, assignedTo: userId, status: 'completed', completedAt: { $gte: start, $lt: end } }).limit(500).exec();

    // For a past day, work that was due later than that day is not "overdue" on it.
    const asOf = end.getTime() < now.getTime() ? end : now;
    const views = live.map((t) => toTaskView(t, asOf, timezone));
    const completed = done.map((t) => toTaskView(t, now, timezone)).sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));
    await this.attachReasons(organizationId, userId, views);

    const overdue = views.filter((v) => v.effectiveStatus === 'overdue').sort(byUrgency);
    const unableToVerify = views.filter((v) => v.effectiveStatus === 'unable_to_verify').sort(byUrgency);
    const open = views.filter((v) => v.effectiveStatus !== 'overdue' && v.effectiveStatus !== 'unable_to_verify').sort(byUrgency);

    return {
      userId,
      date,
      timezone,
      open,
      overdue,
      unableToVerify,
      completed,
      counts: {
        open: views.length,
        pending: open.filter((v) => v.effectiveStatus === 'pending').length,
        inProgress: open.filter((v) => v.effectiveStatus === 'in_progress').length,
        overdue: overdue.length,
        completed: completed.length,
        blocked: open.filter((v) => v.effectiveStatus === 'blocked').length,
        unableToVerify: unableToVerify.length,
        awaitingVerification: 0,
      },
    };
  }

  /** Latest reason per task, attached in place. */
  async attachReasons(organizationId: string, userId: string, views: TaskView[]): Promise<void> {
    if (!this.reasons || views.length === 0) return;
    const latest = await this.latestReasons(organizationId, userId, views.map((v) => v.id));
    for (const v of views) {
      const r = latest.get(v.id);
      if (r) v.reason = r;
    }
  }

  /** The most recent reason the assignee gave for each of these tasks. */
  async latestReasons(organizationId: string, userId: string, taskIds: string[]): Promise<Map<string, TaskReasonView>> {
    const out = new Map<string, TaskReasonView>();
    if (!this.reasons || taskIds.length === 0) return out;
    const rows = await this.reasons.find({ organizationId, userId, taskId: { $in: taskIds } }).sort({ createdAt: -1 }).limit(2000).exec();
    for (const r of rows) if (!out.has(r.taskId)) out.set(r.taskId, { reason: r.reason, date: r.date, at: r.createdAt });
    return out;
  }

  /** What happened to this person's work on a business day, newest first (Today's activities). */
  async activity(organizationId: string, userId: string, opts: { date?: string; now?: Date } = {}): Promise<ActivityView[]> {
    const timezone = await this.config.effectiveTimezone(organizationId);
    const date = opts.date ?? businessDayOf(timezone, opts.now ?? new Date());
    const { start, end } = businessDayRange(timezone, date, date);
    const rows = await this.events.find({ organizationId, userId, at: { $gte: start, $lt: end } }).sort({ at: -1 }).limit(200).exec();
    const ids = [...new Set(rows.map((r) => r.taskId))];
    const titles = new Map<string, string>();
    if (ids.length) for (const t of await this.tasks.find({ organizationId, _id: { $in: ids } }).exec()) titles.set(String(t._id), t.title);
    return rows
      // Pure refreshes from the source are noise in a person's day.
      .filter((r) => r.type !== 'updated')
      .map((r) => ({ at: r.at, type: r.type, actor: r.actor, taskId: r.taskId, taskTitle: titles.get(r.taskId), note: r.note }));
  }

  /** Everyone who has open tracked work, or finished tracked work in [start, end). */
  async assigneesWithWork(organizationId: string, start: Date, end: Date): Promise<string[]> {
    const open = await this.tasks.find({ organizationId, isActive: true, status: { $ne: 'completed' } }).select('assignedTo').limit(20000).lean().exec();
    const done = await this.tasks.find({ organizationId, status: 'completed', completedAt: { $gte: start, $lt: end } }).select('assignedTo').limit(20000).lean().exec();
    return [...new Set([...open, ...done].map((t) => t.assignedTo))];
  }

  /** Counts for a set of people (manager dashboard). */
  async teamCounts(organizationId: string, userIds: string[], opts: { now?: Date } = {}) {
    const now = opts.now ?? new Date();
    const timezone = await this.config.effectiveTimezone(organizationId);
    const today = businessDayOf(timezone, now);
    const { start, end } = businessDayRange(timezone, today, today);
    const live = userIds.length ? await this.tasks.find({ organizationId, assignedTo: { $in: userIds }, isActive: true, status: { $ne: 'completed' } }).limit(5000).exec() : [];
    const done = userIds.length ? await this.tasks.find({ organizationId, assignedTo: { $in: userIds }, status: 'completed', completedAt: { $gte: start, $lt: end } }).limit(5000).exec() : [];
    const reasons = userIds.length && this.reasons ? await this.reasons.find({ organizationId, userId: { $in: userIds }, date: today }).select('userId taskId').lean().exec() : [];
    type Row = { open: number; overdue: number; completedToday: number; blocked: number; unableToVerify: number; reasons: number; completionPct: number; awaitingVerification: number };
    const out = new Map<string, Row>();
    for (const id of userIds) out.set(id, { open: 0, overdue: 0, completedToday: 0, blocked: 0, unableToVerify: 0, reasons: 0, completionPct: 0, awaitingVerification: 0 });
    for (const t of live) {
      const row = out.get(t.assignedTo);
      if (!row) continue;
      const s = effectiveStatus(t, now);
      if (s === 'overdue') row.overdue += 1;
      if (s === 'unable_to_verify') row.unableToVerify += 1;
      if (s === 'blocked') row.blocked += 1;
      row.open += 1;
    }
    for (const t of done) {
      const row = out.get(t.assignedTo);
      if (row) row.completedToday += 1;
    }
    const reasonTasks = new Map<string, Set<string>>();
    for (const r of reasons as { userId: string; taskId: string }[]) {
      if (!reasonTasks.has(r.userId)) reasonTasks.set(r.userId, new Set());
      reasonTasks.get(r.userId)!.add(r.taskId);
    }
    for (const [id, row] of out) {
      row.reasons = reasonTasks.get(id)?.size ?? 0;
      const total = row.open + row.completedToday;
      row.completionPct = total === 0 ? 0 : Math.round((row.completedToday / total) * 100);
    }
    return out;
  }
}
