import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Patch,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';
import { ASSET_UPLOAD_LIMIT_BYTES } from '../branding/branding.constants';
import { CustomDomainService } from '../branding/domains/custom-domain.service';
import { EmailPreviewDto, PublishBrandingDto, RollbackBrandingDto, SaveBrandingDraftDto } from '../branding/dto/branding-config.dto';
import type { BrandingConfig } from '../branding/theme/brand-config';
import { CurrentAdmin } from '../common/decorators/current-admin.decorator';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { partnerOwnerKey } from '../partners/partner.constants';
import { CreatePartnerDto, ListPartnersQueryDto, SuspendPartnerDto, UpdatePartnerDto } from '../partners/dto/partner.dto';
import { PartnersService } from '../partners/partners.service';
import { AdminBrandingService, BrandingScope } from './admin-branding.service';
import {
  AddPartnerDomainDto,
  AnalyticsQueryDto,
  AssignCustomerDto,
  AssignDomainDto,
  CreatePartnerCustomerDto,
  CustomersQueryDto,
} from './dto/partner-admin.dto';
import { PartnerAdminService } from './partner-admin.service';
import { SuperAdminGuard } from './super-admin.guard';

// Every route here is HaiVE's own administrators only: AdminJwtAuthGuard is a
// separate credential no customer token can produce. Anything that changes data adds
// SuperAdminGuard (a Support Admin reads, never changes) — and the global
// SupportAdminReadOnlyInterceptor refuses a Support Admin's writes a second time.

function sendImage(res: Response, file: { stream: NodeJS.ReadableStream; mimeType: string; size: number }) {
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.size),
    'Cache-Control': 'private, max-age=60',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  file.stream.on('error', () => (res.headersSent ? res.destroy() : res.status(404).end()));
  file.stream.pipe(res);
}

// ---- partners ------------------------------------------------------------------------

@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller({ path: 'admin/partners', version: '1' })
export class PartnersAdminController {
  constructor(
    private readonly partners: PartnersService,
    private readonly admin: PartnerAdminService,
  ) {}

  @Post()
  @UseGuards(SuperAdminGuard)
  create(@Body() dto: CreatePartnerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.partners.create(dto, admin.sub);
  }

  @Get()
  list(@Query() query: ListPartnersQueryDto) {
    return this.partners.list(query);
  }

  // Declared before ':id' so "summary" is never read as a partner id.
  @Get('summary')
  summary(@Query() query: AnalyticsQueryDto) {
    return this.admin.summary(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.partners.get(id);
  }

  @Patch(':id')
  @UseGuards(SuperAdminGuard)
  update(@Param('id') id: string, @Body() dto: UpdatePartnerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.partners.update(id, dto, admin.sub);
  }

  @Post(':id/activate')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  activate(@Param('id') id: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.partners.activate(id, admin.sub);
  }

  @Post(':id/suspend')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  suspend(@Param('id') id: string, @Body() dto: SuspendPartnerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.partners.suspend(id, admin.sub, dto.reason);
  }

  @Post(':id/terminate')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  terminate(@Param('id') id: string, @Body() dto: SuspendPartnerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.partners.terminate(id, admin.sub, dto.reason);
  }

  // ---- customers

  @Get(':id/customers')
  customers(@Param('id') id: string, @Query() query: CustomersQueryDto) {
    return this.admin.listCustomers(id, query);
  }

  @Post(':id/customers')
  @UseGuards(SuperAdminGuard)
  createCustomer(@Param('id') id: string, @Body() dto: CreatePartnerCustomerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.admin.createCustomer(id, admin.sub, dto);
  }

  @Post(':id/customers/assign')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  assignCustomer(@Param('id') id: string, @Body() dto: AssignCustomerDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.admin.assignCustomer(id, admin.sub, dto);
  }

  @Post(':id/customers/:organizationId/unassign')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  unassignCustomer(@Param('id') id: string, @Param('organizationId') organizationId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.admin.unassignCustomer(id, admin.sub, organizationId);
  }

  // ---- analytics

  @Get(':id/usage')
  usage(@Param('id') id: string, @Query() query: AnalyticsQueryDto) {
    return this.admin.usage(id, query);
  }

  @Get(':id/revenue')
  revenue(@Param('id') id: string, @Query() query: AnalyticsQueryDto) {
    return this.admin.revenue(id, query);
  }

  @Get(':id/subscriptions')
  subscriptions(@Param('id') id: string, @Query() query: AnalyticsQueryDto) {
    return this.admin.subscriptions(id, query);
  }
}

// ---- branding: a partner's, or an organization's explicit override ------------------------

const scopeOf = (req: Request): BrandingScope => (String(req.route?.path ?? req.path).includes('/partners/') ? 'partner' : 'organization');

@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller({ path: ['admin/partners/:id/branding', 'admin/organizations/:id/branding'], version: '1' })
export class AdminBrandingController {
  constructor(private readonly branding: AdminBrandingService) {}

  private key(req: Request, id: string) {
    return this.branding.keyFor(scopeOf(req), id);
  }

  @Get()
  async state(@Req() req: Request, @Param('id') id: string) {
    return this.branding.state(await this.key(req, id));
  }

  @Put('draft')
  @UseGuards(SuperAdminGuard)
  async saveDraft(@Req() req: Request, @Param('id') id: string, @Body() dto: SaveBrandingDraftDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.saveDraft(await this.key(req, id), admin.sub, dto.config, dto.expectedRevision);
  }

  @Post('draft/discard')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async discard(@Req() req: Request, @Param('id') id: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.discard(await this.key(req, id), admin.sub);
  }

  @Post('publish')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async publish(@Req() req: Request, @Param('id') id: string, @Body() dto: PublishBrandingDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.publish(await this.key(req, id), admin.sub, dto.expectedRevision);
  }

  @Post('rollback')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async rollback(@Req() req: Request, @Param('id') id: string, @Body() dto: RollbackBrandingDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.rollback(await this.key(req, id), admin.sub, dto.version);
  }

  @Get('versions')
  async versions(@Req() req: Request, @Param('id') id: string) {
    return this.branding.versions(await this.key(req, id));
  }

  @Get('versions/:version')
  async version(@Req() req: Request, @Param('id') id: string, @Param('version', ParseIntPipe) version: number) {
    return this.branding.version(await this.key(req, id), version);
  }

  @Get('preview')
  async preview(@Req() req: Request, @Param('id') id: string) {
    return this.branding.preview(await this.key(req, id));
  }

  @Get('email-preview')
  async emailPreview(@Req() req: Request, @Param('id') id: string, @Query('template') template?: string) {
    return this.branding.emailPreviewFor(await this.key(req, id), template ?? 'invitation');
  }

  // The email preview of an unsaved draft. Nothing is saved (Support Admins, who can't edit, use the GET above).
  @Post('email-preview')
  @HttpCode(200)
  async emailPreviewDraft(@Req() req: Request, @Param('id') id: string, @Body() dto: EmailPreviewDto) {
    return this.branding.emailPreviewFor(await this.key(req, id), dto.template, dto.config as BrandingConfig);
  }

  @Get('capabilities')
  async capabilities(@Req() req: Request, @Param('id') id: string) {
    return this.branding.capabilities(await this.key(req, id));
  }

  @Get('audit')
  async audit(@Req() req: Request, @Param('id') id: string, @Query('before') before?: string, @Query('limit') limit?: string) {
    const beforeDate = before ? new Date(before) : undefined;
    return this.branding.history(await this.key(req, id), {
      before: beforeDate && !Number.isNaN(beforeDate.getTime()) ? beforeDate : undefined,
      limit: limit ? Number(limit) || 50 : 50,
    });
  }

  @Get('assets')
  async assets(@Req() req: Request, @Param('id') id: string) {
    return this.branding.listAssets(await this.key(req, id));
  }

  @Post('assets')
  @UseGuards(SuperAdminGuard)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ASSET_UPLOAD_LIMIT_BYTES, files: 1 } }))
  async upload(@Req() req: Request, @Param('id') id: string, @Query('kind') kind: string, @UploadedFile() file: Express.Multer.File, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.upload(await this.key(req, id), admin.sub, kind, file);
  }

  @Get('assets/:assetId/preview')
  async assetPreview(@Req() req: Request, @Param('id') id: string, @Param('assetId') assetId: string, @Res() res: Response) {
    sendImage(res, await this.branding.assetPreview(await this.key(req, id), assetId));
  }

  @Delete('assets/:assetId')
  @UseGuards(SuperAdminGuard)
  async deleteAsset(@Req() req: Request, @Param('id') id: string, @Param('assetId') assetId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.branding.deleteAsset(await this.key(req, id), admin.sub, assetId);
  }
}

// ---- domains: a partner's, or an organization's ----------------------------------------------

@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller({ path: ['admin/partners/:id/domains', 'admin/organizations/:id/domains'], version: '1' })
export class AdminDomainsController {
  constructor(
    private readonly branding: AdminBrandingService,
    private readonly domains: CustomDomainService,
    private readonly admin: PartnerAdminService,
    private readonly partners: PartnersService,
  ) {}

  private key(req: Request, id: string) {
    return this.branding.keyFor(scopeOf(req), id);
  }

  @Get()
  async list(@Req() req: Request, @Param('id') id: string) {
    return this.domains.list(await this.key(req, id));
  }

  @Post()
  @UseGuards(SuperAdminGuard)
  async add(@Req() req: Request, @Param('id') id: string, @Body() dto: AddPartnerDomainDto, @CurrentAdmin() admin: AdminJwtPayload) {
    const key = await this.key(req, id);
    if (scopeOf(req) === 'partner') await this.assertPartnerOpen(id);
    return this.domains.add(key, `platform:${admin.sub}`, dto.domain, { admin: true });
  }

  /** Verification is always the DNS TXT proof. A Super Admin can run the check; nobody can skip it. */
  @Post(':domainId/verify')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async verify(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.verify(await this.key(req, id), `platform:${admin.sub}`, domainId, { admin: true });
  }

  @Post(':domainId/check-ssl')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async checkSsl(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.checkSsl(await this.key(req, id), `platform:${admin.sub}`, domainId);
  }

  /** "Retry certificate provisioning": a fresh issuing window, checked at once. */
  @Post(':domainId/retry-ssl')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async retrySsl(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.retrySsl(await this.key(req, id), `platform:${admin.sub}`, domainId);
  }

  @Post(':domainId/primary')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async primary(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.setPrimary(await this.key(req, id), `platform:${admin.sub}`, domainId);
  }

  @Post(':domainId/suspend')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async suspend(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.setSuspended(await this.key(req, id), admin.sub, domainId, true);
  }

  @Post(':domainId/resume')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async resume(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.domains.setSuspended(await this.key(req, id), admin.sub, domainId, false);
  }

  /**
   * Moves the domain to the partner itself or to one of the partner's organizations.
   * The new owner has to prove control again: assigning never makes a domain live.
   */
  @Post(':domainId/assign')
  @HttpCode(200)
  @UseGuards(SuperAdminGuard)
  async assign(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @Body() dto: AssignDomainDto, @CurrentAdmin() admin: AdminJwtPayload) {
    const from = await this.key(req, id);
    // The domain must currently be this owner's: another partner's domain looks like a missing one.
    const owned = (await this.domains.list(from)).some((d) => d.id === domainId);
    if (!owned) throw new NotFoundException('Domain not found.');
    const partnerId = scopeOf(req) === 'partner' ? id : await this.partnerOfOrganization(id);
    if (!partnerId) throw new NotFoundException('This organization has no partner.');
    let target: string;
    if (dto.target === 'partner') {
      target = partnerOwnerKey(partnerId);
    } else {
      if (!dto.organizationId) throw new NotFoundException('Choose an organization.');
      const ids = await this.admin.organizationIdsOf(partnerId);
      // Only one of this partner's own organizations.
      if (!ids.includes(dto.organizationId)) throw new NotFoundException('That organization isn’t a customer of this partner.');
      target = dto.organizationId;
    }
    const result = await this.domains.reassign(admin.sub, domainId, target, { from });
    this.partners.invalidate();
    return result;
  }

  @Delete(':domainId')
  @UseGuards(SuperAdminGuard)
  async remove(@Req() req: Request, @Param('id') id: string, @Param('domainId') domainId: string, @CurrentAdmin() admin: AdminJwtPayload) {
    await this.domains.remove(await this.key(req, id), `platform:${admin.sub}`, domainId);
    return { deleted: true };
  }

  private async assertPartnerOpen(partnerId: string) {
    const partner = await this.partners.mustFind(partnerId);
    if (partner.status === 'terminated') throw new NotFoundException('Partner not found.');
  }

  private async partnerOfOrganization(organizationId: string): Promise<string | undefined> {
    const rows = await this.admin.partnerIdOfOrganization(organizationId);
    return rows ?? undefined;
  }
}
