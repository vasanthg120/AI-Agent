import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ChatService } from '../chat/chat.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Achievement } from '../gamification/achievements';
import { GamificationService } from '../gamification/gamification.service';
import { TimelineService } from '../timeline/timeline.service';
import { Account, AccountDocument } from '../crm/schemas/account.schema';
import { Contact, ContactDocument } from '../crm/schemas/contact.schema';
import { Deal, DealDocument } from '../crm/schemas/deal.schema';
import { Quote, QuoteDocument } from '../crm/schemas/quote.schema';
import { EmailIntelligenceItem, EmailIntelligenceItemDocument } from '../email-intelligence/schemas/email-intelligence-item.schema';
// Plain value import, not the module/service — RELEVANT_EMAIL_INTENTS is
// just an exported constant array, so this carries no NestJS DI/module
// dependency. Importing EmailIntelligenceModule itself here isn't an
// option: it imports CrmModule, which imports DashboardModule (see
// dashboard.module.ts's own comment) — a real cycle. Registering the
// EmailIntelligenceItem schema directly (below) is the established
// workaround this file's sibling dashboard.service.ts already uses.
import { RELEVANT_EMAIL_INTENTS } from '../email-intelligence/email-intelligence.service';
import { needsResponseMatch } from '../email-intelligence/email-response-state';
import { resolveAllowedAgentIds } from './agent-scope.util';
import { isTaskVisibleToUser } from './task-visibility.util';
import { canManageAllTasks, compareReports, dayRangeIn, dedupeDayTasks, storeTimeZoneFor, todayIn } from './task-day.util';
import { DailyReport, DailyReportDocument } from './schemas/daily-report.schema';
import { ListTasksQueryDto } from './dto/list-tasks-query.dto';

export interface TaskOut {
  id: string;
  title: string;
  priority: 'urgent' | 'high' | 'medium' | 'low';
  category?: string;
  isOverdue: boolean;
  status: 'todo' | 'in_progress' | 'done';
  agentId: string;
  reportId: string;
  reportType: 'morning' | 'eod';
  date: string;
  // Additive — set only when dashboard.service.ts's recordDailyReport could
  // resolve a real owner (see its attributeTask); undefined means the task
  // stays shared/unassigned exactly as every task was before this existed.
  assignedUserId?: string;
}

// "Today" and a day's [start, end) bounds come from task-day.util.ts, in the
// caller's store's own time zone — the zone StoreSettingsService stamps
// DailyReport.date in — so a createdAt/updatedAt/receivedAt check here never
// disagrees with which calendar day a DailyReport itself belongs to (it used
// to be UTC, which was a different day for most stores for part of each day).

export interface EodSummary {
  date: string;
  tasksCompleted: TaskOut[];
  tasksPending: TaskOut[];
  email: { received: number; sent: number; responded: number; pending: number };
  crm: { dealsCreated: number; dealsUpdated: number; quotesCreated: number; quotesUpdated: number };
  // Store-wide, never per-user — Contact/Account have no owner field to
  // scope by (confirmed: neither schema carries an ownerId/ownerUserId),
  // so attributing these to "you" specifically would be fabricated, not
  // real. Labeled as such in the API shape rather than silently implying
  // personal attribution the data can't support.
  newContactsAcrossOrg: number;
  newAccountsAcrossOrg: number;
  narrativeSummary: string | null;
  reportExists: boolean;
  reportGeneratedAt: Date | null;
}

@Injectable()
export class TasksService {
  constructor(
    @InjectModel(DailyReport.name) private reportModel: Model<DailyReportDocument>,
    @InjectModel(Deal.name) private dealModel: Model<DealDocument>,
    @InjectModel(Quote.name) private quoteModel: Model<QuoteDocument>,
    @InjectModel(Contact.name) private contactModel: Model<ContactDocument>,
    @InjectModel(Account.name) private accountModel: Model<AccountDocument>,
    @InjectModel(EmailIntelligenceItem.name) private emailModel: Model<EmailIntelligenceItemDocument>,
    private chatService: ChatService,
    private gamificationService: GamificationService,
    private timelineService: TimelineService,
  ) {}

  /** The caller's store's own "today" — the day DailyReports are stamped with
   * (see task-day.util.ts's storeTimeZoneFor). The pages start from this
   * rather than the browser's or the server's UTC date. */
  async today(caller: JwtPayload): Promise<{ date: string; timezone: string }> {
    const timezone = await this.timeZoneOf(caller);
    return { date: todayIn(timezone), timezone };
  }

  private timeZoneOf(caller: JwtPayload): Promise<string> {
    return storeTimeZoneFor(this.reportModel.db, caller.organizationId, caller.storeId);
  }

  async list(query: ListTasksQueryDto, caller: JwtPayload): Promise<{ tasks: TaskOut[] }> {
    const [allowedAgentIds, timezone] = await Promise.all([resolveAllowedAgentIds(this.chatService, caller), this.timeZoneOf(caller)]);
    return { tasks: await this.listTasks(query, caller, allowedAgentIds, timezone) };
  }

  private async listTasks(query: ListTasksQueryDto, caller: JwtPayload, allowedAgentIds: string[], timezone: string): Promise<TaskOut[]> {
    const today = todayIn(timezone);
    const from = query.dateFrom ?? today;
    const to = query.dateTo ?? query.dateFrom ?? today;

    const reports = await this.reportModel
      .find({ organizationId: caller.organizationId, agentId: { $in: allowedAgentIds }, date: { $gte: from, $lte: to } })
      .lean()
      .exec();
    reports.sort(compareReports);

    // Default (mine omitted) is the personal view — assigned-to-me or
    // still-unassigned tasks only, enforced here server-side regardless of
    // what the frontend sends. An explicit mine=false shows the full shared
    // board, but only to owners/admins/managers reviewing the whole store;
    // for any other role it is ignored, so an employee can never list another
    // employee's assigned tasks.
    const mineFilter = (query.mine ?? true) || !canManageAllTasks(caller.roles);

    const tasks = reports.flatMap((r) =>
      r.tasks
        .filter((t) => !mineFilter || isTaskVisibleToUser(t, caller.sub))
        .map((t) => ({
          id: t._id.toString(),
          title: t.title,
          priority: t.priority,
          category: t.category,
          // The AI flags a task overdue when it is generated; a task from an
          // earlier day that is still not done is overdue too.
          isOverdue: t.isOverdue || (r.date < today && t.status !== 'done'),
          status: t.status,
          agentId: r.agentId,
          reportId: r._id.toString(),
          reportType: r.reportType,
          date: r.date,
          assignedUserId: t.assignedUserId,
        })),
    );
    // Dedupe before the status filter, so a done copy of a task hides its
    // untouched twin even when only open tasks are asked for.
    return dedupeDayTasks(tasks, (t) => t.date).filter((t) => !query.status || t.status === query.status);
  }

  // mine defaults to true (same reasoning as list() above) — the calendar
  // heatmap's counts now reflect the viewer's own board by default, matching
  // whatever they'd actually see if they clicked into that day. reportType
  // is additive/optional — omitted (the TODO board's own calendar) keeps
  // counting both morning+eod reports exactly as before; the EOD page's own
  // calendar passes 'eod' so a day with only a morning report (no EOD one
  // generated yet) doesn't misleadingly show as having EOD data.
  async calendarSummary(requestedMonth: string, caller: JwtPayload, mine = true, reportType?: 'morning' | 'eod') {
    const allowedAgentIds = await resolveAllowedAgentIds(this.chatService, caller);
    // month goes into a regex below: anything but "YYYY-MM" (a missing or
    // malformed param) means the store's current month, never a raw pattern.
    const month = /^\d{4}-\d{2}$/.test(requestedMonth ?? '') ? requestedMonth : todayIn(await this.timeZoneOf(caller)).slice(0, 7);
    const reports = await this.reportModel
      .find({
        organizationId: caller.organizationId,
        agentId: { $in: allowedAgentIds },
        date: { $regex: `^${month}` },
        ...(reportType ? { reportType } : {}),
      })
      .lean()
      .exec();
    reports.sort(compareReports);

    // Same rule as list(): the full board only for owners/admins/managers.
    const mineFilter = mine || !canManageAllTasks(caller.roles);
    const byDate = new Map<string, { reportCount: number; tasks: { title: string; status: string; priority: string }[] }>();
    for (const r of reports) {
      const visibleTasks = mineFilter ? r.tasks.filter((t) => isTaskVisibleToUser(t, caller.sub)) : r.tasks;
      const cur = byDate.get(r.date) ?? { reportCount: 0, tasks: [] };
      cur.reportCount += 1;
      cur.tasks.push(...visibleTasks);
      byDate.set(r.date, cur);
    }
    // Counted after the same per-day dedupe list() applies, so a day's dot
    // shows the number of tasks the board for that day actually lists.
    return {
      month,
      days: [...byDate.entries()].map(([date, v]) => {
        const tasks = dedupeDayTasks(v.tasks, () => date);
        return { date, reportCount: v.reportCount, taskCount: tasks.length, hasUrgent: tasks.some((t) => t.priority === 'urgent') };
      }),
    };
  }

  /** The real, non-LLM "what happened [that day]" data behind the EOD page —
   * every figure here is a live aggregate against the actual data it
   * describes (never an LLM-narrated approximation), matching this
   * codebase's own established "never fabricate a number" convention (see
   * gross-margin-report.service.ts / vendor-profitability.service.ts). The
   * one AI-generated piece (narrativeSummary) is read from the SAME
   * DailyReport a scheduled crew run already produced — reused, not
   * regenerated, so calling this endpoint never triggers a new LLM call.
   * `date` defaults to today (the original behavior) — the EOD page's
   * Calendar view passes an explicit past date to look up a historical
   * day's EOD report the exact same way. An invalid/malformed date string
   * falls back to today rather than building a garbage Mongo range from it. */
  async getEodSummary(caller: JwtPayload, requestedDate?: string): Promise<EodSummary> {
    const [allowedAgentIds, timezone] = await Promise.all([resolveAllowedAgentIds(this.chatService, caller), this.timeZoneOf(caller)]);
    const date = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : todayIn(timezone);
    // The store's own calendar day (the zone its DailyReports are dated in),
    // so email/CRM activity is counted over the same day as the tasks.
    const { start, end } = dayRangeIn(timezone, date);
    const { organizationId, sub: userId } = caller;

    const [tasks, emailReceived, emailSent, emailResponded, emailPending, dealsCreated, dealsUpdated, quotesCreated, quotesUpdated, newContacts, newAccounts, eodReport] =
      await Promise.all([
        // Always the caller's own view (mine), whatever their role.
        this.listTasks({ dateFrom: date, dateTo: date, mine: true }, caller, allowedAgentIds, timezone),
        this.emailModel.countDocuments({ organizationId, userId, intent: { $in: RELEVANT_EMAIL_INTENTS }, receivedAt: { $gte: start, $lt: end } }).exec(),
        this.emailModel.countDocuments({ organizationId, userId, intent: { $in: RELEVANT_EMAIL_INTENTS }, sentAt: { $gte: start, $lt: end } }).exec(),
        // "Responded" mirrors EmailIntelligenceService.getEmailProductivityStats'
        // own completed-match: answered through this app (sentAt), directly in
        // the mailbox owner's real Outlook client (externalReplyDetectedAt), or
        // by a later reply in the same thread (threadRespondedAt) — exactly one
        // of the three per message, so never double-counted.
        this.emailModel
          .countDocuments({
            organizationId,
            userId,
            intent: { $in: RELEVANT_EMAIL_INTENTS },
            $or: [
              { sentAt: { $gte: start, $lt: end } },
              { externalReplyDetectedAt: { $gte: start, $lt: end } },
              { threadRespondedAt: { $gte: start, $lt: end } },
            ],
          })
          .exec(),
        // Pending = a reply is still owed and nobody has given one — the
        // shared definition, not the AI draft's approval status.
        this.emailModel
          .countDocuments({ organizationId, userId, intent: { $in: RELEVANT_EMAIL_INTENTS }, ...needsResponseMatch() })
          .exec(),
        this.dealModel.countDocuments({ organizationId, ownerId: userId, createdAt: { $gte: start, $lt: end } }).exec(),
        this.dealModel.countDocuments({ organizationId, ownerId: userId, updatedAt: { $gte: start, $lt: end } }).exec(),
        this.quoteModel.countDocuments({ organizationId, ownerUserId: userId, createdAt: { $gte: start, $lt: end } }).exec(),
        this.quoteModel.countDocuments({ organizationId, ownerUserId: userId, updatedAt: { $gte: start, $lt: end } }).exec(),
        this.contactModel.countDocuments({ organizationId, createdAt: { $gte: start, $lt: end } }).exec(),
        this.accountModel.countDocuments({ organizationId, createdAt: { $gte: start, $lt: end } }).exec(),
        // Scoped to the agents the caller may see, like the tasks above.
        this.reportModel
          .findOne({ organizationId, agentId: { $in: allowedAgentIds }, reportType: 'eod', date })
          .sort({ updatedAt: -1 })
          .lean()
          .exec(),
      ]);

    return {
      date,
      tasksCompleted: tasks.filter((t) => t.status === 'done'),
      tasksPending: tasks.filter((t) => t.status !== 'done'),
      email: { received: emailReceived, sent: emailSent, responded: emailResponded, pending: emailPending },
      crm: { dealsCreated, dealsUpdated, quotesCreated, quotesUpdated },
      newContactsAcrossOrg: newContacts,
      newAccountsAcrossOrg: newAccounts,
      narrativeSummary: eodReport?.summary || null,
      reportExists: !!eodReport,
      reportGeneratedAt: eodReport?.updatedAt ?? null,
    };
  }

  /** Ownership is enforced inside the same write (agentId: {$in: allowedAgentIds}
   * alongside the task id filter) — not a separate fetch-then-check, so there's
   * no window where a caller could act on a task outside their scope. Returns
   * the same 404 whether the task doesn't exist or belongs to another agent,
   * so an agent_user can't distinguish "missing" from "not yours" by probing ids. */
  async updateStatus(taskId: string, status: 'todo' | 'in_progress' | 'done', caller: JwtPayload) {
    if (!Types.ObjectId.isValid(taskId)) {
      throw new NotFoundException('Task not found');
    }
    const allowedAgentIds = await resolveAllowedAgentIds(this.chatService, caller);
    const taskObjectId = new Types.ObjectId(taskId);
    const filter = {
      'tasks._id': taskObjectId,
      organizationId: caller.organizationId,
      agentId: { $in: allowedAgentIds },
    };

    // Fetched before the update so gamification can tell a genuine
    // todo/in_progress -> done transition from a redundant "mark done again"
    // — awarding points/streak/achievements twice for one real completion
    // would make the whole scoring system untrustworthy.
    const report = await this.reportModel.findOne(filter).exec();
    if (!report) {
      throw new NotFoundException('Task not found');
    }
    const task = report.tasks.find((t) => t._id.equals(taskObjectId));
    // The same visibility rule as the board: an employee can only move their
    // own or a still-unassigned task, never another employee's. Same 404 as
    // a missing task, so ids can't be probed.
    if (task && !canManageAllTasks(caller.roles) && !isTaskVisibleToUser(task, caller.sub)) {
      throw new NotFoundException('Task not found');
    }
    const wasAlreadyDone = task?.status === 'done';
    const wasOverdue = task?.isOverdue ?? false;

    await this.reportModel.updateOne(filter, { $set: { 'tasks.$.status': status } }).exec();

    let newAchievements: Achievement[] = [];
    if (status === 'done' && !wasAlreadyDone) {
      const result = await this.gamificationService.recordTaskCompletion(caller.sub, caller.organizationId, wasOverdue);
      newAchievements = result.newAchievements;

      await this.timelineService
        .record({
          organizationId: caller.organizationId,
          userId: caller.sub,
          type: 'task_completed',
          title: task?.title ?? 'Task completed',
          sourceType: 'task',
          sourceId: taskId,
        })
        .catch(() => undefined);
    }

    return { id: taskId, status, newAchievements };
  }
}
