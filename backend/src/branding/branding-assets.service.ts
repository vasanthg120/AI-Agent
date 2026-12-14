import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash } from 'crypto';
import { Model, isValidObjectId } from 'mongoose';
import { GridFsService } from '../common/gridfs/gridfs.service';
import { isPartnerOwnerKey, partnerIdFromOwnerKey } from '../partners/partner.constants';
import { Partner, PartnerDocument } from '../partners/schemas/partner.schema';
import { OrganizationsService } from '../organizations/organizations.service';
import { isOrganizationBlocked } from '../organizations/schemas/organization.schema';
import { ASSET_KINDS, ASSET_MAX_BYTES, BrandingAssetKind } from './branding.constants';
import { BrandingAuditService } from './branding-audit.service';
import { BrandingAsset, BrandingAssetDocument } from './schemas/branding-asset.schema';
import { OrganizationBranding, OrganizationBrandingDocument } from './schemas/organization-branding.schema';
import { referencedAssetIds } from './theme/brand-config';

export const BRANDING_BUCKET = 'branding_asset_files';

export interface BrandingAssetView {
  id: string;
  kind: BrandingAssetKind;
  mimeType: string;
  size: number;
  createdAt?: Date;
}

/**
 * The file's type from its own first bytes. PNG, JPEG and WebP everywhere, ICO
 * for favicons. SVG is refused on purpose: it is a document that can carry
 * script, and these files are served without authentication.
 */
export function sniffImageType(buffer: Buffer, kind: BrandingAssetKind): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (kind === 'favicon' && buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return 'image/x-icon';
  return null;
}

@Injectable()
export class BrandingAssetsService {
  constructor(
    @InjectModel(BrandingAsset.name) private readonly assetModel: Model<BrandingAssetDocument>,
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    private readonly gridFs: GridFsService,
    private readonly organizations: OrganizationsService,
    private readonly audit: BrandingAuditService,
  ) {}

  async upload(organizationId: string, userId: string, kind: string, file: Express.Multer.File | undefined): Promise<BrandingAssetView> {
    if (!ASSET_KINDS.includes(kind as BrandingAssetKind)) {
      throw new BadRequestException(`Unknown asset kind. Use one of: ${ASSET_KINDS.join(', ')}.`);
    }
    const assetKind = kind as BrandingAssetKind;
    if (!file?.buffer?.length) throw new BadRequestException('Choose an image to upload.');
    const max = ASSET_MAX_BYTES[assetKind];
    if (file.buffer.length > max) {
      throw new BadRequestException(`This image is too large. The limit is ${Math.round(max / 1024)} KB.`);
    }
    const mimeType = sniffImageType(file.buffer, assetKind);
    if (!mimeType) {
      throw new BadRequestException(
        assetKind === 'favicon' ? 'Use a PNG, JPEG, WebP or ICO image.' : 'Use a PNG, JPEG or WebP image. SVG isn’t accepted.',
      );
    }
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    // The original file name is never stored or served back.
    const fileId = await this.gridFs.upload(BRANDING_BUCKET, `${organizationId}-${assetKind}-${sha256.slice(0, 12)}`, file.buffer, {
      organizationId,
      kind: assetKind,
      mimeType,
    });
    const asset = await this.assetModel.create({ organizationId, kind: assetKind, fileId, mimeType, size: file.buffer.length, sha256, uploadedBy: userId });
    void this.audit.record(organizationId, userId, 'branding.asset_uploaded', { assetId: asset.id, kind: assetKind, size: asset.size });
    return this.view(asset);
  }

  async list(organizationId: string): Promise<BrandingAssetView[]> {
    const assets = await this.assetModel.find({ organizationId }).sort({ createdAt: -1 }).limit(200).exec();
    return assets.map((a) => this.view(a));
  }

  /** Every id must be an asset of this organization (and of a kind that fits the slot). */
  async assertUsable(organizationId: string, slots: Partial<Record<'logo' | 'logoDark' | 'favicon' | 'loginImage', string>>): Promise<void> {
    const wanted: Record<string, BrandingAssetKind[]> = {
      logo: ['logo', 'logo_dark'],
      logoDark: ['logo', 'logo_dark'],
      favicon: ['favicon', 'logo'],
      loginImage: ['login_image', 'logo'],
    };
    const entries = Object.entries(slots).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0);
    if (!entries.length) return;
    const ids = entries.map(([, id]) => id);
    if (ids.some((id) => !isValidObjectId(id))) throw new BadRequestException('Unknown image.');
    const found = await this.assetModel.find({ _id: { $in: ids }, organizationId }).select({ kind: 1 }).lean().exec();
    const kinds = new Map(found.map((a) => [String(a._id), a.kind]));
    for (const [slot, id] of entries) {
      const kind = kinds.get(id);
      // Another organization's asset looks exactly like a missing one.
      if (!kind) throw new BadRequestException('One of the chosen images doesn’t exist. Upload it again.');
      if (!wanted[slot].includes(kind)) throw new BadRequestException(`That image can’t be used as the ${slot}.`);
    }
  }

  /** For the organization's own administrators (preview of unpublished images). */
  async openForOrganization(organizationId: string, assetId: string) {
    if (!isValidObjectId(assetId)) throw new NotFoundException();
    const asset = await this.assetModel.findOne({ _id: assetId, organizationId }).exec();
    if (!asset) throw new NotFoundException();
    return { stream: this.gridFs.openDownloadStream(BRANDING_BUCKET, asset.fileId), mimeType: asset.mimeType, size: asset.size };
  }

  /**
   * For anyone, without signing in (login pages, favicons, emails) — but only an
   * image the organization has published, of an organization that is active.
   * Drafts and unused uploads stay private.
   */
  /** An image of the organization's own as a data: URI — for previews that can't send credentials (an email in an iframe). */
  async dataUriForOrganization(organizationId: string, assetId: string, types: RegExp = /^image\/(png|jpeg|webp)$/): Promise<string | undefined> {
    if (!isValidObjectId(assetId)) return undefined;
    const asset = await this.assetModel.findOne({ _id: assetId, organizationId }).exec();
    if (!asset || !types.test(asset.mimeType)) return undefined;
    const bytes = await this.gridFs.download(BRANDING_BUCKET, asset.fileId);
    return `data:${asset.mimeType};base64,${bytes.toString('base64')}`;
  }

  async openPublished(assetId: string) {
    if (!isValidObjectId(assetId)) throw new NotFoundException();
    const asset = await this.assetModel.findById(assetId).exec();
    if (!asset) throw new NotFoundException();
    const branding = await this.brandingModel.findOne({ organizationId: asset.organizationId }).select({ published: 1 }).lean().exec();
    if (!referencedAssetIds(branding?.published).includes(assetId)) throw new NotFoundException();
    if (isPartnerOwnerKey(asset.organizationId)) {
      // A partner's images are served only while the partner is active.
      if (!isValidObjectId(partnerIdFromOwnerKey(asset.organizationId)) || !(await this.partnerModel.exists({ _id: partnerIdFromOwnerKey(asset.organizationId), status: 'active' }))) {
        throw new NotFoundException();
      }
    } else {
      const org = await this.organizations.findOrgStatus(asset.organizationId);
      if (!org || isOrganizationBlocked(org.status)) throw new NotFoundException();
    }
    return { stream: this.gridFs.openDownloadStream(BRANDING_BUCKET, asset.fileId), mimeType: asset.mimeType, size: asset.size };
  }

  async remove(organizationId: string, userId: string, assetId: string): Promise<void> {
    if (!isValidObjectId(assetId)) throw new NotFoundException();
    const asset = await this.assetModel.findOne({ _id: assetId, organizationId }).exec();
    if (!asset) throw new NotFoundException();
    const branding = await this.brandingModel.findOne({ organizationId }).select({ draft: 1, published: 1 }).lean().exec();
    if ([...referencedAssetIds(branding?.draft), ...referencedAssetIds(branding?.published)].includes(assetId)) {
      throw new ConflictException('This image is in use by the draft or the published branding. Replace it there first.');
    }
    await this.assetModel.deleteOne({ _id: asset._id }).exec();
    // Earlier published versions may still name it; rolling back to one then
    // simply shows no image in that slot.
    await this.gridFs.delete(BRANDING_BUCKET, asset.fileId).catch(() => undefined);
    void this.audit.record(organizationId, userId, 'branding.asset_deleted', { assetId, kind: asset.kind });
  }

  private view(a: BrandingAssetDocument): BrandingAssetView {
    return { id: a.id, kind: a.kind, mimeType: a.mimeType, size: a.size, createdAt: (a as unknown as { createdAt?: Date }).createdAt };
  }
}
