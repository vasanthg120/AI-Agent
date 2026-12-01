// Organization-scoped governance. Every call uses the organization of the
// signed-in person; none takes an organization id from the request.
//
// Configuration and the audit trail are owner and admin only and can't be
// given to anyone through a permission list: whoever holds them could widen
// their own access. Approvals are open to any signed-in person, and the service
// decides what each one may see and decide.

import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { ApprovalsService, isAdmin, isApprover } from './approvals.service';
import { AuditFilters, AuditTrailService } from './audit-trail.service';
import { BudgetsAdminService } from './budgets-admin.service';
import {
  ApprovalDecisionDto,
  ApprovalListQueryDto,
  AuditQueryDto,
  BudgetDto,
  PermissionRuleDto,
  UpdatePolicyDto,
} from './dto/agent-governance.dto';
import { GovernancePolicyService } from './governance-policy.service';
import { governanceEnabled } from './governance.constants';
import { GovernanceEnabledGuard, PersonSessionGuard } from './governance.guards';

@UseGuards(JwtAuthGuard, PersonSessionGuard)
@PermissionExempt('not_grantable')
@Controller('agent-governance')
export class AgentGovernanceStatusController {
  constructor(private policies: GovernancePolicyService) {}

  /** What the screens should offer. Never an error when governance is off. */
  @Get('status')
  async status(@CurrentUser() user: JwtPayload) {
    if (!governanceEnabled()) return { enabled: false, active: false, canManage: false, canDecide: false };
    const policy = await this.policies.getPolicy(user.organizationId);
    return { enabled: true, active: policy.enabled === true, canManage: isAdmin(user), canDecide: isApprover(user) };
  }
}

@UseGuards(GovernanceEnabledGuard, JwtAuthGuard, PersonSessionGuard)
@PermissionExempt('not_grantable')
@Controller('agent-governance/approvals')
export class AgentApprovalsController {
  constructor(private approvals: ApprovalsService) {}

  @Get()
  list(@CurrentUser() user: JwtPayload, @Query() query: ApprovalListQueryDto) {
    return this.approvals.list(user, query.view, query.status);
  }

  @Get(':id')
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.approvals.get(user, id);
  }

  @Post(':id/decision')
  @HttpCode(200)
  decide(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: ApprovalDecisionDto) {
    return this.approvals.decide(user, id, dto);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.approvals.cancel(user, id);
  }
}

function filtersOf(query: AuditQueryDto): AuditFilters {
  const { eventType, actorUserId, correlationId, agentId, tool, outcome, search } = query;
  return {
    eventType, actorUserId, correlationId, agentId, tool, outcome, search,
    from: query.from ? new Date(query.from) : undefined,
    // A bare date means up to the end of that day.
    to: query.to ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(query.to) ? `${query.to}T23:59:59.999Z` : query.to) : undefined,
  };
}

@UseGuards(GovernanceEnabledGuard, JwtAuthGuard, PersonSessionGuard, RolesGuard)
@Roles('owner', 'admin')
@PermissionExempt('not_grantable')
@Controller('agent-governance')
export class AgentGovernanceController {
  constructor(
    private policies: GovernancePolicyService,
    private budgets: BudgetsAdminService,
    private audit: AuditTrailService,
  ) {}

  @Get('catalog')
  catalog(@CurrentUser() user: JwtPayload) {
    return this.policies.catalog(user.organizationId);
  }

  @Get('policy')
  policy(@CurrentUser() user: JwtPayload) {
    return this.policies.getPolicy(user.organizationId);
  }

  @Put('policy')
  updatePolicy(@CurrentUser() user: JwtPayload, @Body() dto: UpdatePolicyDto) {
    return this.policies.updatePolicy(user.organizationId, user.sub, dto);
  }

  @Get('permissions')
  rules(@CurrentUser() user: JwtPayload) {
    return this.policies.listRules(user.organizationId);
  }

  @Get('permissions/history')
  history(@CurrentUser() user: JwtPayload, @Query() query: AuditQueryDto) {
    return this.audit.search(user.organizationId, { eventType: 'permission_changed' }, query.page, query.limit);
  }

  @Put('permissions/:subjectType/:subjectId')
  putRule(
    @CurrentUser() user: JwtPayload,
    @Param('subjectType') subjectType: string,
    @Param('subjectId') subjectId: string,
    @Body() dto: PermissionRuleDto,
  ) {
    return this.policies.putRule(user.organizationId, user.sub, subjectType, subjectId, dto);
  }

  @Delete('permissions/:subjectType/:subjectId')
  removeRule(@CurrentUser() user: JwtPayload, @Param('subjectType') subjectType: string, @Param('subjectId') subjectId: string) {
    return this.policies.removeRule(user.organizationId, user.sub, subjectType, subjectId);
  }

  @Get('budgets')
  listBudgets(@CurrentUser() user: JwtPayload) {
    return this.budgets.list(user.organizationId);
  }

  @Get('budgets/usage')
  usage(@CurrentUser() user: JwtPayload) {
    return this.budgets.usage(user.organizationId);
  }

  @Post('budgets')
  createBudget(@CurrentUser() user: JwtPayload, @Body() dto: BudgetDto) {
    return this.budgets.create(user.organizationId, user.sub, dto);
  }

  @Put('budgets/:id')
  updateBudget(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: BudgetDto) {
    return this.budgets.update(user.organizationId, user.sub, id, dto);
  }

  @Delete('budgets/:id')
  removeBudget(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.budgets.remove(user.organizationId, user.sub, id);
  }

  @Get('audit')
  searchAudit(@CurrentUser() user: JwtPayload, @Query() query: AuditQueryDto) {
    return this.audit.search(user.organizationId, filtersOf(query), query.page, query.limit);
  }

  @Get('audit/verify')
  verify(@CurrentUser() user: JwtPayload) {
    return this.audit.verify(user.organizationId);
  }

  @Get('audit/export')
  async export(@CurrentUser() user: JwtPayload, @Query() query: AuditQueryDto, @Res() res: Response) {
    const format = query.format ?? 'csv';
    const { content, truncated } = await this.audit.export(user.organizationId, filtersOf(query), format, user.sub);
    res.setHeader('Content-Type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="agent-audit.${format}"`);
    res.setHeader('X-Export-Truncated', String(truncated));
    res.send(content);
  }
}
