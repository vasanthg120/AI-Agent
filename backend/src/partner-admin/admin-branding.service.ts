import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { BRANDING_AUDIT_PREFIXES } from '../branding/branding.constants';
import { BrandingAssetsService } from '../branding/branding-assets.service';
import { BrandingAuditService } from '../branding/branding-audit.service';
import { BrandingEntitlementService, adminGrantedCapabilities } from '../branding/branding-entitlement.service';
import { BrandingService, BrandingState } from '../branding/branding.service';
import { CustomDomainService } from '../branding/domains/custom-domain.service';
import { BrandingEmailPreviewService } from '../branding/email/branding-email-preview.service';
import { OrganizationBranding, OrganizationBrandingDocument } from '../branding/schemas/organization-branding.schema';
import { BrandingConfig } from '../branding/theme/brand-config';
import { BrandingCapabilities, computeEffectiveBranding } from '../branding/theme/effective-branding';
import { TenantBrandingResolver } from '../branding/tenant-branding.resolver';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { partnerOwnerKey } from '../partners/partner.constants';
import { PartnersService } from '../partners/partners.service';

export type BrandingScope = 'partner' | 'organization';

/**
 * HaiVE Super Admin's access to the branding engine. It adds no engine of its own:
 * every call is the same BrandingService / BrandingAssetsService / CustomDomainService
 * the customer pages used to call, pointed at an owner key — an organization id (an
 * explicit organization override) or "partner:<id>" (the partner's brand) — so
 * draft → publish → rollback, versions, revision conflicts, contrast checks and
 * asset validation are exactly the existing ones.
 *
 * Callers authenticate and authorize before reaching here (AdminJwtAuthGuard +
 * SuperAdminGuard on every mutation); `adminId` is only for attribution.
 */
@Injectable()
export class AdminBrandingService {
  constructor(
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    private readonly branding: BrandingService,
    private readonly assets: BrandingAssetsService,
    private readonly audit: BrandingAuditService,
    private readonly entitlements: BrandingEntitlementService,
    private readonly emailPreview: BrandingEmailPreviewService,
    private readonly resolver: TenantBrandingResolver,
    private readonly domains: CustomDomainService,
    private readonly partners: PartnersService,
  ) {}

  /** The owner key for a route's id, after checking the partner / organization exists. */
  async keyFor(scope: BrandingScope, id: string): Promise<string> {
    if (!isValidObjectId(id)) throw new NotFoundException(scope === 'partner' ? 'Partner not found.' : 'Organization not found.');
    if (scope === 'partner') {
      await this.partners.mustFind(id);
      return partnerOwnerKey(id);
    }
    if (!(await this.orgModel.exists({ _id: id }))) throw new NotFoundException('Organization not found.');
    return id;
  }

  private actor(adminId: string) {
    return `platform:${adminId}`;
  }

  private async mutable(key: string) {
    if (key.startsWith('partner:')) {
      const partner = await this.partners.mustFind(key.slice('partner:'.length));
      if (partner.status === 'terminated') throw new ForbiddenException('A terminated partner’s branding can’t be changed.');
    }
  }

  /** An organization's plan doesn't limit what a Super Admin can publish for it. */
  private async viewCaps(key: string): Promise<BrandingCapabilities | undefined> {
    if (key.startsWith('partner:')) return undefined; // the partner's grants, handled by BrandingService
    return adminGrantedCapabilities(await this.entitlements.capabilities(key));
  }

  /**
   * First change by a Super Admin: the organization's branding becomes admin-managed
   * (an explicit grant that replaces plan gating for this document), and the
   * partner/entitlement caches forget the old answer.
   */
  private async prepare(key: string): Promise<void> {
    await this.mutable(key);
    if (key.startsWith('partner:')) {
      await this.branding.getState(key); // creates the partner's document on first use
      return;
    }
    await this.branding.getState(key, await this.viewCaps(key));
    const res = await this.brandingModel.updateOne({ organizationId: key, adminManaged: { $ne: true } }, { $set: { adminManaged: true } }).exec();
    if (res.modifiedCount) {
      this.entitlements.forget();
      this.resolver.invalidate();
      void this.audit.record(key, 'platform', 'branding.admin_changed', { adminManaged: true });
    }
  }

  async state(key: string): Promise<BrandingState & { scope: BrandingScope; adminManaged: boolean; origin?: string }> {
    const state = await this.branding.getState(key, await this.viewCaps(key));
    const doc = await this.brandingModel.findOne({ organizationId: key }).select({ adminManaged: 1 }).lean().exec();
    return { ...state, scope: key.startsWith('partner:') ? 'partner' : 'organization', adminManaged: key.startsWith('partner:') ? true : !!doc?.adminManaged };
  }

  async saveDraft(key: string, adminId: string, config: BrandingConfig, expectedRevision: number) {
    await this.prepare(key);
    return this.branding.saveDraft(key, this.actor(adminId), config, expectedRevision);
  }

  async discard(key: string, adminId: string) {
    await this.prepare(key);
    return this.branding.discardDraft(key, this.actor(adminId));
  }

  async publish(key: string, adminId: string, expectedRevision: number) {
    await this.prepare(key);
    if (key.startsWith('partner:')) await this.assertPartnerMayPublish(key);
    const state = await this.branding.publish(key, this.actor(adminId), expectedRevision);
    await this.afterPublish(key, state);
    return state;
  }

  async rollback(key: string, adminId: string, version: number) {
    await this.prepare(key);
    const state = await this.branding.rollback(key, this.actor(adminId), version);
    await this.afterPublish(key, state);
    return state;
  }

  private async afterPublish(key: string, state: BrandingState) {
    if (key.startsWith('partner:') && state.published) {
      // The partner's branding model always mirrors what it is actually showing.
      await this.partners.syncBrandingModel(key.slice('partner:'.length), state.published.mode);
    }
    this.partners.invalidate();
  }

  /** A partner can't be published in a model its grants don't include; BrandingService already enforces this — this adds the clear message. */
  private async assertPartnerMayPublish(key: string) {
    const caps = await this.entitlements.managementCapabilities(key);
    if (caps.modes.length === 1 && caps.modes[0] === 'haive') {
      throw new BadRequestException('This partner has no co-branding or white-label grant. Enable one on the partner first.');
    }
  }

  versions(key: string) {
    return this.branding.listVersions(key);
  }

  version(key: string, version: number) {
    return this.branding.getVersion(key, version);
  }

  async preview(key: string) {
    const state = await this.branding.getState(key, await this.viewCaps(key));
    return computeEffectiveBranding(state.draft, state.capabilities, {
      version: state.publishedVersion,
      assetUrl: (id) => `/v1/branding/assets/${id}/preview`,
    });
  }

  async emailPreviewFor(key: string, template: string, draft?: BrandingConfig) {
    return this.emailPreview.render(key, template, await this.viewCaps(key), draft);
  }

  async capabilities(key: string) {
    return (await this.viewCaps(key)) ?? this.entitlements.managementCapabilities(key);
  }

  listAssets(key: string) {
    return this.assets.list(key);
  }

  async upload(key: string, adminId: string, kind: string, file: Express.Multer.File | undefined) {
    await this.mutable(key);
    return this.assets.upload(key, this.actor(adminId), kind, file);
  }

  assetPreview(key: string, assetId: string) {
    return this.assets.openForOrganization(key, assetId);
  }

  async deleteAsset(key: string, adminId: string, assetId: string) {
    await this.mutable(key);
    await this.assets.remove(key, this.actor(adminId), assetId);
    return { deleted: true };
  }

  history(key: string, opts: { before?: Date; limit?: number }) {
    return this.audit.history(key, { ...opts, prefixes: [...BRANDING_AUDIT_PREFIXES, 'partner.'] });
  }
}
