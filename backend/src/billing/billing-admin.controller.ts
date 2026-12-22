import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { BillingAdminService } from './billing-admin.service';
import { OrganizationNamesService } from './organization-names.service';
import { SetOrganizationStatusDto } from './dto/set-organization-status.dto';
import { PermissionExempt } from '../common/permissions/permission.decorator';

// Haive-internal only — gated by a fully separate admin credential (see
// AdminJwtAuthGuard/AdminAccount), never reachable by a customer login no
// matter what roles it carries. This is the one place provider cost/
// revenue/margin data is ever returned by an API — never reachable from a
// customer-scoped route.
@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller('billing/admin')
export class BillingAdminController {
  constructor(
    private adminService: BillingAdminService,
    private organizationNames: OrganizationNamesService,
  ) {}

  @Get('overview')
  overview(@Query('days') days?: string) {
    return this.adminService.getOverview(days ? Number.parseInt(days, 10) : undefined);
  }

  @Get('dashboard')
  dashboard(@Query('days') days?: string) {
    return this.adminService.getDashboard(days ? Number.parseInt(days, 10) : undefined);
  }

  @Get('analytics')
  analytics(@Query('days') days?: string) {
    return this.adminService.getAnalyticsTimeSeries(days ? Number.parseInt(days, 10) : undefined);
  }

  @Get('organizations')
  organizations(
    @Query('days') days?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: 'name' | 'createdAt' | 'revenueUsd' | 'userCount',
  ) {
    return this.adminService.getOrganizationBreakdown(days ? Number.parseInt(days, 10) : undefined, {
      page: page ? Number.parseInt(page, 10) : undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      search,
      sortBy,
    });
  }

  @Get('organizations/:id')
  organizationDetail(@Param('id') id: string) {
    return this.adminService.getOrganizationDetail(id);
  }

  @Get('organizations/:id/users')
  organizationUsers(@Param('id') id: string) {
    return this.adminService.listOrganizationUsers(id);
  }

  // Actually flips Organization.status — see BillingAdminService.
  // setOrganizationStatus's own comment for why this was previously
  // read-only scaffolding with no write path anywhere in the app.
  @Post('organizations/:id/status')
  setOrganizationStatus(@Param('id') id: string, @Body() dto: SetOrganizationStatusDto) {
    return this.adminService.setOrganizationStatus(id, dto.status);
  }

  @Get('subscription-metrics')
  subscriptionMetrics(@Query('days') days?: string) {
    return this.adminService.getSubscriptionMetrics(days ? Number.parseInt(days, 10) : undefined);
  }

  @Get('wallets')
  wallets(@Query('search') search?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.adminService.listWallets({
      search,
      page: page ? Number.parseInt(page, 10) : undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
  }

  @Get('transactions')
  async transactions(
    @Query('organizationId') organizationId?: string,
    @Query('type') type?: string,
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('minAmount') minAmount?: string,
    @Query('maxAmount') maxAmount?: string,
    @Query('search') search?: string,
  ) {
    const transactions = await this.adminService.listTransactions({
      organizationId,
      organizationIds: search?.trim() ? await this.organizationNames.idsMatching(search) : undefined,
      type,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      skip: skip ? Number.parseInt(skip, 10) : undefined,
      dateFrom,
      dateTo,
      minAmount: minAmount ? Number.parseFloat(minAmount) : undefined,
      maxAmount: maxAmount ? Number.parseFloat(maxAmount) : undefined,
    });
    return this.organizationNames.attach(transactions.map((t) => t.toObject()));
  }

  @Get('payments')
  async payments(
    @Query('organizationId') organizationId?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('provider') provider?: string,
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
  ) {
    const payments = await this.adminService.listPayments({
      organizationId,
      organizationIds: search?.trim() ? await this.organizationNames.idsMatching(search) : undefined,
      status,
      provider,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      skip: skip ? Number.parseInt(skip, 10) : undefined,
      dateFrom,
      dateTo,
    });
    return this.organizationNames.attach(payments.map((p) => p.toObject()));
  }
}
