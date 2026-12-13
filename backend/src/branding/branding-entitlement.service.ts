import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntitlementsService } from '../billing/entitlements.service';
import { ShortCache } from '../common/short-cache';
import { BRANDING_ENTITLEMENTS, BrandingMode } from './branding.constants';
import { BrandingCapabilities, UNRESTRICTED_CAPABILITIES } from './theme/effective-branding';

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
  ) {}

  get enforced(): boolean {
    return this.config.get<boolean>('branding.entitlementsEnforced') ?? true;
  }

  capabilities(organizationId: string): Promise<BrandingCapabilities> {
    if (!this.enforced) return Promise.resolve(structuredClone(UNRESTRICTED_CAPABILITIES));
    return this.cache.get(organizationId, () => this.load(organizationId));
  }

  /** After a plan change the next read should see it; called by anything that knows. */
  forget(): void {
    this.cache.clear();
  }

  private async load(organizationId: string): Promise<BrandingCapabilities> {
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
