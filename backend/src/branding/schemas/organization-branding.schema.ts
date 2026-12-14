import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import type { BrandingConfig } from '../theme/brand-config';

export type OrganizationBrandingDocument = OrganizationBranding & Document<Types.ObjectId>;

// One document per organization: what its administrators are working on
// (draft) and what its people see (published). The two only meet when someone
// publishes — editing never changes the live experience. Every publish is also
// kept as an OrganizationBrandingVersion, which is what rollback restores.
// minimize: false keeps empty sections ({}) instead of dropping them on save.
@Schema({ timestamps: true, collection: 'organization_brandings', minimize: false })
export class OrganizationBranding {
  @Prop({ required: true, unique: true })
  organizationId: string;

  @Prop({ type: Object, required: true })
  draft: BrandingConfig;

  // Bumped on every draft save; a save carrying an older revision is refused
  // (two administrators editing at once must not silently overwrite each other).
  @Prop({ default: 0 })
  draftRevision: number;

  @Prop()
  draftUpdatedBy?: string;

  @Prop()
  draftUpdatedAt?: Date;

  @Prop({ type: Object })
  published?: BrandingConfig;

  // 0 until the first publish; then the version number of what is live.
  @Prop({ default: 0 })
  publishedVersion: number;

  // Who owns this document. Absent (every existing document) = an organization's
  // own branding. 'partner' = a partner's branding, in which case organizationId
  // holds the partner owner key ("partner:<id>", see partners/partner.constants.ts)
  // and partnerId the partner's id.
  @Prop({ enum: ['organization', 'partner'] })
  scope?: 'organization' | 'partner';

  @Prop()
  partnerId?: string;

  // Set when a HaiVE Super Admin edits this organization's branding. That is an
  // explicit grant: the organization's plan entitlements no longer limit what
  // this document may show (BrandingEntitlementService).
  @Prop({ default: false })
  adminManaged?: boolean;

  @Prop()
  publishedBy?: string;

  @Prop()
  publishedAt?: Date;
}

export const OrganizationBrandingSchema = SchemaFactory.createForClass(OrganizationBranding);

export type BrandingStatus = 'unpublished' | 'published' | 'changes_pending';
