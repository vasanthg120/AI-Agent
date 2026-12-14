import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { EntitlementsService } from '../billing/entitlements.service';
import { isPartnerOwnerKey, partnerIdFromOwnerKey } from '../partners/partner.constants';
import { Partner, PartnerDocument } from '../partners/schemas/partner.schema';
import { ShortCache } from '../common/short-cache';
import { BRANDING_ENTITLEMENTS, BrandingMode } from './branding.constants';
import { OrganizationBranding, OrganizationBrandingDocument } from './schemas/organization-branding.schema';
import { BrandingCapabilities, UNRESTRICTED_CAPABILITIES } from './theme/effective-branding';

/** The most domains anyone can hold, whatever the grant (same cap CustomDomainService applies). */
const ADMIN_DOMAIN_LIMIT = 20;

/**
 * What a HaiVE Super Admin can publish for an organization (or what an
 * admin-managed organization is allowed to show): everything, with AI settings
 * left to the plan. This is an explicit grant, not a bypass of the plan system —
 * it only applies to documents a Super Admin has edited.
 */
export function adminGrantedCapabilities(planCaps?: BrandingCapabilities): BrandingCapabilities {
  return {
    enforced: true,
    modes: ['haive', 'co_branded', 'white_label'],
    customTheme: true,
    removeAttribution: true,
    customDomains: { allowed: true, limit: ADMIN_DOMAIN_LIMIT },
    customEmail: true,
    customOnboarding: true,
    customAi: planCaps?.customAi ?? false,
    modelSelection: planCaps?.modelSelection ?? false,
  };
}

const KEYS = Object.values(BRANDING_ENTITLEMENTS);

// What an organization's plan lets it do with branding, domains, email and AI
// configuration. The answer comes from the existing entitlement catalog
// (EntitlementsService), never from a plan name, so platform administrators
// decide the tiers in Admin-haive without a deploy.
@Injectable()
export class BrandingEntitlementService {
  // Branding is resolved on every page load and every email; plans change rarely.
  private readonly cache = new ShortCache<BrandingCapabilities>(30_000, 1000);

  constructor(
    private readonly entitlements: EntitlementsService,
    private readonly config: ConfigService,
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
  ) {}

  get enforced(): boolean {
    return this.config.get<boolean>('branding.entitlementsEnforced') ?? true;
  }

  /**
   * `organizationId` is an organization id, or a partner owner key ("partner:<id>").
   * A partner's capabilities are its Super Admin grants and exist only while the
   * partner is active. An organization whose branding a Super Admin manages is
   * granted everything; any other organization follows its plan.
   */
  capabilities(organizationId: string): Promise<BrandingCapabilities> {
    if (isPartnerOwnerKey(organizationId)) return this.cache.get(organizationId, () => this.loadPartner(organizationId, true));
    if (!this.enforced) return Promise.resolve(structuredClone(UNRESTRICTED_CAPABILITIES));
    return this.cache.get(organizationId, () => this.load(organizationId));
  }

  /**
   * What the Super Admin has granted a partner, whatever its status. Used while
   * *managing* a partner's branding (a pending partner's branding can be prepared
   * and published before it is activated); serving uses capabilities(), which also
   * requires the partner to be active.
   */
  managementCapabilities(key: string): Promise<BrandingCapabilities> {
    return this.cache.get(`manage:${key}`, () => this.loadPartner(key, false));
  }

  private async loadPartner(key: string, requireActive: boolean): Promise<BrandingCapabilities> {
    const none: BrandingCapabilities = {
      enforced: true,
      modes: ['haive'],
      customTheme: false,
      removeAttribution: false,
      customDomains: { allowed: false, limit: 0 },
      customEmail: false,
      customOnboarding: false,
      customAi: false,
      modelSelection: false,
    };
    const id = partnerIdFromOwnerKey(key);
    if (!isValidObjectId(id)) return none;
    const partner = await this.partnerModel.findById(id).select({ status: 1, grants: 1 }).lean().exec();
    // Only an active partner serves anything: pending, suspended and terminated partners fall back to Haive's own look.
    if (!partner || partner.status === 'terminated' || (requireActive && partner.status !== 'active')) return none;
    const g = partner.grants;
    const modes: BrandingMode[] = ['haive'];
    if (g.coBranding || g.whiteLabel) modes.push('co_branded');
    if (g.whiteLabel) modes.push('white_label');
    return {
      enforced: true,
      modes,
      customTheme: !!g.customTheme,
      removeAttribution: !!g.removeAttribution,
      customDomains: { allowed: !!g.customDomains && (g.maxCustomDomains ?? 0) > 0, limit: g.customDomains ? Math.min(g.maxCustomDomains ?? 0, ADMIN_DOMAIN_LIMIT) : 0 },
      customEmail: !!g.customEmail,
      customOnboarding: !!g.customOnboarding,
      customAi: false,
      modelSelection: false,
    };
  }

  /** Whether the grants/plan for a partner key are the platform admin's to give right now (active partner). */
  async partnerIsActive(key: string): Promise<boolean> {
    const id = partnerIdFromOwnerKey(key);
    if (!isValidObjectId(id)) return false;
    return !!(await this.partnerModel.exists({ _id: id, status: 'active' }));
  }

  /** After a plan change the next read should see it; called by anything that knows. */
  forget(): void {
    this.cache.clear();
  }

  private async load(organizationId: string): Promise<BrandingCapabilities> {
    const managed = isValidObjectId(organizationId)
      ? await this.brandingModel.exists({ organizationId, adminManaged: true })
      : null;
    if (managed) return adminGrantedCapabilities(await this.loadPlan(organizationId));
    return this.loadPlan(organizationId);
  }

  private async loadPlan(organizationId: string): Promise<BrandingCapabilities> {
    const access = await this.entitlements.canAccessMany(organizationId, KEYS);
    const allowed = (key: string) => access[key]?.allowed === true;
    const modes: BrandingMode[] = ['haive'];
    if (allowed(BRANDING_ENTITLEMENTS.coBrand)) modes.push('co_branded');
    if (allowed(BRANDING_ENTITLEMENTS.whiteLabel)) modes.push('white_label');
    const domain = access[BRANDING_ENTITLEMENTS.customDomain];
    return {
      enforced: true,
      modes,
      customTheme: allowed(BRANDING_ENTITLEMENTS.customTheme),
      removeAttribution: allowed(BRANDING_ENTITLEMENTS.removeAttribution),
      customDomains: { allowed: domain?.allowed === true, limit: domain?.allowed ? (domain.limit ?? null) : 0 },
      customEmail: allowed(BRANDING_ENTITLEMENTS.customEmail),
      customOnboarding: allowed(BRANDING_ENTITLEMENTS.customOnboarding),
      customAi: allowed(BRANDING_ENTITLEMENTS.customAi),
      modelSelection: allowed(BRANDING_ENTITLEMENTS.modelSelection),
    };
  }
}
