import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CreateRefundDto } from './dto/create-refund.dto';
import { OrganizationNamesService } from './organization-names.service';
import { RefundService } from './refund.service';
import { PermissionExempt } from '../common/permissions/permission.decorator';

// Phase 6 admin surface — platform_admin only, matching every other
// billing-admin-*.controller.ts's gate. A refund moves real money back out
// through the original gateway and claws back wallet credits — the
// strictest-consequence admin action in this module, same RBAC tier as
// billing-admin.controller.ts's provider cost/revenue view.
@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller('billing/admin/refunds')
export class BillingAdminRefundsController {
  constructor(
    private refundService: RefundService,
    private organizationNames: OrganizationNamesService,
  ) {}

  @Get()
  async list(
    @Query('organizationId') organizationId?: string,
    @Query('paymentRecordId') paymentRecordId?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    const refunds = await this.refundService.listRefunds({
      organizationId,
      organizationIds: search?.trim() ? await this.organizationNames.idsMatching(search) : undefined,
      paymentRecordId,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
    return this.organizationNames.attach(refunds.map((r) => r.toObject()));
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateRefundDto) {
    return this.refundService.refundPayment(dto.paymentRecordId, user.sub, { amount: dto.amount, reason: dto.reason });
  }
}
