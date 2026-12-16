// Provider budgets name providers, which customers are never shown (see
// billing.controller.ts), so only HaiVE's own admin panel manages them.

import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';
import { CurrentAdmin } from '../common/decorators/current-admin.decorator';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { BudgetsAdminService } from './budgets-admin.service';
import { BudgetDto } from './dto/agent-governance.dto';
import { GovernanceEnabledGuard } from './governance.guards';
// testing while code commit or not
function checked(organizationId: string): string {
  if (!isValidObjectId(organizationId)) throw new BadRequestException('Invalid organization id');
  return organizationId;
}

@UseGuards(GovernanceEnabledGuard, AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller('agent-governance-admin/organizations/:organizationId/provider-budgets')
export class AgentGovernanceAdminController {
  constructor(private budgets: BudgetsAdminService) {}

  @Get('status')
  status(@Param('organizationId') organizationId: string) {
    return this.budgets.platformStatus(checked(organizationId));
  }

  @Get()
  usage(@Param('organizationId') organizationId: string) {
    return this.budgets.usage(checked(organizationId), true);
  }

  @Post()
  create(@CurrentAdmin() admin: AdminJwtPayload, @Param('organizationId') organizationId: string, @Body() dto: BudgetDto) {
    return this.budgets.create(checked(organizationId), `platform:${admin.sub}`, dto, true);
  }

  @Put(':id')
  update(
    @CurrentAdmin() admin: AdminJwtPayload,
    @Param('organizationId') organizationId: string,
    @Param('id') id: string,
    @Body() dto: BudgetDto,
  ) {
    return this.budgets.update(checked(organizationId), `platform:${admin.sub}`, id, dto, true);
  }

  @Delete(':id')
  remove(@CurrentAdmin() admin: AdminJwtPayload, @Param('organizationId') organizationId: string, @Param('id') id: string) {
    return this.budgets.remove(checked(organizationId), `platform:${admin.sub}`, id, true);
  }
}
