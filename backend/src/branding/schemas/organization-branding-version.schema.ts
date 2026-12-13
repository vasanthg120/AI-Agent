import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import type { BrandingConfig } from '../theme/brand-config';

export type OrganizationBrandingVersionDocument = OrganizationBrandingVersion & Document<Types.ObjectId>;

// Immutable history of what an organization has published. Rollback publishes
// one of these again as a new version, so history only ever grows.
@Schema({ timestamps: { createdAt: true, updatedAt: false }, collection: 'organization_branding_versions', minimize: false })
export class OrganizationBrandingVersion {
  @Prop({ required: true })
  organizationId: string;

  @Prop({ required: true })
  version: number;

  @Prop({ type: Object, required: true })
  config: BrandingConfig;

  @Prop({ required: true })
  publishedBy: string;

  @Prop({ required: true })
  publishedAt: Date;

  @Prop({ enum: ['publish', 'rollback'], default: 'publish' })
  source: 'publish' | 'rollback';

  // For a rollback: the version it restored.
  @Prop()
  restoredFrom?: number;
}

export const OrganizationBrandingVersionSchema = SchemaFactory.createForClass(OrganizationBrandingVersion);
OrganizationBrandingVersionSchema.index({ organizationId: 1, version: -1 }, { unique: true });
