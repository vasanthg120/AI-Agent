import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Optional, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { TenantBrandingResolver } from '../branding/tenant-branding.resolver';
import { Response } from 'express';
import { createBrandedDocument, finalizePagedDocument } from '../common/pdf/branded-pdf';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { OrganizationsService } from '../organizations/organizations.service';
import { UsersService } from '../users/users.service';
import { AssignDealDto, AssignDealsBulkDto } from './dto/assign-deal.dto';
import { CreateDealDto } from './dto/create-deal.dto';
import { UpdateDealDto } from './dto/update-deal.dto';
import { ListDealsQueryDto } from './dto/list-deals-query.dto';
import { ListAssignmentDealsQueryDto } from './dto/list-assignment-deals-query.dto';
import { ExportDealsQueryDto } from './dto/export-deals-query.dto';
import { UpsertDealOwnerMappingDto } from './dto/upsert-deal-owner-mapping.dto';
import { DealsService } from './deals.service';
import { DealsExportService } from './deals-export.service';
import { DealOwnerMappingService } from './deal-owner-mapping.service';
import { Permission } from '../common/permissions/permission.decorator';

const EXPORT_ROW_CAP = 5000;

// Native deal browsing/assignment for this app's own UI — deliberately
// separate from crm.controller.ts, which mirrors an external CRM's exact
// request/response contract for the AI tool-calling layer and must keep
// that shape untouched. This controller is free to use normal DTOs/roles.
//
// Route order matters: 'query'/'export'/'owner-mappings' are static
// segments and must be registered before ':id', or a request to
// /crm/deals/owner-mappings would match :id with id="owner-mappings"
// instead (same rule tasks.controller.ts documents).
@UseGuards(JwtAuthGuard)
@Permission('customers')
@Controller('crm/deals')
export class DealsController {
  constructor(
    private dealsService: DealsService,
    private dealsExportService: DealsExportService,
    private dealOwnerMappingService: DealOwnerMappingService,
    private usersService: UsersService,
    private organizationsService: OrganizationsService,
    // Optional: reports keep HaiVE's look wherever branding isn't wired (unit tests).
    @Optional() private readonly branding?: TenantBrandingResolver,
  ) {}

  @Get()
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  list(@CurrentUser() user: JwtPayload, @Query('storeId') storeIdOverride?: string) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeId = (canOverride && storeIdOverride) || (!canOverride ? user.storeId : undefined);
    return this.dealsService.list(user.organizationId, storeId);
  }

  // Phase 19 — widened to include 'consultant' (previously owner/admin/
  // manager only) so the Unified Analytics Dashboard's drill-down works for
  // every role that can see it. A consultant's ownerId is always
  // server-forced to their own id here, never client-supplied — same
  // "server always overrides untrusted client scope" principle already used
  // throughout this codebase (e.g. customer-activity's personal endpoints).
  @Get('query')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager', 'consultant')
  async listFiltered(@CurrentUser() user: JwtPayload, @Query() query: ListDealsQueryDto) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.roles.includes('manager') ? user.storeId : undefined;
    if (!canOverride && user.roles.includes('consultant')) {
      query.ownerId = [user.sub];
    }
    const result = await this.dealsService.listFiltered(user.organizationId, query, storeConstraint);
    // Won and lost deals carry closedOn, the day they count on in revenue (the dashboard lists show it).
    return { ...result, items: await this.dealsService.withClosingDay(user.organizationId, result.items) };
  }

  @Get('export')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  @Permission('customers', 'export')
  async export(@CurrentUser() user: JwtPayload, @Query() query: ExportDealsQueryDto, @Res() res: Response) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.storeId;

    const [{ items, truncated }, users, stores] = await Promise.all([
      this.dealsService.listForExport(user.organizationId, query, storeConstraint, EXPORT_ROW_CAP),
      this.usersService.findAll(user.organizationId),
      this.organizationsService.listStores(user.organizationId),
    ]);
    const ownerNameById = new Map(users.map((u) => [u._id.toString(), u.name]));
    const storeNameById = new Map(stores.map((s) => [s._id.toString(), s.name]));
    const rows = this.dealsExportService.buildRows(items, ownerNameById, storeNameById);

    if (truncated) res.set('X-Export-Truncated', 'true');
    const filenameDate = query.dateFrom ?? 'all-time';

    if (query.format === 'csv') {
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="deals-${filenameDate}.csv"`,
      });
      res.send(this.dealsExportService.toCsv(rows));
      return;
    }

    if (query.format === 'xlsx') {
      const buffer = await this.dealsExportService.toExcel(rows);
      res.set({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="deals-${filenameDate}.xlsx"`,
      });
      res.send(buffer);
      return;
    }

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="deals-${filenameDate}.pdf"`,
    });
    const doc = createBrandedDocument(await this.branding?.documentBrand(user.organizationId));
    doc.pipe(res);
    this.dealsExportService.writePdf(doc, rows, query);
    finalizePagedDocument(doc);
  }

  // Configurable, provider-agnostic deal-owner field mapping (see
  // deal.schema.ts's own comment on externalOwnerRef) — an integration-level
  // concern, restricted tighter than plain per-deal assignment above
  // (owner/admin only, matching this same tier's Settings → Deal Assignment
  // tab gate).
  @Get('owner-mappings')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @Permission('settings', 'view')
  listOwnerMappings(@CurrentUser() user: JwtPayload) {
    return this.dealOwnerMappingService.listExternalOwners(user.organizationId);
  }

  @Post('owner-mappings')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @Permission('settings', 'manage')
  upsertOwnerMapping(@CurrentUser() user: JwtPayload, @Body() dto: UpsertDealOwnerMappingDto) {
    // ownerIds (new, multi-user) takes precedence when both are somehow
    // sent; ownerId alone (the original, still-accepted shape) behaves
    // identically to a one-element ownerIds array.
    if (dto.shared) {
      return this.dealOwnerMappingService.markShared(user.organizationId, dto.provider, dto.externalOwnerRef, dto.externalOwnerLabel, user.sub);
    }
    const ownerIds = dto.ownerIds?.length ? dto.ownerIds : dto.ownerId ? [dto.ownerId] : [];
    if (ownerIds.length === 0) throw new BadRequestException('Provide ownerId or ownerIds.');
    return this.dealOwnerMappingService.upsertMapping(
      user.organizationId,
      dto.provider,
      dto.externalOwnerRef,
      dto.externalOwnerLabel,
      ownerIds,
      user.sub,
    );
  }

  @Delete('owner-mappings/:mappingId')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @Permission('settings', 'manage')
  async deleteOwnerMapping(@CurrentUser() user: JwtPayload, @Param('mappingId') mappingId: string) {
    await this.dealOwnerMappingService.deleteMapping(user.organizationId, mappingId);
    return { status: 'ok' };
  }

  // Settings → Deal Assignment's own richer list (owner name, ownership
  // status, best-effort customer/account label per deal) — see
  // deal-owner-mapping.service.ts's listDealsForAssignment for why this is
  // deliberately not just GET /crm/deals/query with extra fields bolted on.
  // Static segment, must stay registered before ':id' below (see this
  // controller's own route-ordering comment).
  @Get('assignment')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @Permission('settings', 'view')
  listForAssignment(@CurrentUser() user: JwtPayload, @Query() query: ListAssignmentDealsQueryDto) {
    return this.dealOwnerMappingService.listDealsForAssignment(user.organizationId, query, query.needsMapping ?? false);
  }

  @Get(':id')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  getOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.storeId;
    return this.dealsService.findOne(id, user.organizationId, storeConstraint);
  }

  @Post()
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateDealDto) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.storeId;
    return this.dealsService.create(user.organizationId, dto, storeConstraint, user.sub);
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateDealDto) {
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.storeId;
    return this.dealsService.update(id, user.organizationId, dto, storeConstraint, user.sub);
  }

  // A deal can only be given to an active person of this organization — never
  // to an id from somewhere else, which would silently orphan the deal.
  private async assertAssignable(organizationId: string, ownerId: string | null | undefined): Promise<string | null> {
    if (!ownerId) return null;
    const owner = /^[0-9a-f]{24}$/i.test(ownerId) ? await this.usersService.findById(ownerId) : null;
    if (!owner || owner.organizationId !== organizationId) throw new BadRequestException('That person isn’t in your organization. Pick someone from the list.');
    if (owner.active === false) throw new BadRequestException(`${owner.name} is deactivated and can’t be given deals.`);
    return ownerId;
  }

  // Bulk assignment as ONE request (the page used to send one request per
  // selected deal, all at once — enough of them trips the API's per-minute
  // request limit and they all fail together).
  @Post('assign-bulk')
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  @Permission('customers', 'edit')
  async assignBulk(@CurrentUser() user: JwtPayload, @Body() dto: AssignDealsBulkDto) {
    const ownerId = await this.assertAssignable(user.organizationId, dto.ownerId);
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    return this.dealsService.assignOwnerBulk(dto.dealIds, user.organizationId, ownerId, canOverride ? undefined : user.storeId, { userId: user.sub, reason: dto.reason });
  }

  @Patch(':id/assign')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'manager')
  async assign(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: AssignDealDto) {
    const ownerId = await this.assertAssignable(user.organizationId, dto.ownerId);
    const canOverride = user.roles.includes('admin') || user.roles.includes('owner');
    const storeConstraint = canOverride ? undefined : user.storeId;
    return this.dealsService.assignOwner(id, user.organizationId, ownerId, storeConstraint, { userId: user.sub, reason: dto.reason });
  }
}
