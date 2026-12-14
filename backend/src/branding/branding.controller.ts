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
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission, PermissionExempt } from '../common/permissions/permission.decorator';
import { ASSET_UPLOAD_LIMIT_BYTES } from './branding.constants';
import { BrandingAssetsService } from './branding-assets.service';
import { BrandingAuditService } from './branding-audit.service';
import { CustomerBrandingEditGuard } from './customer-branding-edit.guard';
import { BrandingEmailPreviewService } from './email/branding-email-preview.service';
import { BrandingService } from './branding.service';
import { CustomDomainService } from './domains/custom-domain.service';
import { hostFromHeader } from './domains/domain-name';
import { EmailPreviewDto, PublishBrandingDto, RollbackBrandingDto, SaveBrandingDraftDto } from './dto/branding-config.dto';
import type { BrandingConfig } from './theme/brand-config';
import { IndustryTemplateService } from './industry/industry-template.service';
import { TenantAiConfigurationService } from './ai-config/tenant-ai-configuration.service';
import { BrandingEntitlementService } from './branding-entitlement.service';
import { TenantBrandingResolver } from './tenant-branding.resolver';
import { computeEffectiveBranding } from './theme/effective-branding';

/** Sends a stored image with headers that keep it an image, wherever it is opened. */
function sendImage(res: Response, file: { stream: NodeJS.ReadableStream; mimeType: string; size: number }, cache: string) {
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.size),
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    // Custom-domain pages and email clients load these from another origin.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  file.stream.on('error', () => {
    if (!res.headersSent) res.status(404).end();
    else res.destroy();
  });
  file.stream.pipe(res);
}

// ---- no sign-in: what a hostname looks like, published images, the TLS check ----------

@PermissionExempt('public')
@Controller({ path: 'branding', version: '1' })
export class BrandingPublicController {
  constructor(
    private readonly resolver: TenantBrandingResolver,
    private readonly assets: BrandingAssetsService,
    private readonly domains: CustomDomainService,
  ) {}

  /** The login page's branding for the hostname the browser is on. Selects looks only; grants nothing. */
  @Get('public')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async publicBranding(@Query('host') host: string | undefined, @Res({ passthrough: true }) res: Response) {
    res.set('Cache-Control', 'public, max-age=60');
    return this.resolver.forHost(hostFromHeader(host));
  }

  /** A published image. Draft or unused uploads answer 404 exactly like missing ones. */
  @Get('assets/:id')
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  async publishedAsset(@Param('id') id: string, @Res() res: Response) {
    sendImage(res, await this.assets.openPublished(id), 'public, max-age=86400');
  }

  /**
   * For an on-demand TLS front end (e.g. Caddy's `on_demand_tls { ask … }`): 200 only
   * for a verified custom domain whose organization's plan still includes custom
   * domains, so certificates are never issued for names nobody proved.
   */
  @Get('tls-ask')
  async tlsAsk(@Query('domain') domain: string | undefined) {
    const organizationId = await this.domains.organizationForHost(domain);
    if (!organizationId) throw new NotFoundException();
    return { ok: true };
  }
}

// ---- any signed-in member: their own organization's live branding --------------------

@UseGuards(JwtAuthGuard)
@PermissionExempt('personal')
@Controller({ path: 'branding', version: '1' })
export class BrandingSessionController {
  constructor(private readonly resolver: TenantBrandingResolver) {}

  @Get('effective')
  effective(@CurrentUser() user: JwtPayload) {
    return this.resolver.forOrganization(user.organizationId);
  }

  /**
   * The read-only "Your company branding" page: which brand this organization has
   * been assigned, where it comes from and which domains serve it. Read-only for
   * every member; the brand itself is managed by HaiVE.
   */
  @Get('assignment')
  assignment(@CurrentUser() user: JwtPayload) {
    return this.resolver.assignmentForOrganization(user.organizationId);
  }
}

// ---- owners, admins and people given Branding: managing it ----------------------------

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('branding')
@Controller({ path: 'branding', version: '1' })
export class BrandingAdminController {
  constructor(
    private readonly branding: BrandingService,
    private readonly assets: BrandingAssetsService,
    private readonly audit: BrandingAuditService,
    private readonly entitlements: BrandingEntitlementService,
    private readonly emailPreview: BrandingEmailPreviewService,
    private readonly industry: IndustryTemplateService,
    private readonly aiConfig: TenantAiConfigurationService,
    private readonly domains: CustomDomainService,
  ) {}

  @Get()
  @Permission('branding', 'view')
  state(@CurrentUser() user: JwtPayload) {
    return this.branding.getState(user.organizationId);
  }

  @Put('draft')
  @UseGuards(CustomerBrandingEditGuard)
  @Permission('branding', 'edit')
  saveDraft(@CurrentUser() user: JwtPayload, @Body() dto: SaveBrandingDraftDto) {
    return this.branding.saveDraft(user.organizationId, user.sub, dto.config, dto.expectedRevision);
  }

  @Post('draft/discard')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  @Permission('branding', 'edit')
  discard(@CurrentUser() user: JwtPayload) {
    return this.branding.discardDraft(user.organizationId, user.sub);
  }

  @Post('publish')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  @Permission('branding', 'manage')
  publish(@CurrentUser() user: JwtPayload, @Body() dto: PublishBrandingDto) {
    return this.branding.publish(user.organizationId, user.sub, dto.expectedRevision);
  }

  @Get('versions')
  @Permission('branding', 'view')
  versions(@CurrentUser() user: JwtPayload) {
    return this.branding.listVersions(user.organizationId);
  }

  @Get('versions/:version')
  @Permission('branding', 'view')
  version(@CurrentUser() user: JwtPayload, @Param('version', ParseIntPipe) version: number) {
    return this.branding.getVersion(user.organizationId, version);
  }

  @Post('rollback')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  @Permission('branding', 'manage')
  rollback(@CurrentUser() user: JwtPayload, @Body() dto: RollbackBrandingDto) {
    return this.branding.rollback(user.organizationId, user.sub, dto.version);
  }

  /** The draft as the app would apply it (plan included), for "preview in app". */
  @Get('preview')
  @Permission('branding', 'view')
  async preview(@CurrentUser() user: JwtPayload) {
    const state = await this.branding.getState(user.organizationId);
    return computeEffectiveBranding(state.draft, state.capabilities, {
      version: state.publishedVersion,
      assetUrl: (id) => `/v1/branding/assets/${id}/preview`,
    });
  }

  @Get('email-preview')
  @Permission('branding', 'view')
  async previewEmail(@CurrentUser() user: JwtPayload, @Query('template') template: string | undefined) {
    return this.emailPreview.render(user.organizationId, template ?? 'invitation');
  }

  /** The same preview for an unsaved draft, so the editor shows changes as they're typed. Nothing is saved. */
  @Post('email-preview')
  @HttpCode(200)
  @Permission('branding', 'view')
  async previewDraftEmail(@CurrentUser() user: JwtPayload, @Body() dto: EmailPreviewDto) {
    return this.emailPreview.render(user.organizationId, dto.template, undefined, dto.config as BrandingConfig);
  }

  @Get('assets')
  @Permission('branding', 'view')
  listAssets(@CurrentUser() user: JwtPayload) {
    return this.assets.list(user.organizationId);
  }

  @Post('assets')
  @UseGuards(CustomerBrandingEditGuard)
  @Permission('branding', 'edit')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: ASSET_UPLOAD_LIMIT_BYTES, files: 1 } }))
  upload(@CurrentUser() user: JwtPayload, @Query('kind') kind: string, @UploadedFile() file: Express.Multer.File) {
    return this.assets.upload(user.organizationId, user.sub, kind, file);
  }

  /** Any of the organization's own images, published or not — for the editor's preview. */
  @Get('assets/:id/preview')
  @Permission('branding', 'view')
  async assetPreview(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Res() res: Response) {
    sendImage(res, await this.assets.openForOrganization(user.organizationId, id), 'private, max-age=300');
  }

  @Delete('assets/:id')
  @UseGuards(CustomerBrandingEditGuard)
  @Permission('branding', 'edit')
  async deleteAsset(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    await this.assets.remove(user.organizationId, user.sub, id);
    return { deleted: true };
  }

  @Get('audit')
  @Permission('branding', 'view')
  history(@CurrentUser() user: JwtPayload, @Query('before') before?: string, @Query('limit') limit?: string) {
    const beforeDate = before ? new Date(before) : undefined;
    return this.audit.history(user.organizationId, {
      before: beforeDate && !Number.isNaN(beforeDate.getTime()) ? beforeDate : undefined,
      limit: limit ? Number(limit) || 50 : 50,
    });
  }

  @Get('capabilities')
  @Permission('branding', 'view')
  capabilities(@CurrentUser() user: JwtPayload) {
    return this.entitlements.capabilities(user.organizationId);
  }

  /** The setup checklist, from real state. */
  @Get('onboarding')
  @Permission('branding', 'view')
  async onboarding(@CurrentUser() user: JwtPayload) {
    const [state, ai, domains] = await Promise.all([
      this.branding.getState(user.organizationId),
      this.aiConfig.get(user.organizationId),
      this.domains.list(user.organizationId),
    ]);
    return this.industry.onboarding(user.organizationId, {
      brandingPublished: state.publishedVersion > 0,
      aiConfigured: ai.configuration.version > 0,
      domainVerified: domains.some((d) => d.verificationStatus === 'verified'),
    });
  }
}
