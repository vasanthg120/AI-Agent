import { Body, Controller, ForbiddenException, Get, Logger, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { DateQueryDto, HistoryQueryDto, TaskReasonDto } from './dto/work.dto';
import { EodDeliveryService } from './eod-delivery.service';
import { EodReportService } from './eod-report.service';
import { IntegrationStatusService } from './integration-status.service';
import { EodReport, EodReportDocument } from './schemas/eod-report.schema';
import { WorkTaskEvent, WorkTaskEventDocument } from './schemas/work-task-event.schema';
import { WorkTask, WorkTaskDocument } from './schemas/work-task.schema';
import { TaskQueryService, toTaskView } from './task-query.service';
import { TaskReasonService } from './task-reason.service';
import { TaskSyncService } from './task-sync.service';
import { TeamDashboardService } from './team-dashboard.service';
import { WorkAccessService } from './work-access.service';
import { WorkSchedulerService } from './work-scheduler.service';

// What every signed-in person uses: their own automatic To-Do, activity, EOD
// reports and — for managers and admins — the people they oversee. Read-only
// by design: tasks, statuses, completion and reports are produced by the
// system from the connected platforms. The one write an employee has is a
// reason for unfinished or blocked work, which never changes a task. Data is
// always scoped to the caller's organization, and to people the caller may see
// (WorkAccessService).
@UseGuards(JwtAuthGuard)
@PermissionExempt('personal')
@Controller('work-automation')
export class WorkController {
  private readonly logger = new Logger(WorkController.name);

  constructor(
    private sync: TaskSyncService,
    private query: TaskQueryService,
    private reasons: TaskReasonService,
    private access: WorkAccessService,
    private team: TeamDashboardService,
    private delivery: EodDeliveryService,
    private scheduler: WorkSchedulerService,
    private integrations: IntegrationStatusService,
    private eod: EodReportService,
    @InjectModel(WorkTask.name) private tasks: Model<WorkTaskDocument>,
    @InjectModel(WorkTaskEvent.name) private events: Model<WorkTaskEventDocument>,
    @InjectModel(EodReport.name) private reports: Model<EodReportDocument>,
  ) {}

  /**
   * Called automatically when the person opens Haive (not a button). At that
   * moment the system analyses their day: the first sign-in of the business day
   * generates their To-Do from every connected source (whatever the configured
   * start time), later ones refresh it; missed EOD reports of earlier days, and
   * today's once the EOD time has passed, are generated now. The organization's
   * scheduled start-of-day generation is also caught up if it was missed. All of
   * it is idempotent and throttled server-side.
   */
  @Post('sync/me')
  async syncMe(@CurrentUser() user: JwtPayload) {
    // Not awaited: an organization-wide generation can take a while; the person's own work below is enough for them.
    void this.scheduler.ensureDailyGeneration(user.organizationId).catch((err: Error) => this.logger.warn(`Daily generation catch-up failed for org ${user.organizationId}: ${err.message}`));
    return this.scheduler.onLogin(user.organizationId, user.sub);
  }

  @Get('me/today')
  async myDay(@CurrentUser() user: JwtPayload, @Query() q: DateQueryDto) {
    const [day, schedule] = await Promise.all([this.query.dayView(user.organizationId, user.sub, { date: q.date }), this.scheduler.dayStatus(user.organizationId, { date: q.date, userId: user.sub })]);
    return { ...day, schedule };
  }

  @Get('me/activity')
  myActivity(@CurrentUser() user: JwtPayload, @Query() q: DateQueryDto) {
    return this.query.activity(user.organizationId, user.sub, { date: q.date });
  }

  /** Every integration that feeds the caller's To-Do: switched on, connected, last sync result. */
  @Get('me/integrations')
  myIntegrations(@CurrentUser() user: JwtPayload) {
    return this.integrations.forUser(user.organizationId, user.sub);
  }

  /**
   * The caller's EOD for one business day (default today). Before today's report
   * is generated, `preview` is today's EOD analysed live from the verified data
   * at this moment — shown, never stored or sent; the report itself is still
   * generated automatically at the EOD time.
   */
  @Get('me/eod')
  async myEod(@CurrentUser() user: JwtPayload, @Query() q: DateQueryDto) {
    const schedule = await this.scheduler.dayStatus(user.organizationId, { date: q.date, userId: user.sub });
    const report = await this.reports.findOne({ organizationId: user.organizationId, userId: user.sub, date: schedule.date }).exec();
    const today = !q.date || q.date === (await this.scheduler.dayStatus(user.organizationId, { userId: user.sub })).date;
    const preview = today && schedule.enabled && report?.status !== 'generated' ? await this.eod.preview(user.organizationId, user.sub) : null;
    return { schedule, report: report ? await this.detail(report) : null, preview };
  }

  @Get('users/:userId/today')
  async userDay(@CurrentUser() user: JwtPayload, @Param('userId') userId: string, @Query() q: DateQueryDto) {
    await this.assertMayView(user, userId);
    return this.query.dayView(user.organizationId, userId, { date: q.date });
  }

  @Get('users/:userId/activity')
  async userActivity(@CurrentUser() user: JwtPayload, @Param('userId') userId: string, @Query() q: DateQueryDto) {
    await this.assertMayView(user, userId);
    return this.query.activity(user.organizationId, userId, { date: q.date });
  }

  @Get('users/:userId/integrations')
  async userIntegrations(@CurrentUser() user: JwtPayload, @Param('userId') userId: string) {
    await this.assertMayView(user, userId);
    return this.integrations.forUser(user.organizationId, userId);
  }

  /**
   * The employee's reason for unfinished or blocked work ("Customer did not answer the call").
   * Assignee only. Stored separately: the task's status, evidence and source record are untouched.
   */
  @Post('tasks/:id/reason')
  submitReason(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: TaskReasonDto) {
    return this.reasons.submit(user, id, dto.reason);
  }

  /** The activity history of one task (what changed, when, with evidence) and the reasons given for it. */
  @Get('tasks/:id/history')
  async history(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Task not found.');
    const task = await this.tasks.findOne({ _id: id, organizationId: user.organizationId }).exec();
    if (!task) throw new NotFoundException('Task not found.');
    await this.assertMayView(user, task.assignedTo);
    const events = await this.events.find({ organizationId: user.organizationId, taskId: id }).sort({ at: 1 }).limit(200).exec();
    return {
      task: toTaskView(task, new Date()),
      events: events.map((e) => ({ at: e.at, type: e.type, actor: e.actor, from: e.from, to: e.to, note: e.note })),
      reasons: await this.reasons.forTask(user.organizationId, id),
    };
  }

  @Get('eod/mine')
  async myReports(@CurrentUser() user: JwtPayload, @Query() q: HistoryQueryDto) {
    const rows = await this.reports.find({ organizationId: user.organizationId, userId: user.sub }).sort({ date: -1 }).limit(q.limit ?? 30).exec();
    return rows.map(listItem);
  }

  /** Reports of the people the caller oversees (manager's "Daily EOD reports"). */
  @Get('eod/team')
  async teamReports(@CurrentUser() user: JwtPayload, @Query() q: DateQueryDto) {
    const ids = (await this.access.visibleUserIds(user)).filter((id) => id !== user.sub);
    if (ids.length === 0) return [];
    const filter: Record<string, unknown> = { organizationId: user.organizationId, userId: { $in: ids } };
    if (q.date) filter.date = q.date;
    const rows = await this.reports.find(filter).sort({ date: -1 }).limit(200).exec();
    return rows.map(listItem);
  }

  @Get('eod/:id')
  async report(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.detail(await this.loadReport(user, id));
  }

  @Get('eod/:id/deliveries')
  async deliveries(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    const report = await this.loadReport(user, id);
    const rows = await this.delivery.list(user.organizationId, report._id.toString());
    return rows.map((d) => ({ role: d.role, recipientEmail: d.recipientEmail, status: d.status, channel: d.channel, attempts: d.attempts, sentAt: d.sentAt, lastError: d.lastError, skippedReason: d.skippedReason, nextAttemptAt: d.nextAttemptAt }));
  }

  /** Manager / admin dashboard: team task state, integration problems, reasons and EOD report status. */
  @Get('team')
  teamDashboard(@CurrentUser() user: JwtPayload, @Query() q: DateQueryDto) {
    return this.team.dashboard(user, { date: q.date });
  }

  private async assertMayView(user: JwtPayload, targetUserId: string) {
    if (!(await this.access.canView(user, targetUserId))) throw new ForbiddenException('You can only see your own work and your team’s.');
  }

  private async loadReport(user: JwtPayload, id: string): Promise<EodReportDocument> {
    if (!isValidObjectId(id)) throw new NotFoundException('Report not found.');
    const report = await this.reports.findOne({ _id: id, organizationId: user.organizationId }).exec();
    if (!report) throw new NotFoundException('Report not found.');
    await this.assertMayView(user, report.userId);
    return report;
  }

  /** A report as generated (immutable), plus the employee's reasons for its unfinished work, which live apart from it. */
  private async detail(report: EodReportDocument) {
    const s = report.sections;
    const unfinished = s ? [...s.pending, ...s.overdue, ...s.blocked, ...(s.unableToVerify ?? []), ...s.awaitingVerification].map((t) => t.taskId) : [];
    return {
      ...listItem(report),
      sections: s,
      summary: report.summary,
      dataGaps: report.dataGaps,
      reasons: await this.reasons.forTasks(report.organizationId, report.userId, [...new Set(unfinished)]),
    };
  }
}

function listItem(r: EodReportDocument) {
  return {
    id: r._id.toString(),
    userId: r.userId,
    employeeName: r.employeeName,
    date: r.date,
    timezone: r.timezone,
    status: r.status,
    generatedAt: r.generatedAt,
    wasMissed: r.wasMissed,
    summarySource: r.summarySource,
    trigger: r.trigger,
    counts: r.sections?.counts,
  };
}
