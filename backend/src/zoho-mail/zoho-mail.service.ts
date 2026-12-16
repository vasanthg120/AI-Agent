import { HttpService } from '@nestjs/axios';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes } from 'crypto';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { IntegrationsService } from '../integrations/integrations.service';
import {
  ZohoMailConnection,
  ZohoMailConnectionDocument,
  ZohoMailOAuthState,
  ZohoMailOAuthStateDocument,
} from './schemas/zoho-mail-connection.schema';
import { regionByKey, regionForAccountsServer, ZohoMailRegion } from './zoho-mail-regions';

/** Platform-level app credentials live in integration_credentials under this scope/provider (never .env). */
export const ZOHO_MAIL_APP_SCOPE = 'platform';
export const ZOHO_MAIL_APP_PROVIDER = 'zoho_mail';

// Least privilege: read, send/draft and mark-as-read — no ZohoMail.messages.DELETE, no folder management, no admin scopes.
export const ZOHO_MAIL_SCOPES = [
  'ZohoMail.accounts.READ',
  'ZohoMail.messages.READ',
  'ZohoMail.messages.CREATE',
  'ZohoMail.messages.UPDATE',
  'ZohoMail.folders.READ',
].join(',');

const STATE_TTL_MS = 10 * 60_000;
const REFRESH_BUFFER_MS = 60_000;
// Zoho answers token errors with HTTP 200 and an `error` field. These mean the grant itself is dead.
const DEAD_GRANT_ERRORS = new Set(['invalid_code', 'invalid_token', 'access_denied', 'invalid_grant']);

interface ZohoTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  api_domain?: string;
  scope?: string;
  error?: string;
}

interface ZohoMailAccountRow {
  accountId?: string | number;
  primaryEmailAddress?: string;
  mailboxAddress?: string;
  incomingUserName?: string;
  emailAddress?: { mailId?: string; isPrimary?: boolean }[];
  type?: string;
}

export interface ZohoMailAppConfig {
  clientId: string;
  clientSecret: string;
  region: string;
  redirectUri?: string;
  enabled: boolean;
}

export interface ZohoMailAccountSummary {
  email: string;
  isActive: boolean;
  connectedAt: Date;
  status: 'connected' | 'needs_reauth';
  region: string;
  lastSyncAt?: Date;
  lastSyncStatus?: string;
  lastSyncError?: string;
  handledByUserId?: string;
}

export function mailboxAddressOf(row: ZohoMailAccountRow): string {
  const primary = row.emailAddress?.find((e) => e.isPrimary)?.mailId;
  return (row.primaryEmailAddress ?? row.mailboxAddress ?? primary ?? row.emailAddress?.[0]?.mailId ?? row.incomingUserName ?? '').trim().toLowerCase();
}

/**
 * Per-user delegated Zoho Mail auth against ONE platform-owned Zoho API Console app (Client ID/Secret saved by a Haive
 * admin in integration_credentials; never .env). Same division of labour as Gmail/Outlook: this module owns the OAuth
 * round trip and the connection rows; python-agent reads the rows, refreshes tokens and talks to the Mail API (see
 * python-agent/app/integrations/zoho_mail.py).
 *
 * Zoho differences handled here: the data centre is not known until the callback (`accounts-server`), so it is
 * validated against an allowlist and saved on the connection; token errors arrive as HTTP 200 + `error`; the Mail API
 * authorizes with `Authorization: Zoho-oauthtoken <token>` on a regional host.
 */
@Injectable()
export class ZohoMailService {
  private readonly logger = new Logger(ZohoMailService.name);

  constructor(
    private config: ConfigService,
    private http: HttpService,
    private encryption: EncryptionService,
    private integrations: IntegrationsService,
    private audit: AuditService,
    @InjectModel(ZohoMailConnection.name) private connectionModel: Model<ZohoMailConnectionDocument>,
    @InjectModel(ZohoMailOAuthState.name) private stateModel: Model<ZohoMailOAuthStateDocument>,
  ) {}

  // ---------------------------------------------------------------- app credentials

  /** Null when the admin has not saved an app. */
  async findAppConfig(): Promise<ZohoMailAppConfig | null> {
    const saved = await this.integrations.resolveOAuthAppCredentials(ZOHO_MAIL_APP_SCOPE, ZOHO_MAIL_APP_PROVIDER);
    if (!saved?.clientId || !saved.clientSecret) return null;
    return {
      clientId: saved.clientId,
      clientSecret: saved.clientSecret,
      region: saved.meta?.region || 'us',
      redirectUri: saved.meta?.redirectUri || undefined,
      enabled: saved.meta?.enabled !== 'false',
    };
  }

  private async requireAppConfig(): Promise<ZohoMailAppConfig> {
    const app = await this.findAppConfig();
    if (!app) {
      throw new BadRequestException({
        code: 'ZOHO_MAIL_APP_CREDENTIALS_REQUIRED',
        message: 'Zoho Mail is not available yet — ask your Haive administrator to configure the Zoho OAuth app in Admin → Settings → Integrations.',
      });
    }
    if (!app.enabled) {
      throw new BadRequestException({ code: 'ZOHO_MAIL_DISABLED', message: 'Zoho Mail has been turned off by your Haive administrator.' });
    }
    return app;
  }

  /** Read-only, customer-facing: is Zoho Mail available at all (configured and enabled). */
  async isAppAvailable(): Promise<boolean> {
    const app = await this.findAppConfig();
    return !!app && app.enabled;
  }

  redirectUriFor(app: ZohoMailAppConfig): string {
    const configured = (app.redirectUri || this.config.get<string>('ZOHO_MAIL_REDIRECT_URI') || '').trim();
    const base = (this.config.get<string>('PUBLIC_API_BASE_URL') ?? '').trim().replace(/\/+$/, '');
    const uri = configured || (base ? `${base}/integrations/zoho/callback` : '');
    if (!uri) {
      throw new BadRequestException({
        code: 'ZOHO_MAIL_CALLBACK_URL_REQUIRED',
        message: 'Zoho Mail is not available yet — set the OAuth redirect URI in Admin → Settings → Integrations (or PUBLIC_API_BASE_URL).',
      });
    }
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new BadRequestException({ code: 'ZOHO_MAIL_CALLBACK_URL_INVALID', message: 'The Zoho Mail OAuth redirect URI is not a valid URL.' });
    }
    if (this.config.get<string>('nodeEnv') === 'production' && parsed.protocol !== 'https:') {
      throw new BadRequestException({ code: 'ZOHO_MAIL_CALLBACK_URL_INVALID', message: 'The Zoho Mail OAuth redirect URI must use https in production.' });
    }
    return uri;
  }

  // ---------------------------------------------------------------- OAuth

  private hashState(state: string): string {
    return createHash('sha256').update(state).digest('hex');
  }

  /** A random, single-use state bound to this user and organization, and the Zoho authorize URL carrying it. */
  async buildAuthorizeUrl(userId: string, organizationId: string): Promise<string> {
    if (!organizationId) throw new BadRequestException('Your account is not attached to an organization.');
    const app = await this.requireAppConfig();
    const startRegion: ZohoMailRegion = regionByKey(app.region) ?? regionByKey('us')!;
    const redirectUri = this.redirectUriFor(app);
    const state = randomBytes(32).toString('base64url');
    await this.stateModel.create({
      stateHash: this.hashState(state),
      userId,
      organizationId,
      redirectUri,
      authorizeAccountsBaseUrl: startRegion.accountsBaseUrl,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const params = new URLSearchParams({
      client_id: app.clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: ZOHO_MAIL_SCOPES,
      // offline + consent is what makes Zoho return a refresh token (it only does so on the consent screen).
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    return `${startRegion.accountsBaseUrl}/oauth/v2/auth?${params.toString()}`;
  }

  /** Consumes the state (single use), checking expiry. The caller is told which user and organization started it. */
  async consumeState(state: string): Promise<ZohoMailOAuthStateDocument> {
    if (!state || state.length < 20 || state.length > 200) throw new BadRequestException('Invalid OAuth state.');
    const found = await this.stateModel.findOneAndDelete({ stateHash: this.hashState(state) });
    if (!found || found.expiresAt.getTime() < Date.now()) throw new BadRequestException('OAuth state is invalid or has expired.');
    return found;
  }

  async handleCallback(
    code: string,
    state: string,
    accountsServer?: string,
    expected?: { userId?: string; organizationId?: string },
  ): Promise<{ email: string }> {
    const saved = await this.consumeState(state);
    // The browser that finished the flow must belong to the user/org that started it, when we can tell.
    if (expected?.userId && expected.userId !== saved.userId) throw new BadRequestException('OAuth state belongs to a different user.');
    if (expected?.organizationId && expected.organizationId !== saved.organizationId) throw new BadRequestException('OAuth state belongs to a different organization.');

    const app = await this.requireAppConfig();
    // Zoho tells the callback which data centre the user's account lives on; only an allowlisted host is ever used.
    const region = regionForAccountsServer(accountsServer) ?? (accountsServer ? null : regionForAccountsServer(saved.authorizeAccountsBaseUrl));
    if (!region) {
      this.logger.warn('Zoho callback carried an accounts-server outside the allowlist; refusing it');
      throw new BadRequestException('Zoho returned an unrecognised data centre.');
    }

    const tokens = await this.tokenRequest(region, {
      grant_type: 'authorization_code',
      client_id: app.clientId,
      client_secret: app.clientSecret,
      redirect_uri: saved.redirectUri,
      code,
    });
    if (!tokens.access_token) throw new BadRequestException(`Zoho did not return an access token${tokens.error ? ` (${tokens.error})` : ''}.`);

    const accounts = await this.discoverAccounts(region, tokens.access_token);
    const chosen = accounts.find((a) => (a.type ?? '').toUpperCase() === 'ZOHO_ACCOUNT') ?? accounts[0];
    const email = chosen ? mailboxAddressOf(chosen) : '';
    if (!chosen || !email || chosen.accountId === undefined) throw new BadRequestException('No Zoho Mail mailbox was found for this Zoho account.');
    const zohoAccountId = String(chosen.accountId);

    // Duplicate protection: one Zoho mailbox cannot be attached by two people of the same organization.
    const taken = await this.connectionModel.findOne({ organizationId: saved.organizationId, zohoAccountId }).select({ userId: 1 });
    if (taken && taken.userId !== saved.userId) throw new ConflictException('That Zoho mailbox is already connected by another user in your organization.');

    const existing = await this.connectionModel.findOne({ userId: saved.userId, email }).select({ refreshToken: 1 });
    const refreshEnc = tokens.refresh_token ? this.encryption.encrypt(tokens.refresh_token) : existing?.refreshToken;
    if (!refreshEnc) throw new BadRequestException('Zoho did not grant offline access. Please try connecting again and accept every permission.');

    await this.connectionModel.updateMany({ userId: saved.userId }, { isActive: false });
    await this.connectionModel.findOneAndUpdate(
      { userId: saved.userId, email },
      {
        userId: saved.userId,
        organizationId: saved.organizationId,
        provider: 'zoho',
        email,
        zohoAccountId,
        discoveredAccounts: accounts.map((a) => ({ accountId: String(a.accountId ?? ''), email: mailboxAddressOf(a), kind: a.type })),
        region: region.key,
        accountsBaseUrl: region.accountsBaseUrl,
        mailBaseUrl: region.mailBaseUrl,
        apiDomain: tokens.api_domain,
        accessToken: this.encryption.encrypt(tokens.access_token),
        refreshToken: refreshEnc,
        expiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
        scope: tokens.scope ?? ZOHO_MAIL_SCOPES,
        isActive: true,
        status: 'connected',
        statusReason: undefined,
      },
      { upsert: true },
    );
    await this.audit.log({
      userId: saved.userId,
      organizationId: saved.organizationId,
      method: 'GET',
      route: '/integrations/zoho/callback',
      statusCode: 302,
      durationMs: 0,
      action: 'zoho_mail.connected',
      metadata: { email, region: region.key },
    });
    return { email };
  }

  /** Zoho answers OAuth errors with HTTP 200 + {error}; only the error code is ever logged, never the body. */
  private async tokenRequest(region: ZohoMailRegion, form: Record<string, string>): Promise<ZohoTokenResponse> {
    const { data } = await firstValueFrom(
      this.http.post<ZohoTokenResponse>(`${region.accountsBaseUrl}/oauth/v2/token`, new URLSearchParams(form).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
    if (data?.error) {
      this.logger.warn(`Zoho token endpoint (${region.key}) refused the request: ${data.error}`);
      if (form.grant_type === 'authorization_code') throw new BadRequestException(`Zoho refused the authorization (${data.error}).`);
    }
    return data ?? {};
  }

  private async discoverAccounts(region: ZohoMailRegion, accessToken: string): Promise<ZohoMailAccountRow[]> {
    const { data } = await firstValueFrom(
      this.http.get<{ data?: ZohoMailAccountRow[] }>(`${region.mailBaseUrl}/api/accounts`, {
        headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
      }),
    );
    return Array.isArray(data?.data) ? data.data : [];
  }

  // ---------------------------------------------------------------- connections

  async getStatus(userId: string): Promise<{ connected: boolean; email?: string; needsReauth?: boolean; region?: string }> {
    const active = await this.connectionModel.findOne({ userId, isActive: true }).select({ email: 1, status: 1, region: 1 });
    return {
      connected: Boolean(active) && active?.status !== 'needs_reauth',
      email: active?.email,
      needsReauth: active?.status === 'needs_reauth',
      region: active?.region,
    };
  }

  async listAccounts(userId: string): Promise<ZohoMailAccountSummary[]> {
    const rows = await this.connectionModel.find({ userId }).select({ accessToken: 0, refreshToken: 0 }).sort({ createdAt: -1 });
    return rows.map((c) => ({
      email: c.email,
      isActive: c.isActive,
      connectedAt: (c as unknown as { createdAt: Date }).createdAt,
      status: c.status ?? 'connected',
      region: c.region,
      lastSyncAt: c.lastSyncAt,
      lastSyncStatus: c.lastSyncStatus,
      lastSyncError: c.lastSyncError,
      handledByUserId: c.handledByUserId,
    }));
  }

  async setActive(userId: string, email: string): Promise<void> {
    const target = await this.connectionModel.findOne({ userId, email });
    if (!target) throw new NotFoundException(`No connected Zoho Mail account for ${email}`);
    await this.connectionModel.updateMany({ userId }, { isActive: false });
    await this.connectionModel.updateOne({ userId, email }, { isActive: true });
  }

  /** Revokes the grant at Zoho (best effort) and deletes the mailbox connection. Only the owner can do this. */
  async disconnect(userId: string, organizationId: string | undefined, email?: string): Promise<{ disconnected: boolean }> {
    const filter = email ? { userId, email } : { userId, isActive: true };
    const connection = await this.connectionModel.findOne(filter);
    if (!connection) throw new NotFoundException('That Zoho Mail account is not connected.');
    try {
      const region = regionForAccountsServer(connection.accountsBaseUrl);
      if (region) {
        await firstValueFrom(
          this.http.post(`${region.accountsBaseUrl}/oauth/v2/token/revoke`, null, { params: { token: this.encryption.decrypt(connection.refreshToken) } }),
        );
      }
    } catch (err) {
      // The mailbox is disconnected locally regardless; an already-dead token is not an error worth surfacing.
      this.logger.warn(`Zoho token revocation failed for a mailbox: ${(err as Error).message}`);
    }
    await this.connectionModel.deleteOne({ _id: connection._id });
    if (connection.isActive) {
      const next = await this.connectionModel.findOne({ userId }).sort({ createdAt: -1 });
      if (next) await this.connectionModel.updateOne({ _id: next._id }, { isActive: true });
    }
    await this.audit.log({
      userId,
      organizationId,
      method: 'POST',
      route: '/integrations/zoho/disconnect',
      statusCode: 200,
      durationMs: 0,
      action: 'zoho_mail.disconnected',
      metadata: { email: connection.email },
    });
    return { disconnected: true };
  }

  /** A live access token for one stored connection, refreshed against ITS OWN regional Accounts server when it is about
   * to expire (same refresh python-agent's zoho_mail_store.py does; Zoho refresh tokens are not rotated, so either side
   * refreshing is safe). A refresh Zoho rejects as a dead grant marks the connection needs_reauth and returns null. */
  async accessTokenFor(connectionId: string): Promise<string | null> {
    const connection = await this.connectionModel.findById(connectionId);
    if (!connection || connection.status === 'needs_reauth') return null;
    if (connection.expiresAt && connection.expiresAt.getTime() > Date.now() + REFRESH_BUFFER_MS) return this.encryption.decrypt(connection.accessToken);
    const region = regionForAccountsServer(connection.accountsBaseUrl);
    if (!region) return null;
    try {
      const app = await this.requireAppConfig();
      const data = await this.tokenRequest(region, {
        grant_type: 'refresh_token',
        refresh_token: this.encryption.decrypt(connection.refreshToken),
        client_id: app.clientId,
        client_secret: app.clientSecret,
      });
      if (data.error && DEAD_GRANT_ERRORS.has(data.error)) {
        await this.connectionModel.updateOne({ _id: connection._id }, { $set: { status: 'needs_reauth', statusReason: data.error } });
        return null;
      }
      if (!data.access_token) return null;
      await this.connectionModel.updateOne(
        { _id: connection._id },
        { $set: { accessToken: this.encryption.encrypt(data.access_token), expiresAt: new Date(Date.now() + (data.expires_in ?? 3600) * 1000), status: 'connected' } },
      );
      return data.access_token;
    } catch (err) {
      this.logger.warn(`Zoho token refresh failed (will retry next run): ${(err as Error).message}`);
      return null;
    }
  }

  async recordSync(connectionId: string, result: { ok: boolean; error?: string }): Promise<void> {
    await this.connectionModel.updateOne(
      { _id: connectionId },
      { $set: { lastSyncAt: new Date(), lastSyncStatus: result.ok ? 'ok' : 'error', lastSyncError: result.ok ? undefined : (result.error ?? '').slice(0, 300) } },
    );
  }
}
