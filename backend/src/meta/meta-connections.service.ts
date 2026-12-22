import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes, randomInt } from 'crypto';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { MetaConfigService, MetaAppSettings } from './meta-config.service';
import { GRAPH_HOST, MetaApiError, MetaGraphClient, THREADS_HOST } from './meta-graph.client';
import { MetaAssetType, MetaProductDefinition, MetaProductKey, META_PRODUCTS, metaProductByKey } from './meta-products';
import {
  MetaBusinessAsset,
  MetaBusinessAssetDocument,
  MetaOAuthState,
  MetaOAuthStateDocument,
  MetaOrganizationConnection,
  MetaOrganizationConnectionDocument,
  MetaWebhookSubscription,
  MetaWebhookSubscriptionDocument,
} from './schemas/meta.schemas';

const STATE_TTL_MS = 10 * 60_000;
const EXPIRY_BUFFER_MS = 60_000;
const THREADS_REFRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type MetaCardState =
  | 'not_configured'
  | 'available'
  | 'connected'
  | 'pending_selection'
  | 'expired'
  | 'needs_reauth'
  | 'permission_missing'
  | 'unavailable';

interface DiscoveredAsset {
  assetType: MetaAssetType;
  assetId: string;
  name: string;
  parentAssetId?: string;
  details?: Record<string, string>;
  token?: string;
}

interface DebugTokenData {
  user_id?: string;
  scopes?: string[];
  expires_at?: number;
  is_valid?: boolean;
  granular_scopes?: { scope: string; target_ids?: string[] }[];
}

export function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

/** Pure: which requested scopes did Meta not grant. */
export function missingScopes(requested: readonly string[], granted: readonly string[]): string[] {
  return requested.filter((s) => !granted.includes(s));
}

/**
 * Per-organization Meta connections: starts the right authorization flow for the chosen product, validates the
 * callback, exchanges the code on the server, discovers the customer's own assets and keeps every token encrypted and
 * scoped to the organization that authorized it. There is no shared token.
 */
@Injectable()
export class MetaConnectionsService {
  private readonly logger = new Logger(MetaConnectionsService.name);

  constructor(
    private config: ConfigService,
    private metaConfig: MetaConfigService,
    private graph: MetaGraphClient,
    private encryption: EncryptionService,
    private audit: AuditService,
    @InjectModel(MetaOAuthState.name) private stateModel: Model<MetaOAuthStateDocument>,
    @InjectModel(MetaOrganizationConnection.name) private connectionModel: Model<MetaOrganizationConnectionDocument>,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaWebhookSubscription.name) private subscriptionModel: Model<MetaWebhookSubscriptionDocument>,
  ) {}

  private requireDef(key: string): MetaProductDefinition {
    const def = metaProductByKey(key);
    if (!def) throw new NotFoundException(`Unknown Meta product '${key}'.`);
    return def;
  }

  private graphBase(settings: Pick<MetaAppSettings, 'graphApiVersion'>): string {
    return `${GRAPH_HOST}/${settings.graphApiVersion}`;
  }

  // ------------------------------------------------------------------ customer cards

  /** One entry per product — only what the customer may see (never admin credentials or app configuration). */
  async listForOrganization(organizationId: string) {
    const featureOn = this.metaConfig.isFeatureEnabled();
    const [adminViews, connections, selectedCounts] = await Promise.all([
      this.metaConfig.listAdminViews(),
      this.connectionModel.find({ organizationId }),
      this.assetModel.aggregate<{ _id: string; n: number }>([{ $match: { organizationId, selected: true } }, { $group: { _id: '$productKey', n: { $sum: 1 } } }]),
    ]);
    const connByKey = new Map(connections.map((c) => [c.productKey, c]));
    const countByKey = new Map(selectedCounts.map((r) => [r._id, r.n]));
    const visible = adminViews.filter((v) => v.enabled && v.missing.length === 0);

    const cards = META_PRODUCTS.map((def) => {
      const view = adminViews.find((v) => v.productKey === def.key)!;
      const conn = connByKey.get(def.key);
      const usable = featureOn && view.enabled && view.missing.length === 0;
      const connected = conn && conn.connectionStatus !== 'disconnected';
      let state: MetaCardState;
      let message: string | undefined;
      let missing: string[] = [];
      if (!featureOn) {
        state = 'unavailable';
        message = 'Meta integrations are temporarily unavailable.';
      } else if (connected) {
        missing = missingScopes(view.scopes, conn.grantedScopes);
        const expired = conn.tokenExpiry && conn.tokenExpiry.getTime() <= Date.now();
        if (conn.connectionStatus === 'needs_reauth' || conn.connectionStatus === 'failed') state = 'needs_reauth';
        else if (conn.connectionStatus === 'expired' || expired) state = 'expired';
        else if (missing.length) state = 'permission_missing';
        else if (conn.connectionStatus === 'pending_selection') state = 'pending_selection';
        else state = 'connected';
        if (state === 'needs_reauth') message = conn.statusReason ?? 'Meta needs you to reconnect.';
        if (state === 'expired') message = 'The Meta authorization has expired. Reconnect to continue.';
        if (state === 'permission_missing') message = 'Some permissions were not granted. Reconnect and approve them.';
        if (!usable && state === 'connected') message = 'This service is temporarily unavailable.';
      } else if (!usable) {
        state = view.configStatus === 'not_configured' || view.configStatus === 'incomplete' ? 'not_configured' : 'unavailable';
        message = state === 'not_configured' ? 'Meta integration is currently being configured by your administrator.' : 'This service is temporarily unavailable.';
      } else {
        state = 'available';
      }
      return {
        productKey: def.key,
        label: def.label,
        description: def.description,
        // Hidden entirely when the admin has not enabled it AND nothing is connected — see below.
        state,
        message,
        accountName: connected ? conn.accountName ?? conn.businessName : undefined,
        businessName: connected ? conn.businessName : undefined,
        selectedAssets: countByKey.get(def.key) ?? 0,
        tokenExpiry: connected ? conn.tokenExpiry : undefined,
        connectedAt: connected ? conn.connectedAt : undefined,
        lastSyncedAt: connected ? conn.lastSyncedAt : undefined,
        missingPermissions: missing,
        canConnect: usable && state === 'available',
        canReconnect: usable && ['expired', 'needs_reauth', 'permission_missing'].includes(state),
        canManage: ['connected', 'pending_selection', 'permission_missing'].includes(state),
      };
    });
    // The customer sees only services the admin enabled, plus any they already connected (so they can still disconnect).
    const visibleKeys = new Set(visible.map((v) => v.productKey));
    return {
      configured: visible.length > 0,
      message: visible.length === 0 ? 'Meta integration is currently being configured by your administrator.' : undefined,
      products: cards.filter((c) => visibleKeys.has(c.productKey) || ['connected', 'pending_selection', 'expired', 'needs_reauth', 'permission_missing'].includes(c.state)),
    };
  }

  // ------------------------------------------------------------------ OAuth

  async buildAuthorizeUrl(userId: string, organizationId: string, productKey: string): Promise<string> {
    const def = this.requireDef(productKey);
    if (!organizationId) throw new BadRequestException('Your account is not attached to an organization.');
    const settings = await this.metaConfig.findUsable(productKey);
    if (!settings) {
      throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'Meta integration is currently being configured by your administrator.' });
    }
    const state = randomBytes(32).toString('base64url');
    await this.stateModel.create({
      stateHash: hashState(state),
      userId,
      organizationId,
      productKey,
      redirectUri: settings.redirectUri,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const existing = await this.connectionModel.findOne({ organizationId, productKey, connectionStatus: { $ne: 'disconnected' } });
    const params = new URLSearchParams({ client_id: settings.appId, redirect_uri: settings.redirectUri, state, response_type: 'code' });
    if (def.flow === 'threads') {
      params.set('scope', settings.scopes.join(','));
      return `https://threads.net/oauth/authorize?${params.toString()}`;
    }
    if (settings.loginConfigId) {
      // Facebook Login for Business / WhatsApp Embedded Signup: the configuration carries the permissions and assets.
      params.set('config_id', settings.loginConfigId);
      params.set('override_default_response_type', 'true');
      if (def.flow === 'whatsapp_embedded') {
        params.set('extras', JSON.stringify({ setup: {}, featureType: '', sessionInfoVersion: '3' }));
      }
    } else {
      params.set('scope', settings.scopes.join(','));
    }
    // Reconnecting re-asks for permissions the customer previously declined.
    if (existing && existing.connectionStatus !== 'connected') params.set('auth_type', 'rerequest');
    return `https://www.facebook.com/${settings.graphApiVersion}/dialog/oauth?${params.toString()}`;
  }

  /** Consumes the single-use state. The organization and user come from the stored row, never from the callback request. */
  async consumeState(state: string): Promise<MetaOAuthStateDocument> {
    if (!state || state.length < 20 || state.length > 200) throw new BadRequestException('Invalid OAuth state.');
    const found = await this.stateModel.findOneAndDelete({ stateHash: hashState(state) });
    if (!found || found.expiresAt.getTime() < Date.now()) throw new BadRequestException('OAuth state is invalid or has expired.');
    return found;
  }

  async handleCallback(code: string, state: string): Promise<{ productKey: MetaProductKey; organizationId: string }> {
    const saved = await this.consumeState(state);
    // A state minted for the Embedded Signup popup is completed by the SPA (POST meta/whatsapp/signup/complete), never here.
    if (saved.flow === 'embedded_signup') throw new BadRequestException('OAuth state is invalid or has expired.');
    const def = this.requireDef(saved.productKey);
    const settings = await this.metaConfig.findUsable(saved.productKey);
    if (!settings) throw new BadRequestException('This Meta service is no longer available.');

    const { accessToken, expiresAt } = await this.exchangeCode(def, settings, code, saved.redirectUri);
    const identity = await this.fetchIdentity(def, settings, accessToken);
    const assets = await this.discoverAssets(def, settings, accessToken, identity);
    await this.saveConnection(def, settings, saved, accessToken, expiresAt, identity, assets);
    return { productKey: def.key, organizationId: saved.organizationId };
  }

  /** Writes (or refreshes) the organization's connection row, then its discovered assets. Shared by both authorization flows. */
  private async saveConnection(
    def: MetaProductDefinition,
    settings: MetaAppSettings,
    saved: { organizationId: string; userId: string },
    accessToken: string,
    expiresAt: Date | undefined,
    identity: { userId: string; name: string; businessId?: string; businessName?: string; scopes: string[] },
    assets: DiscoveredAsset[],
  ): Promise<MetaOrganizationConnectionDocument> {
    const conn = await this.connectionModel.findOneAndUpdate(
      { organizationId: saved.organizationId, productKey: def.key },
      {
        $set: {
          organizationId: saved.organizationId,
          productKey: def.key,
          connectedByUserId: saved.userId,
          metaAppConfigurationId: new Types.ObjectId(settings.configId),
          metaUserId: identity.userId,
          accountName: identity.name,
          businessName: identity.businessName ?? identity.name,
          businessId: identity.businessId,
          grantedScopes: identity.scopes,
          encryptedAccessToken: this.encryption.encrypt(accessToken),
          tokenExpiry: expiresAt,
          lastSyncedAt: new Date(),
        },
        $unset: { disconnectedAt: 1, statusReason: 1 },
        $setOnInsert: { connectionStatus: 'pending_selection' },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    // Reconnecting a connection that already had a selection keeps working; a fresh one waits for the customer's choice.
    await this.connectionModel.updateOne(
      { _id: conn._id },
      { $set: { connectionStatus: (await this.assetModel.exists({ connectionId: conn._id, selected: true })) ? 'connected' : 'pending_selection' } },
    );
    await this.syncAssets(conn, saved.organizationId, def, assets);
    await this.logAudit(saved.userId, saved.organizationId, 'meta.connection.authorized', def.key);
    return conn;
  }

  // ------------------------------------------------------------------ WhatsApp Embedded Signup (Facebook JS SDK, v4)

  /**
   * What the SPA needs to launch Embedded Signup: the public app id and Login-for-Business configuration id (neither is
   * a secret — Meta's SDK takes both in the browser), the graph version and a single-use state bound to this user and
   * organization. The App Secret never leaves the server.
   */
  async buildSignupConfig(userId: string, organizationId: string) {
    if (!organizationId) throw new BadRequestException('Your account is not attached to an organization.');
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings || !settings.loginConfigId) {
      throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'Meta integration is currently being configured by your administrator.' });
    }
    const state = randomBytes(32).toString('base64url');
    await this.stateModel.create({
      stateHash: hashState(state),
      userId,
      organizationId,
      productKey: 'whatsapp',
      redirectUri: 'embedded_signup',
      flow: 'embedded_signup',
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    return { appId: settings.appId, configurationId: settings.loginConfigId, graphApiVersion: settings.graphApiVersion, state };
  }

  /**
   * Completes Embedded Signup. The browser reports the WABA / phone number ids from the popup's session event and the
   * exchangeable code from the FB.login callback; neither is trusted. The code is exchanged server-side (no redirect_uri,
   * per Meta), and every id the browser claims must be one the resulting token can actually reach.
   */
  async completeEmbeddedSignup(
    userId: string,
    organizationId: string,
    input: { state: string; code: string; wabaId?: string; phoneNumberId?: string; businessId?: string; flowType?: string },
  ): Promise<{ productKey: MetaProductKey; connectionStatus: string; wabaId?: string; phoneNumberId?: string; warnings: string[] }> {
    const saved = await this.consumeState(input.state);
    if (saved.flow !== 'embedded_signup' || saved.userId !== userId || saved.organizationId !== organizationId || saved.productKey !== 'whatsapp') {
      throw new BadRequestException('OAuth state is invalid or has expired.');
    }
    const def = this.requireDef('whatsapp');
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException('This Meta service is no longer available.');
    const warnings: string[] = [];
    const base = this.graphBase(settings);

    // Business token for this customer's WABA. Documented Embedded Signup exchange: client id + secret + code, no redirect_uri.
    const token = await this.graph.get<{ access_token?: string; expires_in?: number }>(`${base}/oauth/access_token`, {
      client_id: settings.appId,
      client_secret: settings.appSecret,
      code: input.code,
    });
    if (!token.access_token) throw new BadRequestException('Meta did not return an access token.');
    const accessToken = token.access_token;
    const expiresAt = token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined;

    const identity = await this.fetchIdentity(def, settings, accessToken);
    const granted = identity.debug?.granular_scopes?.find((g) => g.scope === 'whatsapp_business_management')?.target_ids ?? [];
    if (input.wabaId && granted.length && !granted.includes(input.wabaId)) {
      throw new BadRequestException('The WhatsApp Business Account reported by the browser is not covered by this authorization.');
    }
    // Where Meta returns no granular scopes the reported id is still proven by reading it with the new token (fails otherwise).
    const wabaIds = granted.length ? granted : input.wabaId ? [input.wabaId] : [];
    if (!wabaIds.length) throw new BadRequestException('Meta did not report a WhatsApp Business Account for this signup. Please try again.');
    const discoveryIdentity = { ...identity, debug: { ...(identity.debug ?? {}), granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: wabaIds }] } };
    const assets = await this.discoverAssets(def, settings, accessToken, discoveryIdentity);
    if (input.phoneNumberId && !assets.some((a) => a.assetType === 'phone_number' && a.assetId === input.phoneNumberId)) {
      throw new BadRequestException('The phone number reported by the browser does not belong to this authorization.');
    }

    const conn = await this.saveConnection(def, settings, saved, accessToken, expiresAt, identity, assets);
    const phoneNumberId = input.phoneNumberId ?? assets.filter((a) => a.assetType === 'phone_number').map((a) => a.assetId)[0];
    const wabaId = assets.find((a) => a.assetType === 'phone_number' && a.assetId === phoneNumberId)?.parentAssetId ?? wabaIds[0];

    // Register a Cloud API number. A number moved over from the WhatsApp Business app (coexistence) is already live: skip.
    if (phoneNumberId && input.flowType !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
      const pin = String(randomInt(100000, 1000000));
      try {
        await this.graph.post(`${base}/${phoneNumberId}/register`, { messaging_product: 'whatsapp', pin }, accessToken);
        await this.assetModel.updateOne({ organizationId, productKey: 'whatsapp', assetType: 'phone_number', assetId: phoneNumberId }, { $set: { encryptedPin: this.encryption.encrypt(pin) } });
      } catch (err) {
        warnings.push('The phone number could not be registered with the WhatsApp Cloud API yet.');
        this.logger.warn(`WhatsApp phone registration failed: ${(err as Error).message.slice(0, 160)}`);
      }
    }

    let connectionStatus = 'pending_selection';
    if (phoneNumberId) {
      try {
        await this.selectAssets(organizationId, userId, 'whatsapp', [phoneNumberId]);
        connectionStatus = 'connected';
      } catch (err) {
        if (err instanceof ConflictException) throw err;
        this.logger.warn(`WhatsApp auto-selection failed: ${(err as Error).message.slice(0, 160)}`);
        warnings.push('The number was authorized but could not be activated automatically — choose it under Manage.');
      }
    }
    await this.logAudit(userId, organizationId, 'meta.whatsapp.signup.completed', 'whatsapp', { registered: !warnings.length });
    return { productKey: 'whatsapp', connectionStatus, wabaId, phoneNumberId, warnings };
  }

  private async exchangeCode(
    def: MetaProductDefinition,
    settings: MetaAppSettings,
    code: string,
    redirectUri: string,
  ): Promise<{ accessToken: string; expiresAt?: Date }> {
    if (def.flow === 'threads') {
      const short = await this.graph.post<{ access_token?: string }>(
        `${THREADS_HOST}/oauth/access_token`,
        new URLSearchParams({ client_id: settings.appId, client_secret: settings.appSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code }),
      );
      if (!short.access_token) throw new BadRequestException('Threads did not return an access token.');
      const long = await this.graph.get<{ access_token?: string; expires_in?: number }>(`${THREADS_HOST}/access_token`, {
        grant_type: 'th_exchange_token',
        client_secret: settings.appSecret,
        access_token: short.access_token,
      });
      return { accessToken: long.access_token ?? short.access_token, expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : undefined };
    }
    const base = this.graphBase(settings);
    const token = await this.graph.get<{ access_token?: string; expires_in?: number }>(`${base}/oauth/access_token`, {
      client_id: settings.appId,
      client_secret: settings.appSecret,
      redirect_uri: redirectUri,
      code,
    });
    if (!token.access_token) throw new BadRequestException('Meta did not return an access token.');
    // Business-login (config_id) tokens are already long-lived; plain Facebook Login tokens are exchanged for a ~60 day one.
    if (def.flow === 'whatsapp_embedded' || settings.loginConfigId) {
      return { accessToken: token.access_token, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined };
    }
    const long = await this.graph.get<{ access_token?: string; expires_in?: number }>(`${base}/oauth/access_token`, {
      grant_type: 'fb_exchange_token',
      client_id: settings.appId,
      client_secret: settings.appSecret,
      fb_exchange_token: token.access_token,
    });
    const expiresIn = long.expires_in ?? token.expires_in;
    return { accessToken: long.access_token ?? token.access_token, expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : undefined };
  }

  async fetchIdentity(def: MetaProductDefinition, settings: MetaAppSettings, accessToken: string) {
    if (def.flow === 'threads') {
      const me = await this.graph.get<{ id: string; username?: string; name?: string }>(`${THREADS_HOST}/me`, { fields: 'id,username,name' }, accessToken);
      return { userId: me.id, name: me.username ? `@${me.username}` : me.name ?? me.id, scopes: [...settings.scopes], businessId: undefined as string | undefined, businessName: undefined as string | undefined, debug: undefined as DebugTokenData | undefined };
    }
    const base = this.graphBase(settings);
    const [me, debug] = await Promise.all([
      this.graph.get<{ id: string; name?: string }>(`${base}/me`, { fields: 'id,name' }, accessToken),
      this.graph.get<{ data?: DebugTokenData }>(`${base}/debug_token`, { input_token: accessToken }, `${settings.appId}|${settings.appSecret}`),
    ]);
    const data = debug.data ?? {};
    if (data.is_valid === false) throw new BadRequestException('Meta reports that the authorization is not valid.');
    return { userId: me.id, name: me.name ?? me.id, scopes: data.scopes ?? [], businessId: undefined as string | undefined, businessName: undefined as string | undefined, debug: data };
  }

  /** Reads what this customer's own Meta user can reach for the product. Never invents or assumes an ID. */
  async discoverAssets(
    def: MetaProductDefinition,
    settings: MetaAppSettings,
    token: string,
    identity: { userId: string; debug?: DebugTokenData },
  ): Promise<DiscoveredAsset[]> {
    const base = this.graphBase(settings);
    const out: DiscoveredAsset[] = [];
    switch (def.key) {
      case 'whatsapp': {
        const wabaIds = identity.debug?.granular_scopes?.find((g) => g.scope === 'whatsapp_business_management')?.target_ids ?? [];
        for (const wabaId of wabaIds) {
          const waba = await this.graph.get<{ id: string; name?: string }>(`${base}/${wabaId}`, { fields: 'id,name' }, token);
          out.push({ assetType: 'waba', assetId: waba.id, name: waba.name ?? waba.id });
          const phones = await this.graph.get<{ data?: { id: string; display_phone_number?: string; verified_name?: string }[] }>(
            `${base}/${wabaId}/phone_numbers`,
            { fields: 'id,display_phone_number,verified_name' },
            token,
          );
          for (const p of phones.data ?? []) {
            out.push({
              assetType: 'phone_number',
              assetId: p.id,
              name: p.display_phone_number ?? p.id,
              parentAssetId: waba.id,
              details: { displayPhoneNumber: p.display_phone_number ?? '', verifiedName: p.verified_name ?? '' },
            });
          }
        }
        break;
      }
      case 'facebook_pages':
      case 'messenger':
      case 'lead_ads': {
        for (const p of await this.listPages(base, token)) out.push({ assetType: 'page', assetId: p.id, name: p.name ?? p.id, token: p.access_token, details: { category: p.category ?? '' } });
        break;
      }
      case 'instagram': {
        for (const p of await this.listPages(base, token)) {
          const ig = p.instagram_business_account;
          if (ig?.id) out.push({ assetType: 'instagram_account', assetId: ig.id, name: ig.username ? `@${ig.username}` : ig.id, parentAssetId: p.id, token: p.access_token, details: { username: ig.username ?? '', pageName: p.name ?? '' } });
        }
        break;
      }
      case 'threads': {
        const me = await this.graph.get<{ id: string; username?: string }>(`${THREADS_HOST}/me`, { fields: 'id,username' }, token);
        out.push({ assetType: 'threads_account', assetId: me.id, name: me.username ? `@${me.username}` : me.id, details: { username: me.username ?? '' } });
        break;
      }
      case 'ads': {
        const res = await this.graph.get<{ data?: { id: string; account_id?: string; name?: string; account_status?: number }[] }>(`${base}/me/adaccounts`, { fields: 'id,account_id,name,account_status', limit: 100 }, token);
        for (const a of res.data ?? []) out.push({ assetType: 'ad_account', assetId: a.id, name: a.name ?? a.account_id ?? a.id, details: { accountId: a.account_id ?? '', accountStatus: String(a.account_status ?? '') } });
        break;
      }
      case 'catalog': {
        const biz = await this.graph.get<{ data?: { id: string; name?: string }[] }>(`${base}/me/businesses`, { fields: 'id,name', limit: 50 }, token);
        for (const b of biz.data ?? []) {
          const cats = await this.graph.get<{ data?: { id: string; name?: string }[] }>(`${base}/${b.id}/owned_product_catalogs`, { fields: 'id,name', limit: 100 }, token);
          for (const c of cats.data ?? []) out.push({ assetType: 'catalog', assetId: c.id, name: c.name ?? c.id, parentAssetId: b.id, details: { businessName: b.name ?? '' } });
        }
        break;
      }
    }
    return out;
  }

  private async listPages(base: string, token: string) {
    const res = await this.graph.get<{ data?: { id: string; name?: string; category?: string; access_token?: string; instagram_business_account?: { id: string; username?: string } }[] }>(
      `${base}/me/accounts`,
      { fields: 'id,name,category,access_token,instagram_business_account{id,username}', limit: 100 },
      token,
    );
    return res.data ?? [];
  }

  /** Upserts discovered assets, keeps the customer's earlier selections that still exist, drops ones Meta no longer returns. */
  private async syncAssets(conn: MetaOrganizationConnectionDocument, organizationId: string, def: MetaProductDefinition, found: DiscoveredAsset[]) {
    const keep = new Set<string>();
    for (const a of found) {
      keep.add(`${a.assetType}:${a.assetId}`);
      await this.assetModel.updateOne(
        { organizationId, productKey: def.key, assetType: a.assetType, assetId: a.assetId },
        {
          $set: {
            connectionId: conn._id,
            name: a.name,
            parentAssetId: a.parentAssetId,
            details: a.details,
            ...(a.token ? { encryptedAccessToken: this.encryption.encrypt(a.token) } : {}),
          },
          $setOnInsert: { selected: false },
        },
        { upsert: true },
      );
    }
    const existing = await this.assetModel.find({ organizationId, productKey: def.key }, { assetType: 1, assetId: 1 });
    const stale = existing.filter((e) => !keep.has(`${e.assetType}:${e.assetId}`)).map((e) => e._id);
    if (stale.length) await this.assetModel.deleteMany({ _id: { $in: stale } });
  }

  // ------------------------------------------------------------------ assets

  async listAssets(organizationId: string, productKey: string) {
    this.requireDef(productKey);
    const conn = await this.requireConnection(organizationId, productKey);
    const assets = await this.assetModel.find({ organizationId, productKey, connectionId: conn._id }, { encryptedAccessToken: 0 }).sort({ assetType: 1, name: 1 });
    return assets.map((a) => ({ assetId: a.assetId, assetType: a.assetType, name: a.name, parentAssetId: a.parentAssetId, details: a.details, selected: a.selected }));
  }

  /** Selects exactly these assets (by their Meta ids) from the ones this organization's own authorization discovered. */
  async selectAssets(organizationId: string, userId: string, productKey: string, assetIds: string[]) {
    const def = this.requireDef(productKey);
    const conn = await this.requireConnection(organizationId, productKey);
    const all = await this.assetModel.find({ organizationId, productKey, connectionId: conn._id });
    const wanted = new Set(assetIds);
    const chosen = all.filter((a) => wanted.has(a.assetId));
    if (chosen.length !== wanted.size) throw new BadRequestException('One or more selected assets are not available on this connection.');
    // A phone number only works with its WhatsApp Business Account.
    for (const a of chosen.filter((c) => c.assetType === 'phone_number' && c.parentAssetId)) {
      const parent = all.find((x) => x.assetType === 'waba' && x.assetId === a.parentAssetId);
      if (parent && !chosen.includes(parent)) chosen.push(parent);
    }
    if (!chosen.length) throw new BadRequestException('Select at least one asset.');
    if (!chosen.some((c) => def.assetTypes.includes(c.assetType as MetaAssetType) && (def.key !== 'whatsapp' || c.assetType === 'phone_number'))) {
      throw new BadRequestException(def.key === 'whatsapp' ? 'Select at least one phone number.' : 'Select at least one account.');
    }
    const chosenIds = new Set(chosen.map((c) => String(c._id)));
    const previouslySelected = all.filter((a) => a.selected && !chosenIds.has(String(a._id)));
    // Release the ones no longer wanted first so the one-owner-per-asset index never trips on a swap.
    if (previouslySelected.length) {
      await this.assetModel.updateMany({ _id: { $in: previouslySelected.map((a) => a._id) } }, { $set: { selected: false } });
      for (const a of previouslySelected) await this.unsubscribe(conn, a, def);
    }
    for (const a of chosen) {
      try {
        await this.assetModel.updateOne({ _id: a._id }, { $set: { selected: true } });
      } catch (err) {
        if ((err as { code?: number }).code === 11000) {
          throw new ConflictException(`"${a.name}" is already connected by another organization.`);
        }
        throw err;
      }
    }
    for (const a of chosen) await this.subscribe(conn, a, def);
    await this.connectionModel.updateOne({ _id: conn._id }, { $set: { connectionStatus: 'connected', connectedAt: conn.connectedAt ?? new Date(), lastSyncedAt: new Date() } });
    await this.logAudit(userId, organizationId, 'meta.assets.selected', productKey, { count: chosen.length });
    return this.listAssets(organizationId, productKey);
  }

  // ------------------------------------------------------------------ webhook subscriptions

  private subscribableFields(def: MetaProductDefinition, assetType: string): string[] | null {
    if (assetType === 'waba' && def.webhookObject === 'whatsapp_business_account') return [...def.webhookFields];
    if ((assetType === 'page' || assetType === 'instagram_account') && def.webhookObject && def.webhookFields.length) return [...def.webhookFields];
    return null;
  }

  private async subscribe(conn: MetaOrganizationConnectionDocument, asset: MetaBusinessAssetDocument, def: MetaProductDefinition) {
    const fields = this.subscribableFields(def, asset.assetType);
    if (!fields) return;
    const settings = await this.metaConfig.findById(String(conn.metaAppConfigurationId ?? ''))
      .catch(() => null) ?? (await this.metaConfig.findUsable(def.key));
    if (!settings) return;
    // Page webhooks subscribe with the Page token; an Instagram account subscribes through its linked Page.
    const target = asset.assetType === 'instagram_account' ? asset.parentAssetId ?? asset.assetId : asset.assetId;
    const token = asset.encryptedAccessToken ? this.encryption.decrypt(asset.encryptedAccessToken) : this.userToken(conn);
    try {
      const body = asset.assetType === 'waba' ? {} : { subscribed_fields: fields.join(',') };
      await this.graph.post(`${this.graphBase(settings)}/${target}/subscribed_apps`, body, token);
      await this.upsertSubscription(conn.organizationId, def.key, asset, fields, 'active');
    } catch (err) {
      // Selecting the asset still stands; the failure is recorded so the customer/admin can see and retry it.
      await this.upsertSubscription(conn.organizationId, def.key, asset, fields, 'failed', (err as Error).message);
      this.logger.warn(`Meta webhook subscription failed for ${def.key}/${asset.assetType}`);
    }
  }

  private async unsubscribe(conn: MetaOrganizationConnectionDocument, asset: MetaBusinessAssetDocument, def: MetaProductDefinition) {
    if (!this.subscribableFields(def, asset.assetType)) return;
    const settings = await this.metaConfig.findById(String(conn.metaAppConfigurationId ?? '')).catch(() => null) ?? (await this.metaConfig.findUsable(def.key));
    const target = asset.assetType === 'instagram_account' ? asset.parentAssetId ?? asset.assetId : asset.assetId;
    const token = asset.encryptedAccessToken ? this.encryption.decrypt(asset.encryptedAccessToken) : this.userToken(conn);
    if (settings) await this.graph.delete(`${this.graphBase(settings)}/${target}/subscribed_apps`, token).catch(() => undefined);
    await this.subscriptionModel.updateOne({ organizationId: conn.organizationId, productKey: def.key, assetType: asset.assetType, assetId: asset.assetId }, { $set: { status: 'removed' } });
  }

  private async upsertSubscription(organizationId: string, productKey: string, asset: MetaBusinessAssetDocument, fields: string[], status: 'active' | 'failed', error?: string) {
    await this.subscriptionModel.updateOne(
      { organizationId, productKey, assetType: asset.assetType, assetId: asset.assetId },
      { $set: { fields, status, lastError: error ? error.slice(0, 300) : undefined, ...(status === 'active' ? { subscribedAt: new Date() } : {}) } },
      { upsert: true },
    );
  }

  // ------------------------------------------------------------------ disconnect / token access

  async disconnect(organizationId: string, userId: string, productKey: string) {
    const def = this.requireDef(productKey);
    const conn = await this.connectionModel.findOne({ organizationId, productKey });
    if (!conn || conn.connectionStatus === 'disconnected') throw new NotFoundException('This service is not connected.');
    const selected = await this.assetModel.find({ organizationId, productKey, selected: true });
    for (const a of selected) await this.unsubscribe(conn, a, def);
    // Revoke at Meta only when no other connection of this organization still relies on the same Meta user's grant.
    const sharing = await this.connectionModel.countDocuments({
      organizationId,
      metaUserId: conn.metaUserId,
      productKey: { $ne: productKey },
      connectionStatus: { $ne: 'disconnected' },
    });
    if (conn.encryptedAccessToken && conn.metaUserId && sharing === 0 && def.flow !== 'threads') {
      const settings = await this.metaConfig.findUsable(productKey);
      if (settings) await this.graph.delete(`${this.graphBase(settings)}/${conn.metaUserId}/permissions`, this.userToken(conn)).catch(() => undefined);
    }
    await this.assetModel.deleteMany({ organizationId, productKey });
    await this.connectionModel.updateOne(
      { _id: conn._id },
      { $set: { connectionStatus: 'disconnected', disconnectedAt: new Date() }, $unset: { encryptedAccessToken: 1, encryptedRefreshToken: 1, tokenExpiry: 1, statusReason: 1 } },
    );
    await this.logAudit(userId, organizationId, 'meta.connection.disconnected', productKey);
    return { disconnected: true };
  }

  private userToken(conn: MetaOrganizationConnectionDocument): string {
    if (!conn.encryptedAccessToken) throw new BadRequestException('This service is not connected.');
    return this.encryption.decrypt(conn.encryptedAccessToken);
  }

  private async requireConnection(organizationId: string, productKey: string): Promise<MetaOrganizationConnectionDocument> {
    const conn = await this.connectionModel.findOne({ organizationId, productKey, connectionStatus: { $ne: 'disconnected' } });
    if (!conn) throw new NotFoundException('This service is not connected.');
    return conn;
  }

  /**
   * A live user token for this organization's own connection (server-side use only). Expired tokens flip the
   * connection to 'expired' so the customer sees Reconnect; Threads tokens inside their refresh window are renewed.
   */
  async getLiveToken(organizationId: string, productKey: string): Promise<{ token: string; connection: MetaOrganizationConnectionDocument }> {
    const def = this.requireDef(productKey);
    const conn = await this.requireConnection(organizationId, productKey);
    if (conn.connectionStatus === 'needs_reauth' || conn.connectionStatus === 'failed') {
      throw new BadRequestException({ code: 'META_RECONNECT_REQUIRED', message: 'Meta needs you to reconnect this service.' });
    }
    if (conn.tokenExpiry && conn.tokenExpiry.getTime() <= Date.now() + EXPIRY_BUFFER_MS) {
      if (def.flow === 'threads' && conn.tokenExpiry.getTime() > Date.now()) return { token: await this.refreshThreads(conn), connection: conn };
      await this.connectionModel.updateOne({ _id: conn._id }, { $set: { connectionStatus: 'expired', statusReason: 'The Meta authorization expired.' } });
      throw new BadRequestException({ code: 'META_TOKEN_EXPIRED', message: 'The Meta authorization has expired. Reconnect this service.' });
    }
    if (def.flow === 'threads' && conn.tokenExpiry && conn.tokenExpiry.getTime() - Date.now() < THREADS_REFRESH_WINDOW_MS) {
      return { token: await this.refreshThreads(conn).catch(() => this.userToken(conn)), connection: conn };
    }
    return { token: this.userToken(conn), connection: conn };
  }

  private async refreshThreads(conn: MetaOrganizationConnectionDocument): Promise<string> {
    const current = this.userToken(conn);
    const res = await this.graph.get<{ access_token?: string; expires_in?: number }>(`${THREADS_HOST}/refresh_access_token`, { grant_type: 'th_refresh_token', access_token: current });
    if (!res.access_token) return current;
    await this.connectionModel.updateOne(
      { _id: conn._id },
      { $set: { encryptedAccessToken: this.encryption.encrypt(res.access_token), tokenExpiry: res.expires_in ? new Date(Date.now() + res.expires_in * 1000) : conn.tokenExpiry, lastSyncedAt: new Date() } },
    );
    return res.access_token;
  }

  /** Called when Meta rejects a stored token (HTTP 401 / code 190): the customer must reconnect. */
  async markNeedsReauth(connectionId: Types.ObjectId, reason: string) {
    await this.connectionModel.updateOne({ _id: connectionId }, { $set: { connectionStatus: 'needs_reauth', statusReason: reason.slice(0, 200) } });
  }

  isAuthFailure(err: unknown): boolean {
    return err instanceof MetaApiError && err.isAuthError;
  }

  private async logAudit(userId: string, organizationId: string, action: string, productKey: string, extra: Record<string, unknown> = {}) {
    await this.audit
      .log({ userId, organizationId, method: 'META', route: `/meta/${productKey}`, statusCode: 200, durationMs: 0, action, metadata: { productKey, ...extra } })
      .catch(() => undefined);
  }
}
