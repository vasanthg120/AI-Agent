import { adminAxiosClient } from '@/api/adminAxiosClient';
import { axiosClient } from '@/api/axiosClient';

export type MetaProductKey = 'whatsapp' | 'facebook_pages' | 'messenger' | 'instagram' | 'threads' | 'ads' | 'lead_ads' | 'catalog';

export type MetaPermissionStatus = 'testing' | 'requires_review' | 'approved' | 'restricted' | 'revoked' | 'not_configured';

// ---------------------------------------------------------------- customer (Settings → Integrations)

export type MetaCardState =
  | 'not_configured'
  | 'available'
  | 'connected'
  | 'pending_selection'
  | 'expired'
  | 'needs_reauth'
  | 'permission_missing'
  | 'unavailable';

export interface MetaProductCard {
  productKey: MetaProductKey;
  label: string;
  description: string;
  state: MetaCardState;
  message?: string;
  accountName?: string;
  businessName?: string;
  selectedAssets: number;
  tokenExpiry?: string;
  connectedAt?: string;
  lastSyncedAt?: string;
  missingPermissions: string[];
  canConnect: boolean;
  canReconnect: boolean;
  canManage: boolean;
}

export interface MetaConnectionsOverview {
  configured: boolean;
  message?: string;
  products: MetaProductCard[];
}

export interface MetaAsset {
  assetId: string;
  assetType: string;
  name: string;
  parentAssetId?: string;
  details?: Record<string, string>;
  selected: boolean;
}

// The browser only ever sees names, ids and states. Tokens, the app secret and the webhook token stay on the server.
export const metaService = {
  async list(): Promise<MetaConnectionsOverview> {
    const { data } = await axiosClient.get<MetaConnectionsOverview>('/meta/connections');
    return data;
  },
  async connectUrl(product: MetaProductKey): Promise<string> {
    const { data } = await axiosClient.get<{ url: string }>(`/meta/connect/${product}`);
    return data.url;
  },
  async assets(product: MetaProductKey): Promise<MetaAsset[]> {
    const { data } = await axiosClient.get<MetaAsset[]>(`/meta/connections/${product}/assets`);
    return data;
  },
  async selectAssets(product: MetaProductKey, assetIds: string[]): Promise<MetaAsset[]> {
    const { data } = await axiosClient.post<MetaAsset[]>(`/meta/connections/${product}/assets`, { assetIds });
    return data;
  },
  async disconnect(product: MetaProductKey): Promise<void> {
    await axiosClient.post(`/meta/connections/${product}/disconnect`);
  },
  /** WhatsApp Embedded Signup: the public SDK settings plus a single-use state. The App Secret is never sent. */
  async signupConfig(): Promise<{ appId: string; configurationId: string; graphApiVersion: string; state: string }> {
    const { data } = await axiosClient.get<{ appId: string; configurationId: string; graphApiVersion: string; state: string }>('/meta/whatsapp/signup/config');
    return data;
  },
  async signupComplete(payload: { state: string; code: string; wabaId?: string; phoneNumberId?: string; businessId?: string; flowType?: string }): Promise<MetaSignupOutcome> {
    const { data } = await axiosClient.post<MetaSignupOutcome>('/meta/whatsapp/signup/complete', payload);
    return data;
  },
};

export interface MetaSignupOutcome {
  productKey: MetaProductKey;
  connectionStatus: string;
  wabaId?: string;
  phoneNumberId?: string;
  warnings: string[];
}

// ---------------------------------------------------------------- Super Admin (Admin → Settings)

export interface MetaAdminProduct {
  productKey: MetaProductKey;
  label: string;
  description: string;
  flow: 'facebook' | 'whatsapp_embedded' | 'threads';
  appGroup: 'facebook' | 'threads';
  /** App-level fields this product currently takes from another product of the same Meta app (entered once by the admin). */
  sharedAppFields: string[];
  sharesAppWith: MetaProductKey[];
  requiresWebhook: boolean;
  requiresLoginConfig: boolean;
  appName: string;
  appId: string;
  appSecretConfigured: boolean;
  /** Fixed mask — the saved secret is never returned. */
  appSecretMasked: string;
  businessPortfolioId: string;
  redirectUri: string;
  effectiveRedirectUri: string;
  webhookCallbackUrl: string;
  effectiveWebhookCallbackUrl: string;
  /** Meta dashboard → Deauthorize Callback URL (fixed by the backend, built from PUBLIC_API_BASE_URL). */
  effectiveDeauthorizeUrl: string;
  /** Meta dashboard → Data Deletion Request URL. */
  effectiveDataDeletionUrl: string;
  /** False when the backend has no PUBLIC_API_BASE_URL, so no default URL can be built. */
  publicApiBaseConfigured: boolean;
  webhookVerifyTokenConfigured: boolean;
  webhookVerifyTokenMasked: string;
  graphApiVersion: string;
  scopes: string[];
  defaultScopes: string[];
  loginConfigId: string;
  enabled: boolean;
  environment: 'development' | 'production';
  permissions: { scope: string; status: MetaPermissionStatus }[];
  configStatus: 'not_configured' | 'incomplete' | 'ready' | 'enabled';
  missing: string[];
  /** Present only in the response to the save that generated a verify token — shown once. */
  generatedVerifyToken?: string;
}

export interface MetaSavePayload {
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
  environment?: 'development' | 'production';
  permissionReview?: Record<string, MetaPermissionStatus>;
}

export interface MetaDashboard {
  featureEnabled: boolean;
  totals: {
    productsEnabled: number;
    productsConfigured: number;
    connectedOrganizations: number;
    connectedAccounts: number;
    failedConnections: number;
    tokenExpiryWarnings: number;
    lastSuccessfulSync: string | null;
    lastWebhookProcessed: string | null;
    /** Webhook events whose handler failed and are being retried / gave up after the maximum attempts. */
    webhookEventsFailing: number;
    webhookEventsDead: number;
  };
  products: {
    productKey: MetaProductKey;
    label: string;
    configStatus: MetaAdminProduct['configStatus'];
    enabled: boolean;
    oauthConfigured: boolean;
    webhookConfigured: boolean | null;
    permissionsNeedingReview: number;
    permissionsApproved: number;
    connectedOrganizations: number;
  }[];
}

export const metaAdminService = {
  async list(): Promise<MetaAdminProduct[]> {
    const { data } = await adminAxiosClient.get<MetaAdminProduct[]>('/meta/admin/products');
    return data;
  },
  async dashboard(): Promise<MetaDashboard> {
    const { data } = await adminAxiosClient.get<MetaDashboard>('/meta/admin/dashboard');
    return data;
  },
  async save(product: MetaProductKey, payload: MetaSavePayload): Promise<MetaAdminProduct> {
    const { data } = await adminAxiosClient.put<MetaAdminProduct>(`/meta/admin/products/${product}`, payload);
    return data;
  },
  async setEnabled(product: MetaProductKey, enabled: boolean): Promise<MetaAdminProduct> {
    const { data } = await adminAxiosClient.post<MetaAdminProduct>(`/meta/admin/products/${product}/enabled`, { enabled });
    return data;
  },
  async verify(product: MetaProductKey): Promise<{ ok: boolean; message: string }> {
    const { data } = await adminAxiosClient.post<{ ok: boolean; message: string }>(`/meta/admin/products/${product}/verify`);
    return data;
  },
};
