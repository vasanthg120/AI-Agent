import { BadRequestException, Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { ConnectIntegrationDto } from './dto/connect-integration.dto';
import { SaveOAuthAppCredentialsDto } from './dto/save-oauth-app-credentials.dto';
import { SaveMicrosoftAppCredentialsDto } from './dto/save-microsoft-app-credentials.dto';
import { SaveZohoMailAppCredentialsDto, SetZohoMailEnabledDto } from './dto/save-zoho-mail-app-credentials.dto';
import { ZOHO_MAIL_REGIONS } from '../zoho-mail/zoho-mail-regions';
import { isAzureClientId, MICROSOFT_APP_PROVIDER } from './microsoft-app-credentials';
import { IntegrationsService, PLATFORM_PROVIDERS, PlatformProvider } from './integrations.service';
import { PermissionExempt } from '../common/permissions/permission.decorator';

// Anthropic, Sarvam, ElevenLabs, and Groq are all platform-wide AI provider
// credentials — python-agent's anthropic_client.py._resolve_api_key(),
// sarvam_client.py._require_api_key(), tts/elevenlabs.py._require_api_key(),
// and groq_client.py._resolve_api_key()
// all look up EXACTLY {provider, organizationId: "platform"} (an explicit
// filter, not an unscoped "first match wins" query), and never fall back to
// any organization's own credential or to a static .env value. This
// controller gives that platform-scoped setting a platform-admin-gated home —
// reusing IntegrationsService's connect/status/disconnect methods completely
// as-is (same encryption, same masking, same validation), only ever passing
// the fixed PLATFORM_INTEGRATION_SCOPE constant, never anything client-supplied.
// No schema change, no new storage shape, no change to the existing
// customer-facing IntegrationsController routes (old per-organization
// Anthropic credentials some customers connected before this existed are
// left untouched in Mongo — just no longer reachable by the platform AI
// runtime, which now looks up "platform" explicitly).
//
// Groq is optional in a way Anthropic/Sarvam aren't: it's only ever used as
// orchestrator.py's fast "general knowledge" bypass, which already falls
// through to the unchanged Anthropic path on ANY failure (missing key
// included) — so leaving Groq disconnected here is a safe, expected state,
// not a broken one.
//
// Deliberately hardcodes provider to 'anthropic'/'sarvam'/'elevenlabs'/'groq'
// rather than exposing a :provider param — this is not a general "admin can manage any
// organization's integration" surface, only the providers that belong at the
// platform level.
const PLATFORM_INTEGRATION_SCOPE = 'platform';

function isPlatformProvider(provider: string): provider is PlatformProvider {
  return (PLATFORM_PROVIDERS as readonly string[]).includes(provider);
}

@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller('integrations/admin')
export class AdminIntegrationsController {
  constructor(
    private integrationsService: IntegrationsService,
    private config: ConfigService,
  ) {}

  @Post('anthropic/connect')
  connectAnthropic(@Body() dto: ConnectIntegrationDto) {
    return this.integrationsService.connectFromDto(PLATFORM_INTEGRATION_SCOPE, 'anthropic', dto);
  }

  @Get('anthropic/status')
  anthropicStatus() {
    return this.integrationsService.status(PLATFORM_INTEGRATION_SCOPE, 'anthropic');
  }

  @Delete('anthropic')
  disconnectAnthropic() {
    return this.integrationsService.disconnect(PLATFORM_INTEGRATION_SCOPE, 'anthropic');
  }

  @Post('sarvam/connect')
  connectSarvam(@Body() dto: ConnectIntegrationDto) {
    return this.integrationsService.connectFromDto(PLATFORM_INTEGRATION_SCOPE, 'sarvam', dto);
  }

  @Get('sarvam/status')
  sarvamStatus() {
    return this.integrationsService.status(PLATFORM_INTEGRATION_SCOPE, 'sarvam');
  }

  @Delete('sarvam')
  disconnectSarvam() {
    return this.integrationsService.disconnect(PLATFORM_INTEGRATION_SCOPE, 'sarvam');
  }

  // ElevenLabs supplies the Australian/American/British English voices Sarvam
  // can't speak (see python-agent/app/integrations/tts/elevenlabs.py). Like
  // Groq it is optional — without it those voices show as unavailable in Voice
  // & Accent and the Indian voices keep working.
  @Post('elevenlabs/connect')
  connectElevenLabs(@Body() dto: ConnectIntegrationDto) {
    return this.integrationsService.connectFromDto(PLATFORM_INTEGRATION_SCOPE, 'elevenlabs', dto);
  }

  @Get('elevenlabs/status')
  elevenLabsStatus() {
    return this.integrationsService.status(PLATFORM_INTEGRATION_SCOPE, 'elevenlabs');
  }

  @Delete('elevenlabs')
  disconnectElevenLabs() {
    return this.integrationsService.disconnect(PLATFORM_INTEGRATION_SCOPE, 'elevenlabs');
  }

  @Post('groq/connect')
  connectGroq(@Body() dto: ConnectIntegrationDto) {
    return this.integrationsService.connectFromDto(PLATFORM_INTEGRATION_SCOPE, 'groq', dto);
  }

  @Get('groq/status')
  groqStatus() {
    return this.integrationsService.status(PLATFORM_INTEGRATION_SCOPE, 'groq');
  }

  @Delete('groq')
  disconnectGroq() {
    return this.integrationsService.disconnect(PLATFORM_INTEGRATION_SCOPE, 'groq');
  }

  // Gmail's own Google OAuth app (Client ID/Secret) — a different kind of
  // platform credential from the AI providers above (there's no "ping to
  // verify" for an OAuth client, and reads/writes go through
  // saveOAuthAppCredentials/getOAuthAppCredentialsStatus, not
  // connectFromDto/status, which assume a single apiKey/authType shape).
  // Same PLATFORM_INTEGRATION_SCOPE, same AdminJwtAuthGuard — an ordinary
  // customer user can never reach this controller at all (see
  // gmail.controller.ts's own GET /gmail/app-status for the read-only,
  // customer-facing "is it configured" check this backs). One platform-wide
  // app for every organization's Gmail mailboxes, same as Outlook/Gmail's
  // existing per-user-delegated-auth-against-one-shared-app design — Google
  // has no per-tenant data-center fragmentation to justify Zoho's per-
  // organization app pattern (see zoho.service.ts), so this deliberately
  // does NOT duplicate that shape.
  @Post('gmail/app-credentials')
  saveGmailAppCredentials(@Body() dto: SaveOAuthAppCredentialsDto) {
    return this.integrationsService.saveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, 'gmail', {
      clientId: dto.clientId.trim(),
      clientSecret: dto.clientSecret.trim(),
    });
  }

  @Get('gmail/app-credentials')
  getGmailAppCredentialsStatus() {
    return this.integrationsService.getOAuthAppCredentialsStatus(PLATFORM_INTEGRATION_SCOPE, 'gmail');
  }

  // Xero's own developer-portal app (Client ID/Secret) — same shape as
  // Gmail's pair above, for the same reason: Xero has one global API with no
  // per-tenant data-center fragmentation (unlike Zoho), so one platform-wide
  // app covers every organization, each of which authorizes its own Xero
  // tenant(s) against it (see xero.service.ts).
  @Post('xero/app-credentials')
  saveXeroAppCredentials(@Body() dto: SaveOAuthAppCredentialsDto) {
    return this.integrationsService.saveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, 'xero', {
      clientId: dto.clientId.trim(),
      clientSecret: dto.clientSecret.trim(),
    });
  }

  @Get('xero/app-credentials')
  getXeroAppCredentialsStatus() {
    return this.integrationsService.getOAuthAppCredentialsStatus(PLATFORM_INTEGRATION_SCOPE, 'xero');
  }

  // MYOB's own developer-portal app — same platform-wide shape as Gmail/
  // Xero above (see myob.service.ts).
  @Post('myob/app-credentials')
  saveMyobAppCredentials(@Body() dto: SaveOAuthAppCredentialsDto) {
    return this.integrationsService.saveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, 'myob', {
      clientId: dto.clientId.trim(),
      clientSecret: dto.clientSecret.trim(),
    });
  }

  @Get('myob/app-credentials')
  getMyobAppCredentialsStatus() {
    return this.integrationsService.getOAuthAppCredentialsStatus(PLATFORM_INTEGRATION_SCOPE, 'myob');
  }

  // Outlook's Azure App Registration (Client ID/Secret) — same platform-wide
  // shape as Gmail/Xero/MYOB above (see outlook.service.ts's
  // resolveAppCredentials). Removes the previous hard MS_GRAPH_CLIENT_SECRET
  // .env dependency entirely: Outlook and OneDrive read this saved app only.
  @Post('outlook/app-credentials')
  async saveOutlookAppCredentials(@Body() dto: SaveMicrosoftAppCredentialsDto) {
    const clientId = dto.clientId.trim();
    const clientSecret = dto.clientSecret.trim();
    // Azure's Application (client) ID is always a GUID. Pasting the secret
    // Value into the ID field saves "fine" but every sign-in then fails with
    // AADSTS700016 ("application 'ygy8Q~…' not found"), so reject it here.
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!guid.test(clientId)) {
      throw new BadRequestException(
        'Application (Client) ID must be a GUID like 2c61371c-1723-433c-9c55-5484d208d513 (Azure → App registrations → Overview). The value you entered looks like a client secret — put it in the Client Secret field instead.',
      );
    }
    if (guid.test(clientSecret)) {
      throw new BadRequestException(
        'Client Secret looks like a Secret ID (a GUID). Copy the secret "Value" column from Certificates & secrets instead.',
      );
    }
    const meta: Record<string, string> = {};
    if (dto.redirectUri?.trim()) meta.redirectUri = dto.redirectUri.trim();
    if (dto.adminConsentRedirectUri?.trim()) meta.adminConsentRedirectUri = dto.adminConsentRedirectUri.trim();
    // Always written (possibly empty) so clearing a field goes back to the default.
    await this.integrationsService.saveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, MICROSOFT_APP_PROVIDER, {
      clientId,
      clientSecret,
      meta,
    });
    return this.getOutlookAppCredentialsStatus();
  }

  /** Also says whether the saved Client ID is usable (a secret Value saved there by
   * mistake used to show "Configured" while every sign-in failed with AADSTS700016),
   * and which return addresses are in effect, for the admin to register in Azure. */
  @Get('outlook/app-credentials')
  async getOutlookAppCredentialsStatus() {
    const status = await this.integrationsService.getOAuthAppCredentialsStatus(PLATFORM_INTEGRATION_SCOPE, MICROSOFT_APP_PROVIDER);
    const defaults = {
      redirectUri: this.config.get<string>('integrations.msGraph.redirectUri') ?? '',
      adminConsentRedirectUri: this.config.get<string>('integrations.msGraph.adminConsentRedirectUri') ?? '',
    };
    return {
      ...status,
      clientIdValid: status.configured ? isAzureClientId(status.clientId) : undefined,
      redirectUri: status.meta?.redirectUri || defaults.redirectUri,
      adminConsentRedirectUri: status.meta?.adminConsentRedirectUri || defaults.adminConsentRedirectUri,
      defaults,
    };
  }

  // Zoho Mail's own Zoho API Console app (Client ID/Secret) — platform-wide like Gmail/Outlook, stored encrypted in
  // integration_credentials as provider "zoho_mail" (a distinct row from the per-organization Zoho CRM one, which
  // is provider "zoho"). `region` only picks where the authorize redirect starts; each mailbox's real data centre is
  // learned from the OAuth callback. Platform admin only (AdminJwtAuthGuard on this controller); the secret is never
  // returned. Enable/disable is saved with the app so turning Zoho Mail off hides the Connect button without
  // deleting the credentials.
  @Post('zoho/app-credentials')
  async saveZohoMailAppCredentials(@Body() dto: SaveZohoMailAppCredentialsDto) {
    const existing = await this.integrationsService.resolveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, 'zoho_mail');
    const clientSecret = dto.clientSecret?.trim() || existing?.clientSecret;
    if (!clientSecret) throw new BadRequestException('Client Secret is required the first time Zoho Mail is configured.');
    const meta: Record<string, string> = {
      region: dto.region ?? existing?.meta?.region ?? 'us',
      enabled: String(dto.enabled ?? existing?.meta?.enabled !== 'false'),
    };
    const redirectUri = dto.redirectUri === undefined ? existing?.meta?.redirectUri : dto.redirectUri.trim();
    if (redirectUri) meta.redirectUri = redirectUri;
    await this.integrationsService.saveOAuthAppCredentials(PLATFORM_INTEGRATION_SCOPE, 'zoho_mail', {
      clientId: dto.clientId.trim(),
      clientSecret,
      meta,
    });
    return this.getZohoMailAppCredentialsStatus();
  }

  @Get('zoho/app-credentials')
  async getZohoMailAppCredentialsStatus() {
    const status = await this.integrationsService.getOAuthAppCredentialsStatus(PLATFORM_INTEGRATION_SCOPE, 'zoho_mail');
    return {
      configured: status.configured,
      clientId: status.clientId,
      clientSecretMasked: status.clientSecretMasked,
      region: status.meta?.region || 'us',
      redirectUri: status.meta?.redirectUri || '',
      enabled: status.configured ? status.meta?.enabled !== 'false' : false,
      regions: ZOHO_MAIL_REGIONS.filter((r, i, all) => all.findIndex((x) => x.key === r.key) === i).map((r) => ({ key: r.key, label: r.label })),
    };
  }

  @Post('zoho/enabled')
  async setZohoMailEnabled(@Body() dto: SetZohoMailEnabledDto) {
    const changed = await this.integrationsService.updateOAuthAppMeta(PLATFORM_INTEGRATION_SCOPE, 'zoho_mail', { enabled: String(dto.enabled) });
    if (!changed) throw new BadRequestException('Save the Zoho Mail Client ID and Secret first.');
    return this.getZohoMailAppCredentialsStatus();
  }

  // "Configured" (the GET .../status routes above) vs "actually reachable
  // right now" — see IntegrationsService.verifyPlatformProvider's own comment.
  // One shared route rather than one per provider, since the check is
  // identical in shape for all of them; :provider is validated against the
  // fixed allow-list, never passed through unchecked.
  @Post(':provider/verify')
  verifyProvider(@Param('provider') provider: string) {
    if (!isPlatformProvider(provider)) {
      throw new BadRequestException(`Unknown provider '${provider}'`);
    }
    return this.integrationsService.verifyPlatformProvider(provider);
  }
}
