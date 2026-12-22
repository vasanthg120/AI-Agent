import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

/**
 * Admin-managed Meta app configuration, one row per product. Secrets (App Secret, webhook verify token) are stored
 * encrypted with the platform EncryptionService and are never returned over HTTP. Platform-wide: no organizationId.
 */
@Schema({ timestamps: true, collection: 'meta_app_configs' })
export class MetaAppConfig {
  @Prop({ required: true, unique: true })
  productKey: string;

  @Prop({ default: '' })
  appName: string;

  @Prop({ default: '' })
  appId: string;

  @Prop()
  appSecretEncrypted?: string;

  @Prop({ default: '' })
  businessPortfolioId: string;

  @Prop({ default: '' })
  redirectUri: string;

  @Prop({ default: '' })
  webhookCallbackUrl: string;

  @Prop()
  webhookVerifyTokenEncrypted?: string;

  @Prop({ default: 'v21.0' })
  graphApiVersion: string;

  /** Scopes actually requested — defaults to the catalog's list for the product, admin may narrow it. */
  @Prop({ type: [String], default: [] })
  scopes: string[];

  /** Facebook Login for Business / WhatsApp Embedded Signup configuration id (Meta dashboard → Login configurations). */
  @Prop({ default: '' })
  loginConfigId: string;

  @Prop({ default: false })
  enabled: boolean;

  @Prop({ default: 'development' })
  environment: 'development' | 'production';

  /** scope → review state recorded by the admin (testing / requires_review / approved / restricted / revoked). */
  @Prop({ type: Object, default: {} })
  permissionReview: Record<string, string>;

  @Prop()
  updatedBy?: string;
}
export type MetaAppConfigDocument = MetaAppConfig & Document<Types.ObjectId>;
export const MetaAppConfigSchema = SchemaFactory.createForClass(MetaAppConfig);

/** One organization's connection to one Meta product. Each organization authorizes with its own Meta user; tokens are never shared. */
@Schema({ timestamps: true, collection: 'meta_organization_connections' })
export class MetaOrganizationConnection {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true })
  productKey: string;

  /** Who in the organization connected it. */
  @Prop({ required: true })
  connectedByUserId: string;

  @Prop({ type: Types.ObjectId })
  metaAppConfigurationId?: Types.ObjectId;

  @Prop()
  metaUserId?: string;

  @Prop()
  businessId?: string;

  @Prop()
  businessName?: string;

  /** Display name of the authorizing Meta account. */
  @Prop()
  accountName?: string;

  @Prop({ type: [String], default: [] })
  grantedScopes: string[];

  @Prop()
  encryptedAccessToken?: string;

  /** Only set where the flow issues one (Meta Facebook Login tokens are long-lived access tokens with no refresh token). */
  @Prop()
  encryptedRefreshToken?: string;

  @Prop()
  tokenExpiry?: Date;

  @Prop({ default: 'pending_selection' })
  connectionStatus: 'pending_selection' | 'connected' | 'expired' | 'needs_reauth' | 'failed' | 'disconnected';

  @Prop()
  statusReason?: string;

  @Prop()
  connectedAt?: Date;

  @Prop()
  lastSyncedAt?: Date;

  @Prop()
  disconnectedAt?: Date;
}
export type MetaOrganizationConnectionDocument = MetaOrganizationConnection & Document<Types.ObjectId>;
export const MetaOrganizationConnectionSchema = SchemaFactory.createForClass(MetaOrganizationConnection);
MetaOrganizationConnectionSchema.index({ organizationId: 1, productKey: 1 }, { unique: true });
MetaOrganizationConnectionSchema.index({ connectionStatus: 1, tokenExpiry: 1 });

/** A business asset the organization's Meta user can reach (WABA, phone number, Page, Instagram account, ad account, catalog…). */
@Schema({ timestamps: true, collection: 'meta_business_assets' })
export class MetaBusinessAsset {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ type: Types.ObjectId, required: true, index: true })
  connectionId: Types.ObjectId;

  @Prop({ required: true })
  productKey: string;

  @Prop({ required: true })
  assetType: string;

  @Prop({ required: true })
  assetId: string;

  @Prop({ default: '' })
  name: string;

  /** e.g. the WABA a phone number belongs to, or the Page an Instagram account is linked to. */
  @Prop()
  parentAssetId?: string;

  /** Non-secret extras: display phone number, Instagram username, ad account status. */
  @Prop({ type: Object })
  details?: Record<string, string>;

  /** Per-asset token (Page access token) — encrypted, never returned over HTTP. */
  @Prop()
  encryptedAccessToken?: string;

  @Prop({ default: false })
  selected: boolean;

  /** WhatsApp phone number: the two-step-verification PIN used at registration — encrypted, never returned over HTTP. */
  @Prop()
  encryptedPin?: string;

  /** Catalog / lead sync progress for this asset. */
  @Prop({ type: Object })
  sync?: { status: 'idle' | 'running' | 'ok' | 'failed'; lastRunAt?: Date; lastSuccessAt?: Date; count?: number; error?: string; cursor?: string };
}
export type MetaBusinessAssetDocument = MetaBusinessAsset & Document<Types.ObjectId>;
export const MetaBusinessAssetSchema = SchemaFactory.createForClass(MetaBusinessAsset);
MetaBusinessAssetSchema.index({ organizationId: 1, productKey: 1, assetType: 1, assetId: 1 }, { unique: true });
// Webhook routing: a selected asset belongs to exactly one organization per product, so an event can only be resolved to
// the organization that really owns the asset — never to whatever the request body claims.
MetaBusinessAssetSchema.index(
  { productKey: 1, assetType: 1, assetId: 1 },
  { unique: true, partialFilterExpression: { selected: true } },
);

@Schema({ timestamps: true, collection: 'meta_webhook_subscriptions' })
export class MetaWebhookSubscription {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true })
  productKey: string;

  @Prop({ required: true })
  assetType: string;

  @Prop({ required: true })
  assetId: string;

  @Prop({ type: [String], default: [] })
  fields: string[];

  @Prop({ default: 'active' })
  status: 'active' | 'failed' | 'removed';

  @Prop()
  lastError?: string;

  @Prop()
  subscribedAt?: Date;
}
export type MetaWebhookSubscriptionDocument = MetaWebhookSubscription & Document<Types.ObjectId>;
export const MetaWebhookSubscriptionSchema = SchemaFactory.createForClass(MetaWebhookSubscription);
MetaWebhookSubscriptionSchema.index({ organizationId: 1, productKey: 1, assetType: 1, assetId: 1 }, { unique: true });

/** Webhook event log. `eventKey` is a hash of the event, so a redelivered event is recognised and not processed twice. */
@Schema({ timestamps: true, collection: 'meta_webhook_events' })
export class MetaWebhookEvent {
  @Prop({ required: true, unique: true })
  eventKey: string;

  @Prop({ required: true })
  object: string;

  @Prop()
  assetId?: string;

  @Prop()
  eventType?: string;

  @Prop()
  assetType?: string;

  /** Products allowed to receive this event (routing is product-aware). */
  @Prop({ type: [String], default: [] })
  products: string[];

  @Prop({ type: [String], default: [] })
  organizationIds: string[];

  @Prop({ default: 'received' })
  status: 'received' | 'processed' | 'ignored' | 'unrouted' | 'failed' | 'dead';

  @Prop()
  error?: string;

  @Prop({ default: 0 })
  attempts: number;

  /** The entry as delivered (no credentials are ever in a Meta webhook payload) — kept so a failed event can be retried. */
  @Prop({ type: Object })
  payload?: Record<string, unknown>;

  @Prop()
  receivedAt: Date;
}
export type MetaWebhookEventDocument = MetaWebhookEvent & Document<Types.ObjectId>;
export const MetaWebhookEventSchema = SchemaFactory.createForClass(MetaWebhookEvent);
MetaWebhookEventSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

/** Short-lived, single-use OAuth state bound to the user, organization and product that started the flow. */
@Schema({ collection: 'meta_oauth_states' })
export class MetaOAuthState {
  @Prop({ required: true, unique: true })
  stateHash: string;

  @Prop({ required: true })
  userId: string;

  @Prop({ required: true })
  organizationId: string;

  @Prop({ required: true })
  productKey: string;

  @Prop({ required: true })
  redirectUri: string;

  /** 'redirect' = classic OAuth callback; 'embedded_signup' = completed from the SPA after the Facebook JS SDK popup. */
  @Prop({ default: 'redirect' })
  flow: 'redirect' | 'embedded_signup';

  @Prop({ required: true })
  expiresAt: Date;
}
export type MetaOAuthStateDocument = MetaOAuthState & Document<Types.ObjectId>;
export const MetaOAuthStateSchema = SchemaFactory.createForClass(MetaOAuthState);
MetaOAuthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * A Meta "data deletion request" (the callback Meta requires of every app). `confirmationCode` is the random code returned
 * to Meta and used to look the request up on the public status URL. The Meta user id is kept only as a hash.
 */
@Schema({ timestamps: true, collection: 'meta_deletion_requests' })
export class MetaDeletionRequest {
  @Prop({ required: true, unique: true })
  confirmationCode: string;

  @Prop({ required: true })
  metaUserIdHash: string;

  @Prop({ default: 'processing' })
  status: 'processing' | 'completed' | 'failed';

  /** How many records were removed — counts only, never identifiers. */
  @Prop({ type: Object, default: {} })
  deleted: { connections?: number; assets?: number; subscriptions?: number; webhookEvents?: number };

  @Prop()
  error?: string;

  @Prop()
  completedAt?: Date;
}
export type MetaDeletionRequestDocument = MetaDeletionRequest & Document<Types.ObjectId>;
export const MetaDeletionRequestSchema = SchemaFactory.createForClass(MetaDeletionRequest);
// The record is evidence that the request was honoured; keep it a year, then let it expire.
MetaDeletionRequestSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 365 });

/**
 * Every message Haive sent or received over a Meta channel (WhatsApp, Messenger, Instagram), per organization.
 * `handoff` is the queue the AI agent reads inbound messages from.
 */
@Schema({ timestamps: true, collection: 'meta_messages' })
export class MetaMessage {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true })
  productKey: string;

  @Prop({ required: true, enum: ['in', 'out'] })
  direction: 'in' | 'out';

  /** Phone number id (WhatsApp), Page id (Messenger) or Instagram account id this message belongs to. */
  @Prop({ required: true })
  assetId: string;

  /** The other party: WhatsApp wa_id, Messenger PSID, Instagram-scoped id. */
  @Prop({ required: true })
  contactId: string;

  @Prop()
  contactName?: string;

  /** wamid / mid — Meta's id for the message. */
  @Prop({ required: true })
  externalId: string;

  @Prop({ default: 'text' })
  type: string;

  @Prop()
  text?: string;

  @Prop({ type: Object })
  media?: Record<string, unknown>;

  @Prop({ default: 'received' })
  status: 'received' | 'sent' | 'delivered' | 'read' | 'failed';

  @Prop()
  error?: string;

  @Prop({ default: 'none' })
  handoff: 'none' | 'pending' | 'handled';

  @Prop()
  occurredAt: Date;
}
export type MetaMessageDocument = MetaMessage & Document<Types.ObjectId>;
export const MetaMessageSchema = SchemaFactory.createForClass(MetaMessage);
MetaMessageSchema.index({ organizationId: 1, productKey: 1, externalId: 1 }, { unique: true });
MetaMessageSchema.index({ organizationId: 1, productKey: 1, handoff: 1, occurredAt: 1 });
MetaMessageSchema.index({ organizationId: 1, assetId: 1, contactId: 1, occurredAt: -1 });

/** A Meta Lead Ads lead. Unique per organization + leadgen id, so a redelivered webhook never creates a second lead or CRM contact. */
@Schema({ timestamps: true, collection: 'meta_leads' })
export class MetaLead {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true })
  leadgenId: string;

  @Prop()
  pageId?: string;

  @Prop()
  formId?: string;

  @Prop()
  adId?: string;

  @Prop({ type: Object })
  fields?: Record<string, string>;

  @Prop()
  createdTime?: Date;

  /** new → fetched (details retrieved) → handed_off (CRM contact written) | failed. */
  @Prop({ default: 'new' })
  status: 'new' | 'fetched' | 'handed_off' | 'failed';

  @Prop()
  crmContactId?: string;

  @Prop()
  error?: string;
}
export type MetaLeadDocument = MetaLead & Document<Types.ObjectId>;
export const MetaLeadSchema = SchemaFactory.createForClass(MetaLead);
MetaLeadSchema.index({ organizationId: 1, leadgenId: 1 }, { unique: true });

/** Catalog products synced from Meta, per organization + catalog. */
@Schema({ timestamps: true, collection: 'meta_catalog_items' })
export class MetaCatalogItem {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true })
  catalogId: string;

  @Prop({ required: true })
  productId: string;

  @Prop({ type: Object })
  data: Record<string, unknown>;

  /** Bumped on every sync that still sees the product; the rest are removed after a complete sync. */
  @Prop()
  syncedAt: Date;
}
export type MetaCatalogItemDocument = MetaCatalogItem & Document<Types.ObjectId>;
export const MetaCatalogItemSchema = SchemaFactory.createForClass(MetaCatalogItem);
MetaCatalogItemSchema.index({ organizationId: 1, catalogId: 1, productId: 1 }, { unique: true });
