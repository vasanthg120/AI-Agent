import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { HAIVE_PDF_BRAND, PdfBrand } from '../common/pdf/branded-pdf';
import { ShortCache } from '../common/short-cache';
import { Organization, OrganizationDocument, isOrganizationBlocked } from '../organizations/schemas/organization.schema';
import { isPartnerOwnerKey, partnerIdFromOwnerKey, partnerOwnerKey } from '../partners/partner.constants';
import { Partner, PartnerDocument } from '../partners/schemas/partner.schema';
import { BrandingAssetsService } from './branding-assets.service';
import { BrandingEntitlementService } from './branding-entitlement.service';
import { CustomDomainService } from './domains/custom-domain.service';
import { OrganizationBranding, OrganizationBrandingDocument } from './schemas/organization-branding.schema';
import { EmailBrand, EmailBrandResolver, HAIVE_EMAIL_BRAND } from '../mail/email-brand';
import { BrandingCapabilities, EffectiveBranding, UNRESTRICTED_CAPABILITIES, computeEffectiveBranding, computeEmailBrand } from './theme/effective-branding';
import { isValidObjectId } from 'mongoose';

/** Where the browser fetches a published image from (relative to the API base). */
export const publicAssetPath = (assetId: string) => `/v1/branding/assets/${assetId}`;

export type BrandingSource = 'platform' | 'custom_domain' | 'organization';

/** Where an organization's look comes from: its own override, its partner's brand, or HaiVE's default. */
export type BrandingOrigin = 'organization' | 'partner' | 'platform';

interface Resolved {
  effective: EffectiveBranding;
  email: BrandingEmailSettings;
  caps: BrandingCapabilities;
  /** Whose branding assets these are (an organization id, or a partner owner key). */
  ownerKey: string | null;
  origin: BrandingOrigin;
  partner?: { id: string; companyName: string };
}

/** The asset id in a published image path (publicAssetPath), else undefined. */
const assetIdFromPath = (path?: string) => /\/v1\/branding\/assets\/([0-9a-f]{24})$/i.exec(path ?? '')?.[1];

/** pdfkit embeds PNG and JPEG only. */
const PDF_IMAGE_TYPES = /^image\/(png|jpeg)$/;

// The one place that answers "what does this organization's experience look
// like right now": published branding (never the draft), with whatever the plan
// no longer includes taken out. Everything that shows branding — the app before
// and after sign-in, emails, the TLS check — comes through here.
@Injectable()
export class TenantBrandingResolver implements EmailBrandResolver {
  private readonly logger = new Logger(TenantBrandingResolver.name);
  private readonly cache = new ShortCache<Resolved>(30_000, 2000);

  constructor(
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    private readonly entitlements: BrandingEntitlementService,
    private readonly domains: CustomDomainService,
    private readonly config: ConfigService,
    private readonly assets: BrandingAssetsService,
  ) {}

  /** Haive's own branding, for the platform's hosts and anything unknown. */
  platformDefault(): EffectiveBranding {
    return computeEffectiveBranding(null, UNRESTRICTED_CAPABILITIES, { version: 0, assetUrl: publicAssetPath });
  }

  async forOrganization(organizationId: string): Promise<EffectiveBranding> {
    return (await this.load(organizationId)).effective;
  }

  /**
   * Branding for a hostname, before anyone signs in. The hostname only chooses
   * what the login page looks like — it never grants access to anything: signing
   * in still needs credentials, and after sign-in branding follows the account.
   */
  async forHost(host: string | null | undefined): Promise<{ branding: EffectiveBranding; source: BrandingSource }> {
    const owner = await this.domains.organizationForHost(host);
    if (!owner) return { branding: this.platformDefault(), source: 'platform' };
    // A partner's domain shows the partner's brand (the pre-login page; nothing is granted by it).
    if (isPartnerOwnerKey(owner)) return { branding: (await this.load(owner)).effective, source: 'custom_domain' };
    return { branding: await this.forOrganization(owner), source: 'custom_domain' };
  }

  /**
   * What the product is called in messages the server writes itself (push
   * notifications, the assistant): the organization's product in white label,
   * HaiVE's name otherwise. Never throws: a message must not fail over its wording.
   */
  async productIdentity(organizationId: string | undefined | null): Promise<{ name: string; whiteLabel: boolean; iconUrl?: string }> {
    const haive = { name: 'Haive', whiteLabel: false };
    if (!organizationId) return haive;
    try {
      const effective = await this.forOrganization(organizationId);
      const name = effective.applicationName.trim();
      if (effective.mode !== 'white_label' || !name) return haive;
      const base = (this.config.get<string>('branding.publicApiBaseUrl') ?? '').replace(/\/+$/, '');
      const icon = effective.assets.faviconUrl ?? effective.assets.logoUrl;
      return { name, whiteLabel: true, iconUrl: icon && /^https:\/\//i.test(base) ? `${base}${icon}` : undefined };
    } catch (err) {
      this.logger.warn(`Product name unavailable (org=${organizationId}): ${(err as Error).message}`);
      return haive;
    }
  }

  /** What the customer's read-only "Your branding" page shows. Safe to send to the organization's own members. */
  async assignmentForOrganization(organizationId: string) {
    const resolved = await this.load(organizationId);
    const keys = [organizationId, ...(resolved.ownerKey && resolved.ownerKey !== organizationId ? [resolved.ownerKey] : [])];
    const domains = await this.domains.verifiedDomainsFor(keys);
    return {
      origin: resolved.origin,
      managedBy: 'haive' as const,
      partner: resolved.partner ? { companyName: resolved.partner.companyName } : null,
      branding: resolved.effective,
      published: resolved.effective.version > 0,
      /** Rollback switch: when true the old self-service editor is shown again. */
      customerEditing: this.config.get<boolean>('branding.customerEditingEnabled') === true,
      domains,
    };
  }

  async emailBrand(organizationId: string | undefined | null): Promise<EmailBrand> {
    if (!organizationId) return { ...HAIVE_EMAIL_BRAND };
    const resolved = await this.load(organizationId);
    const { effective, email, caps } = resolved;
    const appUrl =
      (await this.domains.primaryAppUrl(organizationId)) ??
      (resolved.ownerKey && resolved.ownerKey !== organizationId ? await this.domains.primaryAppUrl(resolved.ownerKey) : undefined);
    const base = (this.config.get<string>('branding.publicApiBaseUrl') ?? '').replace(/\/+$/, '');
    // Mail clients fetch images themselves, so a logo needs an absolute https address.
    const assetUrl = (path: string) => (/^https:\/\//i.test(base) ? `${base}${path}` : undefined);
    return computeEmailBrand(effective, email, caps, assetUrl, appUrl);
  }

  /**
   * How the organization's PDF reports and documents are branded. HaiVE-branded
   * organizations (and anything that fails) keep HaiVE's look, exactly as
   * before; co-branded and white-label ones get their name, published logo and
   * primary colour, credited as the app is. Never throws: a report must not
   * fail over its header.
   */
  async documentBrand(organizationId: string | undefined | null): Promise<PdfBrand> {
    if (!organizationId) return HAIVE_PDF_BRAND;
    try {
      const { effective, ownerKey } = await this.load(organizationId);
      if (effective.mode === 'haive' || !ownerKey) return HAIVE_PDF_BRAND;
      const name = (effective.mode === 'white_label' ? effective.applicationName : (effective.companyName ?? effective.applicationName)).trim() || HAIVE_PDF_BRAND.name;
      const logoId = assetIdFromPath(effective.assets.logoUrl);
      const logo = logoId ? await this.assets.dataUriForOrganization(ownerKey, logoId, PDF_IMAGE_TYPES) : undefined;
      const credit = effective.mode === 'co_branded' ? ' with HaiVE' : effective.attribution.showPoweredBy ? ' · Powered by HaiVE' : '';
      return { name, accentHex: effective.theme.palette.primary, logoDataUri: logo ?? null, nameBesideLogo: false, footer: `${name}${credit}` };
    } catch (err) {
      this.logger.warn(`Document branding unavailable (org=${organizationId}): ${(err as Error).message}`);
      return HAIVE_PDF_BRAND;
    }
  }

  /** After a publish or rollback; the next read sees the new version. */
  invalidate(): void {
    this.cache.clear();
  }

  private load(key: string): Promise<Resolved> {
    return this.cache.get(key, () => (isPartnerOwnerKey(key) ? this.loadPartner(key) : this.loadOrganization(key)));
  }

  private async loadOrganization(organizationId: string): Promise<Resolved> {
    const [org, branding, caps] = await Promise.all([
      this.orgModel.findById(organizationId).select({ name: 1, status: 1, partnerId: 1 }).lean().exec(),
      this.brandingModel.findOne({ organizationId }).select({ published: 1, publishedVersion: 1 }).lean().exec(),
      this.entitlements.capabilities(organizationId),
    ]);
    // A suspended or archived organization shows nothing of its own.
    if (!org || isOrganizationBlocked(org.status)) {
      return { effective: this.platformDefault(), email: { showLogo: true }, caps, ownerKey: null, origin: 'platform' };
    }

    // 1. The organization's own published branding (an explicit override).
    if (branding?.published) {
      const effective = computeEffectiveBranding(branding.published, caps, {
        version: branding.publishedVersion ?? 0,
        organizationName: org.name,
        assetUrl: publicAssetPath,
      });
      return { effective, email: branding.published.email ?? { showLogo: true }, caps, ownerKey: organizationId, origin: 'organization' };
    }

    // 2. Its partner's published branding, while the partner is active.
    if (org.partnerId && isValidObjectId(org.partnerId)) {
      const key = partnerOwnerKey(org.partnerId);
      const [partner, partnerBranding, partnerCaps] = await Promise.all([
        this.partnerModel.findById(org.partnerId).select({ companyName: 1, status: 1 }).lean().exec(),
        this.brandingModel.findOne({ organizationId: key }).select({ published: 1, publishedVersion: 1 }).lean().exec(),
        this.entitlements.capabilities(key),
      ]);
      if (partner?.status === 'active' && partnerBranding?.published) {
        const effective = computeEffectiveBranding(partnerBranding.published, partnerCaps, {
          version: partnerBranding.publishedVersion ?? 0,
          organizationName: partner.companyName,
          assetUrl: publicAssetPath,
        });
        return {
          effective,
          email: partnerBranding.published.email ?? { showLogo: true },
          caps: partnerCaps,
          ownerKey: key,
          origin: 'partner',
          partner: { id: org.partnerId, companyName: partner.companyName },
        };
      }
    }

    // 3. HaiVE's default.
    const effective = computeEffectiveBranding(null, caps, { version: 0, organizationName: org.name, assetUrl: publicAssetPath });
    return { effective, email: { showLogo: true }, caps, ownerKey: organizationId, origin: 'platform' };
  }

  private async loadPartner(key: string): Promise<Resolved> {
    const id = partnerIdFromOwnerKey(key);
    const caps = await this.entitlements.capabilities(key);
    const empty: Resolved = { effective: this.platformDefault(), email: { showLogo: true }, caps, ownerKey: null, origin: 'platform' };
    if (!isValidObjectId(id)) return empty;
    const [partner, branding] = await Promise.all([
      this.partnerModel.findById(id).select({ companyName: 1, status: 1 }).lean().exec(),
      this.brandingModel.findOne({ organizationId: key }).select({ published: 1, publishedVersion: 1 }).lean().exec(),
    ]);
    if (!partner || partner.status !== 'active' || !branding?.published) return empty;
    const effective = computeEffectiveBranding(branding.published, caps, { version: branding.publishedVersion ?? 0, organizationName: partner.companyName, assetUrl: publicAssetPath });
    return { effective, email: branding.published.email ?? { showLogo: true }, caps, ownerKey: key, origin: 'partner', partner: { id, companyName: partner.companyName } };
  }
}

type BrandingEmailSettings = NonNullable<OrganizationBranding['published']>['email'];
