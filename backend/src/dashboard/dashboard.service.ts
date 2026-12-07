import { randomUUID } from 'crypto';
import { HttpService } from '@nestjs/axios';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { ReservationService } from '../billing/reservation.service';
import { ChatService } from '../chat/chat.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Deal, DealDocument } from '../crm/schemas/deal.schema';
import { Quote, QuoteDocument } from '../crm/schemas/quote.schema';
import { EmailIntelligenceItem, EmailIntelligenceItemDocument } from '../email-intelligence/schemas/email-intelligence-item.schema';
import { resolveAllowedAgentIds } from './agent-scope.util';
import { carriedStatus, compareReports } from './task-day.util';
import { DailyReport, DailyReportDocument } from './schemas/daily-report.schema';

interface GenerateReportTask {
  title: string;
  priority: 'urgent' | 'high' | 'medium' | 'low';
  category?: string;
  isOverdue: boolean;
  relatedDealId?: string;
  relatedQuoteId?: string;
  relatedEmailId?: string;
}

interface GenerateReportResult {
  reply: string;
  tasks: GenerateReportTask[];
  summary: string;
}

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

@Injectable()
export class DashboardService {
  private readonly agentUrl: string;

  constructor(
    @InjectModel(DailyReport.name) private reportModel: Model<DailyReportDocument>,
    @InjectModel(Deal.name) private dealModel: Model<DealDocument>,
    @InjectModel(Quote.name) private quoteModel: Model<QuoteDocument>,
    @InjectModel(EmailIntelligenceItem.name) private emailModel: Model<EmailIntelligenceItemDocument>,
    private http: HttpService,
    private config: ConfigService,
    private jwt: JwtService,
    private chatService: ChatService,
    private reservations: ReservationService,
  ) {
    this.agentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  /** Generates one representative report via python-agent's CrewAI-backed
   * research -> prioritize -> write crew (app/agent/crew_reports.py) and
   * upserts it as a DailyReport against the (agentId, reportType, date)
   * unique index — called once per scheduled run by
   * StoreSettingsService.runForAllUsers, not once per user. A single round
   * trip to /reports/generate replaces what used to be two calls (a plain
   * chat turn via generateSystemConversation, then a separate
   * /reports/structure call on its reply) — the crew produces its own reply
   * and structures it server-side in one request.
   *
   * Also creates the audit-trail user's own Chat History conversation from
   * THIS crew reply directly (chatService.createSystemConversationRecord,
   * zero extra LLM cost) rather than requiring the caller to have already
   * run a separate, real generateSystemConversation() call beforehand —
   * that used to mean a second, independent live-agent call whose reply
   * was silently discarded in favor of this one. Returns the reply text too
   * so the caller (store-settings.service.ts's runForStore) can copy the
   * SAME content into every other roster user's own Chat History, at zero
   * additional LLM cost, instead of calling the agent again per user. */
  async recordDailyReport(input: {
    organizationId: string;
    storeId: string;
    agentId: string;
    reportType: 'morning' | 'eod';
    date: string;
    promptText: string;
    title: string;
    userId: string;
    wasMissed?: boolean;
    // Optional — the full store roster, forwarded to python-agent only so it
    // can pull each connected user's Outlook calendar as extra report
    // context (see crew_reports.py's _fetch_meetings_context). Omitted is
    // identical to pre-existing behavior (no calendar section).
    userIds?: string[];
  }): Promise<{ report: DailyReportDocument; replyText: string }> {
    // Billed like business-knowledge-chat.service.ts's ask() — reserve() is
    // a hard stop before the crew's LLM calls run. This is invoked once per
    // store by StoreSettingsService.runForStore's cron loop, which already
    // wraps this exact call in a .catch() that logs and continues to the
    // next store — an insufficient-balance org's report is skipped for that
    // run, never blocking the sweep for anyone else.
    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(input.organizationId, input.userId), input.userId, requestId, 'scheduled-report');

    // Previously omitted organizationId (unlike every other python-agent
    // bridge token in this codebase) — needed both for python-agent's
    // get_current_user() to resolve org scope and for traced_llm_call's
    // agent_executions attribution to work at all.
    const userJwt = this.jwt.sign({ sub: input.userId, organizationId: input.organizationId }, { expiresIn: '5m' });
    let data: GenerateReportResult;
    try {
      const response = await firstValueFrom(
        this.http.post<GenerateReportResult>(
          `${this.agentUrl}/reports/generate`,
          { report_type: input.reportType, request_id: requestId, user_ids: input.userIds ?? [] },
          { headers: { Authorization: `Bearer ${userJwt}` } },
        ),
      );
      data = response.data;
      await this.reservations.settle(requestId);
    } catch (err) {
      await this.reservations.release(requestId);
      throw err;
    }

    const attributed = await Promise.all(data.tasks.map((task) => this.attributeTask(task, input.organizationId)));

    const reportKey = {
      organizationId: input.organizationId,
      storeId: input.storeId,
      agentId: input.agentId,
      reportType: input.reportType,
      date: input.date,
    };
    // Regenerating a day's report (an admin's "Generate Now", a catch-up run)
    // replaces its whole task list. A task that comes back with the same title
    // keeps the status people already gave it, so completed work is never
    // reset to "To Do" by a re-run.
    const previous = await this.reportModel.findOne(reportKey).select('tasks.title tasks.status').lean().exec();
    const statusOf = carriedStatus(previous?.tasks);
    const tasks = attributed.map((task) => {
      const status = statusOf(task.title);
      return status ? { ...task, status } : task;
    });

    // Zero-LLM-cost — reuses the crew's own reply text rather than making a
    // second, independent (and previously wasted) live-agent call just to
    // populate this one audit-trail conversation.
    const { conversationId } = await this.chatService.createSystemConversationRecord(
      input.userId,
      input.organizationId,
      input.agentId,
      input.title,
      input.promptText,
      data.reply,
    );

    const report = await this.reportModel
      .findOneAndUpdate(
        reportKey,
        {
          tasks,
          summary: data.summary,
          sourceConversationId: conversationId,
          sourceUserId: input.userId,
          wasMissed: input.wasMissed ?? false,
        },
        { upsert: true, new: true },
      )
      .exec();

    return { report, replyText: data.reply };
  }

  /** Best-effort, deterministic per-task attribution (never AI-trusted): if
   * the report-extraction step tied a task to a specific deal/quote/email it
   * was given in its research context, resolve that id to its real owner
   * here via a plain findOne — same organizationId-scoped lookup
   * DealsService/QuotesService already do, just called directly (see
   * dashboard.module.ts for why Deal/Quote/EmailIntelligenceItem models are
   * registered here rather than importing CrmModule/EmailIntelligenceModule).
   * A stale/invalid id, or no id at all, just leaves the task unassigned —
   * it stays visible on the shared board exactly as before this was added,
   * never dropped and never blocks the report. Checked in this order
   * (deal, quote, email) and stops at the first match — a task is never
   * expected to reference more than one kind of record. */
  private async attributeTask(task: GenerateReportTask, organizationId: string): Promise<GenerateReportTask & { assignedUserId?: string }> {
    const { relatedDealId, relatedQuoteId, relatedEmailId, ...rest } = task;
    try {
      if (relatedDealId) {
        const deal = await this.dealModel.findOne({ _id: relatedDealId, organizationId }).exec();
        if (deal?.ownerId) return { ...rest, relatedDealId, assignedUserId: deal.ownerId };
      }
      if (relatedQuoteId) {
        const quote = await this.quoteModel.findOne({ _id: relatedQuoteId, organizationId }).exec();
        if (quote?.ownerUserId) return { ...rest, relatedQuoteId, assignedUserId: quote.ownerUserId };
      }
      if (relatedEmailId) {
        // Keyed by externalMessageId (the raw Outlook message id, what the
        // research context/AI actually sees), never EmailIntelligenceItem's
        // own Mongo _id — a different id space the AI has no way to know.
        const email = await this.emailModel.findOne({ organizationId, externalMessageId: relatedEmailId }).exec();
        if (email?.userId) return { ...rest, relatedEmailId, assignedUserId: email.userId };
      }
    } catch {
      // Invalid ObjectId string, or any lookup failure — fall through to
      // unassigned rather than failing the whole report over one bad id.
    }
    return { ...rest, relatedDealId, relatedQuoteId, relatedEmailId };
  }

  /** The "mark emailSent" step store-settings.service.ts's sendEodEmail asks
   * for — keyed on the report's own _id (already unique), so calling this
   * twice for the same report just overwrites the same status/timestamp
   * rather than creating any duplicate anything. */
  /** Every report (morning and EOD) a store has for one day, morning first —
   * what store-settings.service.ts's sendEodEmail reads so the EOD email
   * reflects the statuses people set on the day's To-Do board. */
  async findDayReports(organizationId: string, storeId: string, date: string) {
    const reports = await this.reportModel.find({ organizationId, storeId, date }).lean().exec();
    return reports.sort(compareReports);
  }

  async markReportEmailStatus(reportId: string, status: 'sent' | 'failed', error?: string): Promise<void> {
    await this.reportModel
      .findByIdAndUpdate(reportId, { $set: { emailStatus: status, emailSentAt: status === 'sent' ? new Date() : undefined, emailError: error } })
      .exec();
  }

  /** Used by the Manager business dashboard's "missed EOD reports" field —
   * a real, answerable query since EOD reports are already store-wide, not
   * per-individual (unlike the per-person task tracking that dashboard has
   * to placeholder). */
  async hasReportToday(organizationId: string, storeId: string, reportType: 'morning' | 'eod', date: string) {
    const count = await this.reportModel.countDocuments({ organizationId, storeId, reportType, date }).exec();
    return count > 0;
  }

  /** agentId, when provided, restricts the response to just that one agent —
   * ON TOP OF the existing RBAC scoping below, never instead of it, so an
   * admin can only drill into an agent they're already allowed to see (a
   * no-op filter for agent_user, whose `agents` array only ever has one
   * entry anyway). Fails closed (404, matching TasksService.updateStatus's
   * convention) rather than silently falling back to the unfiltered view or
   * an ambiguous empty response. */
  async getOverview(caller?: JwtPayload, agentId?: string) {
    const date = todayStamp();
    const [allReports, agents] = await Promise.all([
      // .lean() — plain JS objects, not Mongoose Documents/subdocuments.
      // Spreading a Mongoose subdocument (r.tasks[i]) with {...t} silently
      // drops its schema-defined fields (they live behind getters, not as
      // own enumerable properties), which broke urgentCount/overdueCount
      // below until this was added.
      // organizationId is required on the schema — no caller/org means no
      // reports, not every org's reports (fail closed).
      caller?.organizationId
        ? this.reportModel.find({ organizationId: caller.organizationId, date }).sort({ updatedAt: -1 }).lean().exec()
        : Promise.resolve([]),
      this.chatService.listAgents(caller),
    ]);

    // listAgents(caller) already scopes `agents` down to one entry for an
    // agent_user — but without ALSO filtering the reports themselves,
    // stats/criticalAlerts/recentReports below would still leak every other
    // agent's data even though the agent card list looks correctly scoped.
    let scopedAgentIds = new Set(agents.map((a) => a.id));
    if (agentId) {
      if (!scopedAgentIds.has(agentId)) {
        throw new NotFoundException('Agent not found');
      }
      scopedAgentIds = new Set([agentId]);
    }
    const reports = allReports.filter((r) => scopedAgentIds.has(r.agentId));
    const scopedAgents = agents.filter((a) => scopedAgentIds.has(a.id));

    const byAgent = new Map<string, (typeof reports)[number][]>();
    for (const r of reports) {
      byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);
    }

    const agentsOut = scopedAgents.map((a) => {
      const own = byAgent.get(a.id) ?? [];
      const latest = own.find((r) => r.reportType === 'eod') ?? own.find((r) => r.reportType === 'morning');
      return {
        id: a.id,
        name: a.name,
        avatarColor: a.avatarColor,
        status: latest ? ('reported' as const) : ('pending' as const),
        todaysTaskCount: own.reduce((n, r) => n + r.tasks.length, 0),
        lastReportType: latest?.reportType,
        lastReportAt: latest?.updatedAt,
      };
    });

    const allTasks = reports.flatMap((r) =>
      r.tasks.map((t) => ({ ...t, agentId: r.agentId, reportId: r._id.toString() })),
    );
    const urgentCount = allTasks.filter((t) => t.priority === 'urgent').length;
    const overdueCount = allTasks.filter((t) => t.isOverdue).length;
    const totalTasks = allTasks.length;

    return {
      date,
      agents: agentsOut,
      stats: {
        totalTasks,
        urgentCount,
        overdueCount,
        reportsGenerated: reports.length,
        followUpHealthPct: totalTasks === 0 ? null : Math.round((1 - overdueCount / totalTasks) * 100),
      },
      criticalAlerts: allTasks.filter((t) => t.priority === 'urgent' || t.isOverdue).slice(0, 20),
      recentReports: reports.map((r) => ({
        id: r._id.toString(),
        agentId: r.agentId,
        reportType: r.reportType,
        summary: r.summary,
        taskCount: r.tasks.length,
        sourceConversationId: r.sourceConversationId,
        createdAt: r.createdAt,
      })),
    };
  }

  /** Historical per-day breakdown for one agent — always single-agent, used
   * only by the focused drill-down view's trend chart. Every day in the
   * range gets a point (zero-filled), even with no report — a day the agent
   * didn't submit is a meaningful zero, not a gap to skip, matching
   * getOverview's existing "pending" vs "reported" status framing. */
  async getTrend(agentId: string, days: 7 | 30, caller?: JwtPayload) {
    if (!caller?.organizationId) {
      throw new NotFoundException('Agent not found');
    }
    const allowedAgentIds = await resolveAllowedAgentIds(this.chatService, caller);
    if (!allowedAgentIds.includes(agentId)) {
      throw new NotFoundException('Agent not found');
    }

    const dates: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - i);
      dates.push(d.toISOString().slice(0, 10));
    }

    const reports = await this.reportModel
      .find({
        organizationId: caller.organizationId,
        agentId,
        date: { $gte: dates[0], $lte: dates[dates.length - 1] },
      })
      .lean()
      .exec();

    const byDate = new Map<string, { totalTasks: number; urgentCount: number; overdueCount: number }>();
    for (const r of reports) {
      const cur = byDate.get(r.date) ?? { totalTasks: 0, urgentCount: 0, overdueCount: 0 };
      cur.totalTasks += r.tasks.length;
      cur.urgentCount += r.tasks.filter((t) => t.priority === 'urgent').length;
      cur.overdueCount += r.tasks.filter((t) => t.isOverdue).length;
      byDate.set(r.date, cur);
    }

    const points = dates.map((date) => {
      const v = byDate.get(date) ?? { totalTasks: 0, urgentCount: 0, overdueCount: 0 };
      return {
        date,
        ...v,
        followUpHealthPct: v.totalTasks === 0 ? null : Math.round((1 - v.overdueCount / v.totalTasks) * 100),
      };
    });
    return { agentId, days, points };
  }
}
