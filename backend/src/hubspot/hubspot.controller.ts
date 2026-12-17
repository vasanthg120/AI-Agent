import { Body, Controller, Delete, Get, Logger, Param, Post, Query, Redirect, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission, PermissionExempt } from '../common/permissions/permission.decorator';
import { CrmIntegrationsService } from '../crm-integrations/crm-integrations.service';
import { SaveHubspotAppCredentialsDto } from './dto/save-hubspot-app-credentials.dto';
import { HubspotSyncService } from './hubspot-sync.service';
import { HubspotService } from './hubspot.service';
import { HUBSPOT_ACTIVITY_TYPES, HUBSPOT_OBJECT_TYPES, HUBSPOT_PROVIDER } from './hubspot.constants';

// HubSpot CRM, customer-facing (Settings -> Integrations). Per ORGANIZATION,
// using the organization's own HubSpot developer app. Mirrors zoho.controller.ts:
// same owner/admin gate, same signed-state callback.
@Permission('crm_integrations')
@Controller('hubspot')
export class HubspotController {
  private readonly logger = new Logger(HubspotController.name);

  constructor(
    private hubspot: HubspotService,
    private sync: HubspotSyncService,
    private crmIntegrations: CrmIntegrationsService,
    private config: ConfigService,
  ) {}

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Get('status')
  async status(@CurrentUser() user: JwtPayload) {
    const [status, summary] = await Promise.all([this.hubspot.getStatus(user.organizationId), this.sync.getSummary(user.organizationId)]);
    return { ...status, summary };
  }

  // Client ID + Client Secret — the only things the customer enters. The secret
  // is never returned (see HubspotService.getStatus).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Post('app-credentials')
  @Permission('crm_integrations', 'manage')
  saveAppCredentials(@CurrentUser() user: JwtPayload, @Body() dto: SaveHubspotAppCredentialsDto) {
    return this.hubspot.saveAppCredentials(user.organizationId, user.sub, dto.clientId, dto.clientSecret);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Delete('app-credentials')
  @Permission('crm_integrations', 'manage')
  removeApp(@CurrentUser() user: JwtPayload) {
    return this.hubspot.removeApp(user.organizationId, user.sub);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Get('connect-url')
  @Permission('crm_integrations', 'manage')
  async getConnectUrl(@CurrentUser() user: JwtPayload) {
    return { url: await this.hubspot.buildAuthorizeUrl(user.organizationId, user.sub) };
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Post('disconnect')
  @Permission('crm_integrations', 'manage')
  disconnect(@CurrentUser() user: JwtPayload) {
    return this.hubspot.disconnect(user.organizationId, user.sub);
  }

  // Runs BOTH syncs: the mirrored CRM one (deals/contacts/companies, existing
  // adapter) and the supplementary one (owners, pipelines, tickets, activities,
  // associations, properties).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner', 'admin')
  @Post('sync')
  @Permission('crm_integrations', 'manage')
  async syncNow(@CurrentUser() user: JwtPayload) {
    const crm = await this.crmIntegrations.syncNow(user.organizationId, HUBSPOT_PROVIDER).then(
      (r) => ({ ok: true as const, result: r.result }),
      (e: Error) => ({ ok: false as const, error: e.message }),
    );
    const extras = await this.sync.syncOrganization(user.organizationId);
    return { crm, extras };
  }

  // ---- Synced HubSpot data (organization-scoped, read only) --------------------------

  @UseGuards(JwtAuthGuard)
  @Get('metadata/:kind')
  metadata(@CurrentUser() user: JwtPayload, @Param('kind') kind: string): Promise<Record<string, unknown> | null> {
    // owners | pipelines:deals | pipelines:tickets | properties:<object>
    return this.sync.getMetadata(user.organizationId, kind);
  }

  @UseGuards(JwtAuthGuard)
  @Get('records/:objectType')
  records(@CurrentUser() user: JwtPayload, @Param('objectType') objectType: string, @Query('limit') limit?: string, @Query('after') after?: string): Promise<Record<string, unknown>[]> {
    const allowed: string[] = [...HUBSPOT_OBJECT_TYPES, ...HUBSPOT_ACTIVITY_TYPES];
    if (!allowed.includes(objectType)) return Promise.resolve([]);
    return this.sync.listRecords(user.organizationId, objectType, Number(limit) || 50, after);
  }
}

// HubSpot's redirect URL is registered in each customer's HubSpot app as
// https://<host>/api/v1/integrations/hubspot/callback. The reverse proxy removes
// "/api", so the backend sees /v1/integrations/hubspot/callback — a versioned route,
// which is why this one handler lives in its own controller. Everything else HubSpot
// stays unversioned under /hubspot (HubspotController above).
@Controller({ path: 'integrations/hubspot', version: '1' })
export class HubspotCallbackController {
  private readonly logger = new Logger(HubspotCallbackController.name);

  constructor(
    private hubspot: HubspotService,
    private sync: HubspotSyncService,
    private crmIntegrations: CrmIntegrationsService,
    private config: ConfigService,
  ) {}

  // Called by HubSpot, not a signed-in browser — the signed, single-use state
  // is what authenticates this request (see HubspotService.handleCallback).
  @Get('callback')
  @Redirect()
  @PermissionExempt('public')
  async callback(@Query('code') code?: string, @Query('state') state?: string, @Query('error') error?: string) {
    const frontendUrl = this.config.get<string>('corsOrigin');
    if (error || !code || !state) {
      this.logger.warn(`HubSpot callback missing params (error=${error})`);
      return { url: `${frontendUrl}/settings/integrations?crm=hubspot_error`, statusCode: 302 };
    }
    try {
      const { organizationId } = await this.hubspot.handleCallback(code, state);
      // Best effort and never blocks the redirect: the first mirrored-CRM sync and the supplementary sync.
      void this.crmIntegrations.syncNow(organizationId, HUBSPOT_PROVIDER).catch((err) => this.logger.warn(`First HubSpot CRM sync failed: ${(err as Error).message}`));
      void this.sync.syncOrganization(organizationId).catch((err) => this.logger.warn(`First HubSpot supplementary sync failed: ${(err as Error).message}`));
      return { url: `${frontendUrl}/settings/integrations?crm=hubspot_connected`, statusCode: 302 };
    } catch (err) {
      this.logger.error(`HubSpot callback failed: ${(err as Error).message}`);
      return { url: `${frontendUrl}/settings/integrations?crm=hubspot_error`, statusCode: 302 };
    }
  }
}
