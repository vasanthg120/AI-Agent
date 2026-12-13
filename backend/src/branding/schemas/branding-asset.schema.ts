import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { ASSET_KINDS, BrandingAssetKind } from '../branding.constants';

export type BrandingAssetDocument = BrandingAsset & Document<Types.ObjectId>;

// An uploaded logo, favicon or login image. The bytes live in the
// branding_asset_files GridFS bucket; this record is what ties them to one
// organization, and what every read checks before serving them.
@Schema({ timestamps: { createdAt: true, updatedAt: false }, collection: 'branding_assets' })
export class BrandingAsset {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true, enum: ASSET_KINDS })
  kind: BrandingAssetKind;

  @Prop({ required: true })
  fileId: string;

  // Decided from the file's own first bytes, never from what the browser claimed.
  @Prop({ required: true })
  mimeType: string;

  @Prop({ required: true })
  size: number;

  @Prop({ required: true })
  sha256: string;

  @Prop({ required: true })
  uploadedBy: string;
}

export const BrandingAssetSchema = SchemaFactory.createForClass(BrandingAsset);
