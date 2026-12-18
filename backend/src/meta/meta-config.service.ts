import { HttpService } from '@nestjs/axios';
import { BadGatewayException, BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import {
  GRAPH_VERSION_PATTERN,
  META_ENVIRONMENTS,
  META_PERMISSION_STATUSES,
  META_PRODUCTS,
  MetaProductDefinition,
  metaProductByKey,
  permissionStatuses,
} from './meta-products';
import {
  MetaAppConfig,
  MetaAppConfigDocument,
  MetaBusinessAsset,
  MetaBusinessAssetDocument,
  MetaOrganizationConnection,
  MetaOrganizationConnectionDocument,
  MetaWebhookEvent,
  MetaWebhookEventDocument,
} from './schemas/meta.schemas';

export const SECRET_MASK = '••••••••••••';
const EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

export interface MetaAppSettings {
  configId: string;
  def: MetaProductDefinition;
  appId: string;
  appSecret: string;
  graphApiVersion: string;
  scopes: string[];
  loginConfigId: string;
  redirectUri: string;
  enabled: boolean;
}

export interface SaveMetaConfigInput {
  appName?: string;
  appId?: string;
  appSecret?: string;
  businessPortfolioId?: string;
  redirectUri?: string;
  webhookCallbackUrl?: string;
  webhookVerifyToken?: string;
  generateVerifyToken?: boolean;
  graphApiVersion?: string;
  scopes?: string[];
  loginConfigId?: string;
  environment?: string;
  permissionReview?: Record<string, string>;
}

/**
 * Admin-side Meta configuration: one row per product in meta_app_configs, secrets encrypted with the platform
 * EncryptionService (the same one every other Haive credential uses). Nothing here is ever sent to a customer.
 */
@Injectable()
export class MetaConfigService {
  constructor(
    private config: ConfigService,
    private http: HttpService,
    private encryption: EncryptionService,
    private audit: AuditService,
    @InjectModel(MetaAppConfig.name) private configModel: Model<MetaAppConfigDocument>,
    @InjectModel(MetaOrganizationConnection.name) private connectionModel: Model<MetaOrganizationConnectionDocument>,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaWebhookEvent.name) private eventModel: Model<MetaWebhookEventDocument>,
  ) {}

  /** Rollout switch (META_INTEGRATION_ENABLED=false hides every Meta card from customers). On unless set to false. */
  isFeatureEnabled(): boolean {
    return (this.config.get<string>('META_INTEGRATION_ENABLED') ?? 'true').trim().toLowerCase() !== 'false';
  }

  private publicBase(): string {
    return (this.config.get<string>('PUBLIC_API_BASE_URL') ?? '').trim().replace(/\/+$/, '');
  }

  defaultRedirectUri(): string {
    const base = this.publicBase();
    return base ? `${base}/meta/callback` : '';
  }

  defaultWebhookUrl(): string {
    const base = this.publicBase();
    return base ? `${base}/meta/webhooks` : '';
  }

  defaultDeauthorizeUrl(): string {
    const base = this.publicBase();
    return base ? `${base}/meta/deauthorize` : '';
  }

  defaultDataDeletionUrl(): string {
    const base = this.publicBase();
    return base ? `${base}/meta/data-deletion` : '';
  }

  /** Everything that must be present before a product can be switched on. Empty = ready. */
  validate(def: MetaProductDefinition, doc: Partial<MetaAppConfig> | null | undefined): string[] {
    const missing: string[] = [];
    if (!doc?.appId?.trim()) missing.push('App ID');
    if (!doc?.appSecretEncrypted) missing.push('App Secret');
    const redirect = (doc?.redirectUri || this.defaultRedirectUri()).trim();
    if (!redirect) missing.push('OAuth Redirect URI');
    else if (!this.isAcceptableUrl(redirect)) missing.push('OAuth Redirect URI (must be a valid https URL)');
    if (!GRAPH_VERSION_PATTERN.test(doc?.graphApiVersion ?? '')) missing.push('Graph API Version');
    if (!(doc?.scopes?.length ?? 0)) missing.push('Permissions');
    if (def.flow === 'whatsapp_embedded' && !doc?.loginConfigId?.trim()) missing.push('Embedded Signup Configuration ID');
    if (def.webhookObject) {
      if (!doc?.webhookVerifyTokenEncrypted) missing.push('Webhook Verify Token');
      const hook = (doc?.webhookCallbackUrl || this.defaultWebhookUrl()).trim();
      if (!hook) missing.push('Webhook Callback URL');
      else if (!this.isAcceptableUrl(hook)) missing.push('Webhook Callback URL (must be a valid https URL)');
    }
    return missing;
  }

  private isAcceptableUrl(value: string): boolean {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:') return true;
      // http only for local development.
      return this.config.get<string>('nodeEnv') !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    } catch {
      return false;
    }
  }

  private requireDef(key: string): MetaProductDefinition {
    const def = metaProductByKey(key);
    if (!def) throw new NotFoundException(`Unknown Meta product '${key}'.`);
    return def;
  }

  /** Decrypted settings for server-side use — null unless the product is enabled AND fully configured. */
  async findUsable(productKey: string): Promise<MetaAppSettings | null> {
    const def = metaProductByKey(productKey);
    if (!def || !this.isFeatureEnabled()) return null;
    const doc = await this.configModel.findOne({ productKey });
    if (!doc?.enabled || this.validate(def, doc).length) return null;
    return this.toSettings(def, doc);
  }

  toSettings(def: MetaProductDefinition, doc: MetaAppConfigDocument): MetaAppSettings {
    return {
      configId: String(doc._id),
      def,
      appId: doc.appId,
      appSecret: this.encryption.decrypt(doc.appSecretEncrypted!),
      graphApiVersion: doc.graphApiVersion,
      scopes: doc.scopes,
      loginConfigId: doc.loginConfigId,
      redirectUri: (doc.redirectUri || this.defaultRedirectUri()).trim(),
      enabled: doc.enabled,
    };
  }

  /** Decrypted settings by Mongo id, regardless of enabled — for exchanging/refreshing a token an earlier connect already issued. */
  async findById(id: string): Promise<MetaAppSettings | null> {
    const doc = await this.configModel.findById(id);
    const def = doc ? metaProductByKey(doc.productKey) : undefined;
    if (!doc || !def || !doc.appSecretEncrypted) return null;
    return this.toSettings(def, doc);
  }

  /** Every saved verify token (decrypted) — used only to answer Meta's webhook handshake. */
  async allVerifyTokens(): Promise<string[]> {
    const docs = await this.configModel.find({ webhookVerifyTokenEncrypted: { $exists: true } }, { webhookVerifyTokenEncrypted: 1 });
    return docs.map((d) => this.encryption.decrypt(d.webhookVerifyTokenEncrypted!));
  }

  /** Every distinct app secret (decrypted) — used only to check an incoming webhook's signature. */
  async allAppSecrets(): Promise<string[]> {
    const docs = await this.configModel.find({ appSecretEncrypted: { $exists: true } }, { appSecretEncrypted: 1 });
    return [...new Set(docs.map((d) => this.encryption.decrypt(d.appSecretEncrypted!)))];
  }

  /** Every saved app secret (decrypted) with the config row it belongs to — used only to verify Meta's signed_request. */
  async allAppSecretsWithConfigIds(): Promise<{ configId: string; secret: string }[]> {
    const docs = await this.configModel.find({ appSecretEncrypted: { $exists: true } }, { appSecretEncrypted: 1 });
    return docs.map((d) => ({ configId: String(d._id), secret: this.encryption.decrypt(d.appSecretEncrypted!) }));
  }

  // ------------------------------------------------------------------ admin views

  private toAdminView(def: MetaProductDefinition, doc: MetaAppConfigDocument | null) {
    const missing = this.validate(def, doc);
    const scopes = doc?.scopes?.length ? doc.scopes : [...def.scopes];
    const configStatus = !doc?.appId ? 'not_configured' : missing.length ? 'incomplete' : doc.enabled ? 'enabled' : 'ready';
    return {
      productKey: def.key,
      label: def.label,
      description: def.description,
      flow: def.flow,
      appGroup: def.appGroup,
      requiresWebhook: !!def.webhookObject,
      requiresLoginConfig: def.flow === 'whatsapp_embedded',
      appName: doc?.appName ?? '',
      appId: doc?.appId ?? '',
      appSecretConfigured: !!doc?.appSecretEncrypted,
      appSecretMasked: doc?.appSecretEncrypted ? SECRET_MASK : '',
      businessPortfolioId: doc?.businessPortfolioId ?? '',
      redirectUri: doc?.redirectUri ?? '',
      effectiveRedirectUri: (doc?.redirectUri || this.defaultRedirectUri()).trim(),
      webhookCallbackUrl: doc?.webhookCallbackUrl ?? '',
      effectiveWebhookCallbackUrl: (doc?.webhookCallbackUrl || this.defaultWebhookUrl()).trim(),
      effectiveDeauthorizeUrl: this.defaultDeauthorizeUrl(),
      effectiveDataDeletionUrl: this.defaultDataDeletionUrl(),
      publicApiBaseConfigured: !!this.publicBase(),
      webhookVerifyTokenConfigured: !!doc?.webhookVerifyTokenEncrypted,
      webhookVerifyTokenMasked: doc?.webhookVerifyTokenEncrypted ? SECRET_MASK : '',
      graphApiVersion: doc?.graphApiVersion ?? 'v21.0',
      scopes,
      defaultScopes: [...def.scopes],
      loginConfigId: doc?.loginConfigId ?? '',
      enabled: !!doc?.enabled,
      environment: doc?.environment ?? 'development',
      permissions: permissionStatuses(def, doc?.permissionReview, scopes),
      configStatus,
      missing,
      updatedAt: (doc as unknown as { updatedAt?: Date } | null)?.updatedAt ?? null,
    };
  }

  async listAdminViews() {
    const docs = await this.configModel.find();
    const byKey = new Map(docs.map((d) => [d.productKey, d]));
    return META_PRODUCTS.map((def) => this.toAdminView(def, byKey.get(def.key) ?? null));
  }

  async getAdminView(productKey: string) {
    const def = this.requireDef(productKey);
    return this.toAdminView(def, await this.configModel.findOne({ productKey }));
  }

  async save(productKey: string, input: SaveMetaConfigInput, adminId?: string) {
    const def = this.requireDef(productKey);
    const existing = await this.configModel.findOne({ productKey });
    const set: Partial<MetaAppConfig> = { productKey, updatedBy: adminId };
    const text = (v: string | undefined) => v?.trim();

    if (input.appName !== undefined) set.appName = text(input.appName) ?? '';
    if (input.appId !== undefined) {
      const appId = text(input.appId) ?? '';
      if (appId && !/^\d{5,25}$/.test(appId)) throw new BadRequestException('Meta App ID is a number (Meta dashboard → App settings → Basic).');
      set.appId = appId;
    }
    if (input.appSecret?.trim()) set.appSecretEncrypted = this.encryption.encrypt(input.appSecret.trim());
    if (input.businessPortfolioId !== undefined) set.businessPortfolioId = text(input.businessPortfolioId) ?? '';
    if (input.redirectUri !== undefined) set.redirectUri = this.cleanUrl(input.redirectUri, 'OAuth Redirect URI');
    if (input.webhookCallbackUrl !== undefined) set.webhookCallbackUrl = this.cleanUrl(input.webhookCallbackUrl, 'Webhook Callback URL');
    if (input.graphApiVersion !== undefined) {
      const v = text(input.graphApiVersion) ?? '';
      if (!GRAPH_VERSION_PATTERN.test(v)) throw new BadRequestException('Graph API Version must look like v21.0.');
      set.graphApiVersion = v;
    }
    if (input.loginConfigId !== undefined) set.loginConfigId = text(input.loginConfigId) ?? '';
    if (input.environment !== undefined) {
      if (!(META_ENVIRONMENTS as readonly string[]).includes(input.environment)) throw new BadRequestException('Environment must be development or production.');
      set.environment = input.environment as 'development' | 'production';
    }
    if (input.scopes !== undefined) {
      const scopes = [...new Set(input.scopes.map((s) => s.trim()).filter(Boolean))];
      if (scopes.some((s) => !/^[a-z0-9_]+$/i.test(s))) throw new BadRequestException('Permissions may only contain letters, digits and underscores.');
      set.scopes = scopes;
    } else if (!existing?.scopes?.length) {
      set.scopes = [...def.scopes];
    }
    if (input.permissionReview) {
      const clean: Record<string, string> = {};
      for (const [scope, status] of Object.entries(input.permissionReview)) {
        if (!/^[a-z0-9_]+$/i.test(scope) || !(META_PERMISSION_STATUSES as readonly string[]).includes(status)) {
          throw new BadRequestException(`Invalid permission review entry for '${scope}'.`);
        }
        clean[scope] = status;
      }
      set.permissionReview = clean;
    }
    let generatedVerifyToken: string | undefined;
    if (input.webhookVerifyToken?.trim()) {
      set.webhookVerifyTokenEncrypted = this.encryption.encrypt(input.webhookVerifyToken.trim());
    } else if (input.generateVerifyToken) {
      generatedVerifyToken = randomBytes(24).toString('base64url');
      set.webhookVerifyTokenEncrypted = this.encryption.encrypt(generatedVerifyToken);
    }

    const saved = await this.configModel.findOneAndUpdate({ productKey }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true });
    // A product whose config no longer validates cannot stay switched on.
    if (saved.enabled && this.validate(def, saved).length) await this.configModel.updateOne({ productKey }, { $set: { enabled: false } });
    await this.auditChange(adminId, 'meta.config.saved', productKey);
    // The verify token is shown exactly once, here, so the admin can paste it into the Meta dashboard.
    return { ...(await this.getAdminView(productKey)), generatedVerifyToken };
  }

  async setEnabled(productKey: string, enabled: boolean, adminId?: string) {
    const def = this.requireDef(productKey);
    const doc = await this.configModel.findOne({ productKey });
    if (enabled) {
      const missing = this.validate(def, doc);
      if (!doc || missing.length) {
        throw new BadRequestException({ code: 'META_CONFIG_INCOMPLETE', message: `Cannot enable ${def.label} yet. Missing: ${missing.join(', ')}.`, missing });
      }
    } else if (!doc) {
      return this.getAdminView(productKey);
    }
    await this.configModel.updateOne({ productKey }, { $set: { enabled } });
    await this.auditChange(adminId, enabled ? 'meta.config.enabled' : 'meta.config.disabled', productKey);
    return this.getAdminView(productKey);
  }

  /** Asks Meta whether the saved App ID + Secret pair is accepted (client_credentials grant). Reports the result only. */
  async verifyCredentials(productKey: string): Promise<{ ok: boolean; message: string }> {
    const def = this.requireDef(productKey);
    const doc = await this.configModel.findOne({ productKey });
    if (!doc?.appId || !doc.appSecretEncrypted) return { ok: false, message: 'Save the App ID and App Secret first.' };
    const secret = this.encryption.decrypt(doc.appSecretEncrypted);
    const host = def.flow === 'threads' ? 'https://graph.threads.net' : `https://graph.facebook.com/${doc.graphApiVersion}`;
    try {
      await firstValueFrom(
        this.http.get(`${host}/oauth/access_token`, { params: { client_id: doc.appId, client_secret: secret, grant_type: 'client_credentials' } }),
      );
      return { ok: true, message: 'Meta accepted the App ID and App Secret.' };
    } catch (err) {
      const status = (err as { response?: { status?: number; data?: { error?: { message?: string } } } }).response;
      if (!status) throw new BadGatewayException('Could not reach Meta to verify the credentials.');
      return { ok: false, message: status.data?.error?.message ?? `Meta rejected the credentials (HTTP ${status.status}).` };
    }
  }

  private cleanUrl(value: string, label: string): string {
    const v = value.trim();
    if (v && !this.isAcceptableUrl(v)) throw new BadRequestException(`${label} must be a valid https URL.`);
    return v;
  }

  private async auditChange(adminId: string | undefined, action: string, productKey: string) {
    // Never includes any credential — only who changed which product.
    await this.audit
      .log({ userId: adminId ?? 'platform-admin', method: 'ADMIN', route: `/meta/admin/${productKey}`, statusCode: 200, durationMs: 0, action, metadata: { productKey } })
      .catch(() => undefined);
  }

  // ------------------------------------------------------------------ dashboard (real data only)

  async dashboard() {
    const products = await this.listAdminViews();
    const now = new Date();
    const soon = new Date(now.getTime() + EXPIRY_WARNING_MS);
    const [byProduct, connectedOrgs, failed, expiring, lastSync, lastEvent, accounts] = await Promise.all([
      this.connectionModel.aggregate<{ _id: string; orgs: number }>([
        { $match: { connectionStatus: { $in: ['connected', 'pending_selection'] } } },
        { $group: { _id: '$productKey', orgs: { $sum: 1 } } },
      ]),
      this.connectionModel.distinct('organizationId', { connectionStatus: 'connected' }),
      this.connectionModel.countDocuments({ connectionStatus: { $in: ['failed', 'needs_reauth', 'expired'] } }),
      this.connectionModel.countDocuments({ connectionStatus: 'connected', tokenExpiry: { $gt: now, $lte: soon } }),
      this.connectionModel.findOne({ lastSyncedAt: { $exists: true } }, { lastSyncedAt: 1 }).sort({ lastSyncedAt: -1 }),
      this.eventModel.findOne({ status: 'processed' }, { receivedAt: 1 }).sort({ receivedAt: -1 }),
      this.assetModel.countDocuments({ selected: true }),
    ]);
    const orgsByProduct = new Map(byProduct.map((r) => [r._id, r.orgs]));
    return {
      featureEnabled: this.isFeatureEnabled(),
      totals: {
        productsEnabled: products.filter((p) => p.enabled).length,
        productsConfigured: products.filter((p) => p.configStatus !== 'not_configured').length,
        connectedOrganizations: connectedOrgs.length,
        connectedAccounts: accounts,
        failedConnections: failed,
        tokenExpiryWarnings: expiring,
        lastSuccessfulSync: lastSync?.lastSyncedAt ?? null,
        lastWebhookProcessed: lastEvent?.receivedAt ?? null,
      },
      products: products.map((p) => ({
        productKey: p.productKey,
        label: p.label,
        configStatus: p.configStatus,
        enabled: p.enabled,
        oauthConfigured: !p.missing.some((m) => /App ID|App Secret|Redirect|Graph|Embedded|Permissions/.test(m)),
        webhookConfigured: p.requiresWebhook ? !p.missing.some((m) => /Webhook/.test(m)) : null,
        permissionsNeedingReview: p.permissions.filter((x) => x.status === 'requires_review' || x.status === 'restricted' || x.status === 'revoked').length,
        permissionsApproved: p.permissions.filter((x) => x.status === 'approved').length,
        connectedOrganizations: orgsByProduct.get(p.productKey) ?? 0,
      })),
    };
  }
}
