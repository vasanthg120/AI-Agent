/**
 * Single source of truth for every Meta product Haive can connect: which authorization flow it uses, which permissions
 * it asks for, what it discovers after sign-in and which webhook object it listens to. Controllers, services and the
 * frontend all read this (via the API) — no scope list lives anywhere else. No credentials or IDs belong here.
 */

export const META_PRODUCT_KEYS = [
  'whatsapp',
  'facebook_pages',
  'messenger',
  'instagram',
  'threads',
  'ads',
  'lead_ads',
  'catalog',
] as const;
export type MetaProductKey = (typeof META_PRODUCT_KEYS)[number];

/** facebook = Facebook Login (dialog/oauth); whatsapp_embedded = Facebook Login for Business with an Embedded Signup config_id; threads = Threads' own OAuth host. */
export type MetaAuthFlow = 'facebook' | 'whatsapp_embedded' | 'threads';

/** Asset kinds discovered after authorization. */
export type MetaAssetType = 'waba' | 'phone_number' | 'page' | 'instagram_account' | 'threads_account' | 'ad_account' | 'catalog';

export interface MetaProductDefinition {
  key: MetaProductKey;
  label: string;
  description: string;
  flow: MetaAuthFlow;
  /** Permissions requested at Connect — only what this product needs. */
  scopes: readonly string[];
  /** Permissions that need Meta App Review (or Advanced Access) before non-tester accounts can grant them. */
  reviewRequired: readonly string[];
  /** Asset types a customer selects from after authorization. */
  assetTypes: readonly MetaAssetType[];
  /** The webhook `object` this product's events arrive under. */
  webhookObject?: 'whatsapp_business_account' | 'page' | 'instagram';
  /** Fields subscribed on the asset (Page/WABA) when the customer selects it. */
  webhookFields: readonly string[];
  /** Only one product per Meta app shares a login — products with the same app config key share App ID/Secret. */
  appGroup: 'facebook' | 'threads';
}

export const META_PRODUCTS: readonly MetaProductDefinition[] = [
  {
    key: 'whatsapp',
    label: 'WhatsApp Business',
    description: 'Send and receive WhatsApp messages from your own WhatsApp Business account.',
    flow: 'whatsapp_embedded',
    scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
    reviewRequired: ['whatsapp_business_management', 'whatsapp_business_messaging'],
    assetTypes: ['waba', 'phone_number'],
    webhookObject: 'whatsapp_business_account',
    webhookFields: ['messages'],
    appGroup: 'facebook',
  },
  {
    key: 'facebook_pages',
    label: 'Facebook Pages',
    description: 'Connect your Facebook Pages to read page information, manage comments and engagement.',
    flow: 'facebook',
    scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'pages_read_user_content'],
    reviewRequired: ['pages_read_engagement', 'pages_manage_metadata', 'pages_read_user_content'],
    assetTypes: ['page'],
    webhookObject: 'page',
    webhookFields: ['feed'],
    appGroup: 'facebook',
  },
  {
    key: 'messenger',
    label: 'Facebook Messenger',
    description: 'Receive and answer Messenger conversations sent to your Facebook Pages.',
    flow: 'facebook',
    scopes: ['pages_show_list', 'pages_messaging', 'pages_manage_metadata'],
    reviewRequired: ['pages_messaging', 'pages_manage_metadata'],
    assetTypes: ['page'],
    webhookObject: 'page',
    webhookFields: ['messages', 'messaging_postbacks'],
    appGroup: 'facebook',
  },
  {
    key: 'instagram',
    label: 'Instagram',
    description: 'Connect a professional Instagram account for messages, comments and publishing.',
    flow: 'facebook',
    scopes: [
      'pages_show_list',
      'instagram_basic',
      'instagram_manage_messages',
      'instagram_manage_comments',
      'instagram_content_publish',
      'instagram_manage_insights',
    ],
    reviewRequired: ['instagram_manage_messages', 'instagram_manage_comments', 'instagram_content_publish', 'instagram_manage_insights'],
    assetTypes: ['instagram_account'],
    webhookObject: 'instagram',
    webhookFields: ['messages', 'comments'],
    appGroup: 'facebook',
  },
  {
    key: 'threads',
    label: 'Threads',
    description: 'Connect a Threads profile to publish posts and read insights.',
    flow: 'threads',
    // Threads has its own permission set and its own app — Instagram permissions do not grant any of these.
    scopes: ['threads_basic', 'threads_content_publish', 'threads_manage_insights'],
    reviewRequired: ['threads_content_publish', 'threads_manage_insights'],
    assetTypes: ['threads_account'],
    webhookFields: [],
    appGroup: 'threads',
  },
  {
    key: 'ads',
    label: 'Meta Ads',
    description: 'Connect an ad account to see campaign reporting and ad insights.',
    flow: 'facebook',
    scopes: ['ads_read', 'business_management'],
    reviewRequired: ['ads_read', 'business_management'],
    assetTypes: ['ad_account'],
    webhookFields: [],
    appGroup: 'facebook',
  },
  {
    key: 'lead_ads',
    label: 'Meta Lead Ads',
    description: 'Receive leads captured by your Meta Lead Ads forms.',
    flow: 'facebook',
    scopes: ['pages_show_list', 'leads_retrieval', 'pages_manage_ads', 'pages_read_engagement'],
    reviewRequired: ['leads_retrieval', 'pages_manage_ads', 'pages_read_engagement'],
    assetTypes: ['page'],
    webhookObject: 'page',
    webhookFields: ['leadgen'],
    appGroup: 'facebook',
  },
  {
    key: 'catalog',
    label: 'Meta Catalog',
    description: 'Connect a product catalog to manage and sync items.',
    flow: 'facebook',
    scopes: ['catalog_management', 'business_management'],
    reviewRequired: ['catalog_management', 'business_management'],
    assetTypes: ['catalog'],
    webhookFields: [],
    appGroup: 'facebook',
  },
];

const BY_KEY = new Map<string, MetaProductDefinition>(META_PRODUCTS.map((p) => [p.key, p]));

export function metaProductByKey(key: string): MetaProductDefinition | undefined {
  return BY_KEY.get(key);
}

export function isMetaProductKey(key: string): key is MetaProductKey {
  return BY_KEY.has(key);
}

export type MetaPermissionStatus = 'testing' | 'requires_review' | 'approved' | 'restricted' | 'revoked' | 'not_configured';
export const META_PERMISSION_STATUSES: readonly MetaPermissionStatus[] = ['testing', 'requires_review', 'approved', 'restricted', 'revoked', 'not_configured'];

/** Status of each requested scope: the admin's recorded review state wins; otherwise review-gated scopes say so. */
export function permissionStatuses(
  product: MetaProductDefinition,
  recorded: Record<string, string> | undefined,
  requested: readonly string[],
): { scope: string; status: MetaPermissionStatus }[] {
  return requested.map((scope) => {
    const saved = recorded?.[scope] as MetaPermissionStatus | undefined;
    if (saved && META_PERMISSION_STATUSES.includes(saved)) return { scope, status: saved };
    return { scope, status: product.reviewRequired.includes(scope) ? 'requires_review' : 'testing' };
  });
}

export const META_ENVIRONMENTS = ['development', 'production'] as const;
export type MetaEnvironment = (typeof META_ENVIRONMENTS)[number];

/** Graph API versions look like v21.0. Validated, never assumed. */
export const GRAPH_VERSION_PATTERN = /^v\d{1,2}\.\d{1,2}$/;
