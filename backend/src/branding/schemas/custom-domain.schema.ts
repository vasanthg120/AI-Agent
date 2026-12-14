import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type CustomDomainDocument = CustomDomain & Document<Types.ObjectId>;

export const DOMAIN_VERIFICATION_STATUSES = ['pending', 'verified', 'failed'] as const;
export type DomainVerificationStatus = (typeof DOMAIN_VERIFICATION_STATUSES)[number];

// See domains/certificate-status.ts for what each means and how a domain moves between them.
export const DOMAIN_SSL_STATUSES = ['pending', 'provisioning', 'active', 'failed', 'expired'] as const;
export type DomainSslStatus = (typeof DOMAIN_SSL_STATUSES)[number];

export const DOMAIN_ROUTING_STATUSES = ['unknown', 'ok', 'mismatch', 'unresolved'] as const;
export type DomainRoutingStatus = (typeof DOMAIN_ROUTING_STATUSES)[number];

// A hostname an organization wants Haive served on. Until its DNS proves the
// organization controls it (a TXT record carrying verificationToken), it does
// nothing at all: no branding, no CORS, no certificate.
@Schema({ timestamps: true, collection: 'custom_domains' })
export class CustomDomain {
  @Prop({ required: true, index: true })
  organizationId: string;

  // Lower-case, ASCII (punycode), no trailing dot — see domain-name.ts.
  @Prop({ required: true, lowercase: true, trim: true })
  domain: string;

  // Random, per claim. A second organization claiming the same name gets its own
  // token, so proving one never proves the other.
  @Prop({ required: true })
  verificationToken: string;

  @Prop({ enum: DOMAIN_VERIFICATION_STATUSES, default: 'pending' })
  verificationStatus: DomainVerificationStatus;

  @Prop({ enum: DOMAIN_SSL_STATUSES, default: 'pending' })
  sslStatus: DomainSslStatus;

  @Prop({ default: false })
  isPrimary: boolean;

  // A partner's domain has organizationId = the partner owner key ("partner:<id>").
  @Prop()
  partnerId?: string;

  // Added by a HaiVE Super Admin: the owner's plan entitlements don't gate it
  // (ownership still has to be proven by DNS).
  @Prop({ default: false })
  adminManaged?: boolean;

  // A suspended domain is kept (and stays verified) but resolves to nothing.
  @Prop({ default: false })
  suspended?: boolean;

  @Prop()
  verifiedAt?: Date;

  @Prop()
  lastCheckedAt?: Date;

  @Prop()
  lastCheckError?: string;

  @Prop()
  sslCheckedAt?: Date;

  @Prop()
  sslError?: string;

  @Prop()
  sslExpiresAt?: Date;

  // Certificate checks since the last success (drives the provisioning back-off).
  @Prop({ default: 0 })
  sslAttempts?: number;

  // When the certificate monitor looks at this domain next (see CertificateMonitorService).
  @Prop()
  sslNextCheckAt?: Date;

  // What the server presented at the last check: its issuer and the names it covers.
  @Prop()
  sslIssuer?: string;

  @Prop({ type: [String], default: undefined })
  sslNames?: string[];

  // Whether the name resolves to the platform's routing target (CUSTOM_DOMAIN_CNAME_TARGET).
  @Prop({ enum: DOMAIN_ROUTING_STATUSES, default: 'unknown' })
  routingStatus?: DomainRoutingStatus;

  @Prop()
  routingCheckedAt?: Date;

  @Prop()
  routingError?: string;

  @Prop({ required: true })
  createdBy: string;
}

export const CustomDomainSchema = SchemaFactory.createForClass(CustomDomain);
// One organization can't list the same name twice…
CustomDomainSchema.index({ organizationId: 1, domain: 1 }, { unique: true });
// …and a name can be verified for one organization only. This index — not a
// read-then-write check — is what makes two simultaneous verifications safe.
CustomDomainSchema.index(
  { domain: 1 },
  { unique: true, partialFilterExpression: { verificationStatus: 'verified' }, name: 'domain_verified_unique' },
);
// The certificate monitor's queue: verified domains due for a check.
CustomDomainSchema.index({ verificationStatus: 1, sslNextCheckAt: 1 });
