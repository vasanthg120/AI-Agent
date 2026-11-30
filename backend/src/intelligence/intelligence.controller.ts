import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Permission } from '../common/permissions/permission.decorator';
import { ACTION_POLICY } from './action-policy';
import { ActionsService } from './actions.service';
import { AGENTS } from './agents';
import { AgentRunsService } from './agent-runs.service';
import { ApproveActionDto, InsightFeedbackDto, ListActionsQueryDto, ListInsightsQueryDto, RejectActionDto } from './dto/intelligence.dto';
import { IntelligenceAccessService } from './intelligence-access.service';
import { InsightsService } from './insights.service';
import { IntelligenceOrchestratorService } from './orchestrator.service';

// Haive's background intelligence, for the Command Center, the Action Center
// and Agent Workforce. Every route filters by who the caller is
// (IntelligenceAccessService): nobody reads findings about a business or a
// person they couldn't see elsewhere in HaiVE.
@UseGuards(JwtAuthGuard)
@Permission('ai_agent')
@Controller('intelligence')
export class IntelligenceController {
  constructor(
    private insights: InsightsService,
    private actions: ActionsService,
    private runs: AgentRunsService,
    private orchestrator: IntelligenceOrchestratorService,
    private access: IntelligenceAccessService,
  ) {}

  /** Everything the Command Center shows, in one request. */
  @Get('overview')
  async overview(@CurrentUser() user: JwtPayload) {
    const viewer = await this.access.viewer(user);
    const [counts, insights, recent, runs, actions, waiting] = await Promise.all([
      this.insights.counts(user),
      this.insights.list(user, { status: 'open', limit: 60 }),
      this.insights.recent(user, 7, 15),
      this.runs.recent(viewer.organizationIds, 25),
      this.actions.list(user, { status: 'proposed', limit: 20 }),
      this.actions.waitingCount(user),
    ]);
    return {
      wholeBusiness: viewer.wholeBusiness,
      businesses: viewer.organizationIds.map((id) => ({ id, name: viewer.businessNames.get(id) ?? 'Business' })),
      counts: { ...counts, actionsWaiting: waiting },
      insights,
      recent,
      runs,
      actions,
      enabled: this.orchestrator.enabled,
      generatedAt: new Date(),
    };
  }

  @Get('insights')
  listInsights(@CurrentUser() user: JwtPayload, @Query() query: ListInsightsQueryDto) {
    return this.insights.list(user, query);
  }

  @Get('insights/:id')
  getInsight(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.insights.get(user, id);
  }

  @Post('insights/:id/dismiss')
  dismiss(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.insights.dismiss(user, id);
  }

  @Post('insights/:id/restore')
  restore(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.insights.restore(user, id);
  }

  @Post('insights/:id/feedback')
  feedback(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: InsightFeedbackDto) {
    return this.insights.feedback(user, id, dto.useful, dto.note);
  }

  /** "Prepare": turns one of the finding's suggested actions into an action waiting for approval. */
  @Post('insights/:id/actions/:index')
  async prepare(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('index', ParseIntPipe) index: number) {
    const insight = await this.insights.get(user, id);
    return this.actions.proposeFromInsight(insight, index, user);
  }

  @Get('actions')
  listActions(@CurrentUser() user: JwtPayload, @Query() query: ListActionsQueryDto) {
    return this.actions.list(user, query);
  }

  @Post('actions/:id/approve')
  approve(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ApproveActionDto) {
    return this.actions.approve(user, id, dto);
  }

  @Post('actions/:id/reject')
  reject(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: RejectActionDto) {
    return this.actions.reject(user, id, dto.note);
  }

  /** Agent Workforce: who the agents are, what each did lately, and the event inbox's health. */
  @Get('agents')
  async agents(@CurrentUser() user: JwtPayload) {
    const viewer = await this.access.viewer(user);
    const [stats, runs, events, counts] = await Promise.all([
      this.runs.stats(viewer.organizationIds, 7),
      this.runs.recent(viewer.organizationIds, 40),
      this.orchestrator.eventHealth(viewer.organizationIds),
      this.insights.counts(user),
    ]);
    const byAgent = new Map(stats.map((s) => [s.agent, s]));
    return {
      agents: AGENTS.map((a) => ({ ...a, stats: byAgent.get(a.id) ?? null, open: counts.byAgent[a.id] ?? 0 })),
      runs,
      events,
      enabled: this.orchestrator.enabled,
    };
  }

  @Get('policy')
  policy() {
    return ACTION_POLICY;
  }

  /** "Look now" — owners and admins. Answers at once; the results arrive over the socket. */
  @Post('scan')
  @HttpCode(HttpStatus.ACCEPTED)
  scan(@CurrentUser() user: JwtPayload) {
    return this.orchestrator.requestScan(user);
  }
}
