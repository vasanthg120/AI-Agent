import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectConnection } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Connection } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { CrmIntegrationsService } from '../crm-integrations/crm-integrations.service';
import { IntegrationsService } from '../integrations/integrations.service';
import {
  HUBSPOT_API_BASE_URL,
  HUBSPOT_AUTHORIZE_URL,
  HUBSPOT_DEFAULT_TOKEN_TTL_SECONDS,
  HUBSPOT_OPTIONAL_SCOPES,
  HUBSPOT_PROVIDER,
  HUBSPOT_REQUIRED_SCOPES,
  HUBSPOT_TOKEN_URL,
} from './hubspot.constants';

interface HubspotOAuthState {
  organizationId: string;
  // The user who clicked "Connect HubSpot" — the callback is only accepted for
  // a state minted for this organization AND this user (see handleCallback).
  userId: string;
  purpose: 'hubspot-oauth';
  nonce: string;
}

interface HubspotTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  status?: string;
  message?: string;
}

interface HubspotTokenInfo {
  hub_id?: number;
  hub_domain?: string;
  user?: string;
  user_id?: number;
  scopes?: string[];
}

export interface HubspotConnectionStatus {
  // The org's own HubSpot developer app (Client ID/Secret) is on file.
  configured: boolean;
  clientId?: string;
  clientSecretMasked?: string;
  connected: boolean;
  // The access was revoked or expired and a fresh authorization is needed.
  needsReauth: boolean;
  // 'oauth' for the flow below; 'token' for an older private-app token connection.
  connectionType?: 'oauth' | 'token';
  account?: { hubId?: string; hubDomain?: string; userEmail?: string; scopes?: string[]; connectedAt?: string };
  // Shown so the customer can register it in THEIR HubSpot app — never entered in Haive.
  redirectUri: string;
  requiredScopes: readonly string[];
  optionalScopes: readonly string[];
}

/**
 * HubSpot CRM — one connection per ORGANIZATION, each with its OWN HubSpot
 * developer app (the customer enters its Client ID and Client Secret).
 *
 * Reuses the existing integration architecture instead of building a parallel
 * one: app credentials and tokens are stored in the organization's
 * integration_credentials row (IntegrationsService.saveOAuthAppCredentials /
 * connectWithOAuth — secrets, access token and refresh token are all AES-GCM
 * encrypted there), automatic refresh lives in IntegrationsService.
 * refreshOAuthToken and python-agent's oauth_refresh.py, and the CRM records
 * themselves are read by the existing HubSpot sync adapter. Same shape as
 * ZohoService / SquareService.
 */
@Injectable()
export class HubspotService {
  private readonly logger = new Logger(HubspotService.name);

  constructor(
    private config: ConfigService,
    private http: HttpService,
    private jwt: JwtService,
    private integrations: IntegrationsService,
    private crmIntegrations: CrmIntegrationsService,
    private audit: AuditService,
    @InjectConnection() private connection: Connection,
  ) {}

  /** Generated from backend configuration — never entered by the customer. */
  redirectUri(): string {
    return this.config.get<string>('integrations.hubspot.redirectUri') ?? '';
  }

  private scopeParams(): { scope: string; optional_scope: string } {
    return { scope: HUBSPOT_REQUIRED_SCOPES.join(' '), optional_scope: HUBSPOT_OPTIONAL_SCOPES.join(' ') };
  }

  private writeAudit(organizationId: string, userId: string, action: string, route: string, metadata: Record<string, unknown> = {}, statusCode = 200): void {
    void this.audit.log({ userId, organizationId, method: route.startsWith('GET') ? 'GET' : 'POST', route, statusCode, durationMs: 0, action, metadata });
  }

  // ---- app credentials ------------------------------------------------------------

  /** Validates and stores the organization's own HubSpot app credentials. The
   * secret is encrypted at rest and never returned. Does not touch an existing
   * connection's tokens (IntegrationsService.saveOAuthAppCredentials is a
   * narrow $set), so replacing the app after connecting does not disconnect. */
  async saveAppCredentials(organizationId: string, userId: string, clientId: string, clientSecret: string): Promise<{ configured: true }> {
    const id = clientId.trim();
    const secret = clientSecret.trim();
    // HubSpot issues both as opaque tokens without whitespace; a pasted label,
    // URL or a value containing spaces is a mistake we can catch before the
    // customer is bounced to HubSpot with an unusable pair.
    if (!id || !secret) throw new BadRequestException('Enter both the Client ID and the Client Secret.');
    if (/\s/.test(id) || /\s/.test(secret)) throw new BadRequestException('The Client ID and Client Secret cannot contain spaces.');
    if (/^https?:\/\//i.test(id) || /^https?:\/\//i.test(secret)) throw new BadRequestException('Paste the Client ID and Client Secret from your HubSpot app, not a URL.');
    if (id === secret) throw new BadRequestException('The Client ID and Client Secret must be different values.');

    await this.integrations.saveOAuthAppCredentials(organizationId, HUBSPOT_PROVIDER, { clientId: id, clientSecret: secret });
    this.writeAudit(organizationId, userId, 'hubspot.app_credentials_saved', '/hubspot/app-credentials', { clientId: id });
    return { configured: true };
  }

  private async resolveAppCredentials(organizationId: string) {
    const saved = await this.integrations.resolveOAuthAppCredentials(organizationId, HUBSPOT_PROVIDER);
    if (!saved) {
      throw new BadRequestException({
        code: 'HUBSPOT_APP_CREDENTIALS_REQUIRED',
        message: 'Enter your HubSpot app Client ID and Client Secret first, then connect.',
      });
    }
    return saved;
  }

  // ---- status ---------------------------------------------------------------------

  async getStatus(organizationId: string): Promise<HubspotConnectionStatus & { sync: Record<string, unknown> | null }> {
    // Projection never includes any encrypted field — status is safe to return as-is.
    const doc = await this.connection.collection('integration_credentials').findOne(
      { organizationId, provider: HUBSPOT_PROVIDER },
      { projection: { authType: 1, status: 1, oauthMeta: 1, oauthClientId: 1, oauthClientSecretEncrypted: 1, apiKey: 1 } },
    );
    const hasApp = !!(doc?.oauthClientId && doc?.oauthClientSecretEncrypted);
    const hasConnection = !!(doc && (doc.authType || doc.apiKey));
    const meta = (doc?.oauthMeta ?? {}) as Record<string, string>;
    const sync = await this.connection.collection('hubspot_sync_state').findOne({ organizationId }, { projection: { _id: 0, organizationId: 0 } });
    return {
      configured: hasApp,
      clientId: hasApp ? String(doc!.oauthClientId) : undefined,
      clientSecretMasked: hasApp ? '••••••••••••' : undefined,
      connected: hasConnection,
      needsReauth: hasConnection && doc?.status === 'needs_reauth',
      connectionType: hasConnection ? (doc?.authType === 'oauth2' ? 'oauth' : 'token') : undefined,
      account: hasConnection
        ? { hubId: meta.hubId, hubDomain: meta.hubDomain, userEmail: meta.userEmail, scopes: meta.scopes ? meta.scopes.split(' ') : undefined, connectedAt: meta.connectedAt }
        : undefined,
      redirectUri: this.redirectUri(),
      requiredScopes: HUBSPOT_REQUIRED_SCOPES,
      optionalScopes: HUBSPOT_OPTIONAL_SCOPES,
      sync: (sync as Record<string, unknown> | null) ?? null,
    };
  }

  // ---- OAuth ----------------------------------------------------------------------

  /** Builds the HubSpot authorization URL. The signed state is bound to the
   * organization and the initiating user, expires in 10 minutes, and carries a
   * one-time nonce that is also saved on the credential row — so a captured
   * authorization link cannot be replayed after it has been used once. */
  async buildAuthorizeUrl(organizationId: string, userId: string): Promise<string> {
    const app = await this.resolveAppCredentials(organizationId);
    const redirectUri = this.redirectUri();
    if (!redirectUri) throw new BadRequestException('HubSpot connections are not available yet — the callback address is not configured on the server.');

    const nonce = randomBytes(16).toString('hex');
    const state = this.jwt.sign({ organizationId, userId, purpose: 'hubspot-oauth', nonce } satisfies HubspotOAuthState, { expiresIn: '10m' });
    await this.integrations.mergeOAuthMeta(organizationId, HUBSPOT_PROVIDER, { pendingNonce: nonce });

    const params = new URLSearchParams({ client_id: app.clientId, redirect_uri: redirectUri, state, ...this.scopeParams() });
    this.writeAudit(organizationId, userId, 'hubspot.authorize_started', '/hubspot/connect-url');
    return `${HUBSPOT_AUTHORIZE_URL}?${params.toString()}`;
  }

  /** Verifies the state, exchanges the code, reads the HubSpot account, stores
   * the encrypted tokens, confirms a first page of data can be read, and marks
   * the integration connected. Throws (and leaves nothing connected) on any
   * failure. Returns the organization/user the state was minted for. */
  async handleCallback(code: string, state: string): Promise<{ organizationId: string; userId: string }> {
    let payload: HubspotOAuthState;
    try {
      payload = this.jwt.verify<HubspotOAuthState>(state);
    } catch {
      throw new UnauthorizedException('Invalid or expired state');
    }
    if (payload.purpose !== 'hubspot-oauth' || !payload.organizationId || !payload.userId || !payload.nonce) {
      throw new UnauthorizedException('Invalid state');
    }
    const { organizationId, userId } = payload;

    // One-time nonce: must match what was saved when this link was minted, and
    // is consumed immediately. A replayed or forged-but-signed state fails here.
    const consumed = await this.connection
      .collection('integration_credentials')
      .findOneAndUpdate(
        { organizationId, provider: HUBSPOT_PROVIDER, 'oauthMeta.pendingNonce': payload.nonce },
        { $unset: { 'oauthMeta.pendingNonce': '' } },
      );
    if (!consumed) {
      this.writeAudit(organizationId, userId, 'hubspot.callback_rejected', '/hubspot/callback', { reason: 'nonce' }, 401);
      throw new UnauthorizedException('This authorization link was already used or is no longer valid');
    }

    const app = await this.resolveAppCredentials(organizationId);
    const tokens = await this.exchangeCode(code, app);
    const info = await this.fetchTokenInfo(tokens.access_token!);

    await this.integrations.connectWithOAuth(
      organizationId,
      HUBSPOT_PROVIDER,
      {
        accessToken: tokens.access_token!,
        refreshToken: tokens.refresh_token!,
        expiresInSeconds: tokens.expires_in ?? HUBSPOT_DEFAULT_TOKEN_TTL_SECONDS,
        oauthMeta: {
          hubId: info.hub_id !== undefined ? String(info.hub_id) : '',
          hubDomain: info.hub_domain ?? '',
          userEmail: info.user ?? '',
          scopes: (info.scopes ?? []).join(' '),
          connectedBy: userId,
          connectedAt: new Date().toISOString(),
        },
      },
      { skipSync: true },
    );

    // Same "prove it works before keeping it" contract as Zoho's callback.
    try {
      const discovery = await this.crmIntegrations.rediscover(organizationId, HUBSPOT_PROVIDER);
      if (discovery.status !== 'ok') throw new BadRequestException(discovery.message ?? 'HubSpot could not be verified.');
    } catch (err) {
      await this.removeConnectionKeepApp(organizationId);
      this.logger.warn(`HubSpot post-connect discovery failed for org ${organizationId}: ${(err as Error).message}`);
      this.writeAudit(organizationId, userId, 'hubspot.connect_failed', '/hubspot/callback', { reason: 'discovery' }, 400);
      throw err;
    }

    this.writeAudit(organizationId, userId, 'hubspot.connected', '/hubspot/callback', { hubId: info.hub_id, hubDomain: info.hub_domain });
    return { organizationId, userId };
  }

  private async exchangeCode(code: string, app: { clientId: string; clientSecret: string }): Promise<HubspotTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: app.clientId,
      client_secret: app.clientSecret,
      redirect_uri: this.redirectUri(),
      code,
    });
    let data: HubspotTokenResponse;
    try {
      ({ data } = await firstValueFrom(this.http.post<HubspotTokenResponse>(HUBSPOT_TOKEN_URL, body.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })));
    } catch (err) {
      const message = (err as { response?: { data?: HubspotTokenResponse } }).response?.data?.message;
      throw new Error(message ?? 'HubSpot rejected the authorization code.');
    }
    if (!data.access_token || !data.refresh_token) throw new Error(data.message ?? 'HubSpot did not return an access/refresh token pair.');
    return data;
  }

  /** The connected HubSpot account (portal id/domain, authorizing user, granted scopes). */
  private async fetchTokenInfo(accessToken: string): Promise<HubspotTokenInfo> {
    try {
      const { data } = await firstValueFrom(this.http.get<HubspotTokenInfo>(`${HUBSPOT_API_BASE_URL}/oauth/v1/access-tokens/${encodeURIComponent(accessToken)}`));
      return data ?? {};
    } catch (err) {
      // Not fatal — the connection works without the display details.
      this.logger.warn(`HubSpot account details could not be read: ${(err as Error).message}`);
      return {};
    }
  }

  // ---- disconnect -----------------------------------------------------------------

  /** Removes the tokens, the CRM data source link and the synced HubSpot
   * supplementary data, but keeps the organization's app credentials so a
   * reconnect is one click. (IntegrationsService.disconnect deletes the whole
   * credential row, so the app is re-saved right after.) */
  private async removeConnectionKeepApp(organizationId: string): Promise<void> {
    const app = await this.integrations.resolveOAuthAppCredentials(organizationId, HUBSPOT_PROVIDER);
    await this.integrations.disconnect(organizationId, HUBSPOT_PROVIDER);
    if (app) await this.integrations.saveOAuthAppCredentials(organizationId, HUBSPOT_PROVIDER, { clientId: app.clientId, clientSecret: app.clientSecret });
  }

  async disconnect(organizationId: string, userId: string): Promise<{ disconnected: true }> {
    await this.removeConnectionKeepApp(organizationId);
    for (const collection of ['hubspot_records', 'hubspot_metadata', 'hubspot_sync_state']) {
      await this.connection.collection(collection).deleteMany({ organizationId });
    }
    this.writeAudit(organizationId, userId, 'hubspot.disconnected', '/hubspot/disconnect');
    return { disconnected: true };
  }

  /** Forgets the saved app too (the customer wants to use a different HubSpot app). */
  async removeApp(organizationId: string, userId: string): Promise<{ removed: true }> {
    await this.integrations.disconnect(organizationId, HUBSPOT_PROVIDER);
    for (const collection of ['hubspot_records', 'hubspot_metadata', 'hubspot_sync_state']) {
      await this.connection.collection(collection).deleteMany({ organizationId });
    }
    this.writeAudit(organizationId, userId, 'hubspot.app_removed', '/hubspot/app-credentials');
    return { removed: true };
  }
}
