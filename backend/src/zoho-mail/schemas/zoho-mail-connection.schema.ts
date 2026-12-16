import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ZohoMailConnectionDocument = ZohoMailConnection & Document<Types.ObjectId>;

/**
 * One connected Zoho Mail mailbox. Same shape and conventions as GmailConnection/OutlookConnection (userId +
 * email unique, encrypted tokens, one active mailbox per user, status 'needs_reauth' written by python-agent when a
 * refresh is refused), plus what Zoho needs that the others do not: the mailbox's Zoho `accountId` and the regional
 * hosts it lives on.
 */
@Schema({ timestamps: true, collection: 'zoho_mail_connections' })
export class ZohoMailConnection {
  @Prop({ required: true, index: true })
  userId: string;

  @Prop({ index: true })
  organizationId?: string;

  /** Discriminator so a generic reader can tell which adapter owns the row. Always 'zoho'. */
  @Prop({ default: 'zoho' })
  provider: string;

  @Prop({ required: true })
  email: string;

  /** Zoho Mail's own id for the mailbox — every Mail API path is /api/accounts/{accountId}/... */
  @Prop({ required: true })
  zohoAccountId: string;

  /** Non-secret summary of the mailboxes Zoho listed for this sign-in (id, address, type). */
  @Prop({ type: [{ accountId: String, email: String, kind: String }], default: undefined, _id: false })
  discoveredAccounts?: { accountId: string; email: string; kind?: string }[];

  /** Allowlisted regional hosts, validated at connect time and used for every later call. */
  @Prop({ required: true })
  region: string;

  @Prop({ required: true })
  accountsBaseUrl: string;

  @Prop({ required: true })
  mailBaseUrl: string;

  @Prop()
  apiDomain?: string;

  @Prop()
  handledByUserId?: string;

  @Prop({ required: true })
  accessToken: string;

  @Prop({ required: true })
  refreshToken: string;

  @Prop({ required: true })
  expiresAt: Date;

  @Prop({ default: '' })
  scope: string;

  @Prop({ default: false })
  isActive: boolean;

  @Prop({ default: 'connected' })
  status?: 'connected' | 'needs_reauth';

  @Prop()
  statusReason?: string;

  @Prop()
  lastSyncAt?: Date;

  @Prop()
  lastSyncStatus?: string;

  @Prop()
  lastSyncError?: string;
}

export const ZohoMailConnectionSchema = SchemaFactory.createForClass(ZohoMailConnection);
// One row per user + mailbox, and a mailbox is never connected twice by the same person.
ZohoMailConnectionSchema.index({ userId: 1, email: 1 }, { unique: true });
// The same Zoho mailbox cannot be attached twice inside one organization (a second teammate must use the first
// connection's "handled by" setting instead of a duplicate token pair).
ZohoMailConnectionSchema.index(
  { organizationId: 1, zohoAccountId: 1 },
  { unique: true, partialFilterExpression: { organizationId: { $type: 'string' } } },
);

/** Short-lived, single-use OAuth state (random, server-side) bound to the user and organization that started it. */
@Schema({ collection: 'zoho_mail_oauth_states' })
export class ZohoMailOAuthState {
  @Prop({ required: true, unique: true })
  stateHash: string;

  @Prop({ required: true })
  userId: string;

  @Prop({ required: true })
  organizationId: string;

  @Prop({ required: true })
  redirectUri: string;

  /** The Accounts server the authorize redirect started on — the fallback if Zoho omits `accounts-server`. */
  @Prop({ required: true })
  authorizeAccountsBaseUrl: string;

  @Prop({ required: true })
  expiresAt: Date;
}

export type ZohoMailOAuthStateDocument = ZohoMailOAuthState & Document<Types.ObjectId>;
export const ZohoMailOAuthStateSchema = SchemaFactory.createForClass(ZohoMailOAuthState);
ZohoMailOAuthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
