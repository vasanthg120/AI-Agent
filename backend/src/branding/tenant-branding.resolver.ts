import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { HAIVE_PDF_BRAND, PdfBrand } from '../common/pdf/branded-pdf';
import { ShortCache } from '../common/short-cache';
import { Organization, OrganizationDocument, isOrganizationBlocked } from '../organizations/schemas/organization.schema';
import { BrandingAssetsService } from './branding-assets.service';
import { BrandingEntitlementService } from './branding-entitlement.service';
import { CustomDomainService } from './domains/custom-domain.service';
import { OrganizationBranding, OrganizationBrandingDocument } from './schemas/organization-branding.schema';
import { EmailBrand, EmailBrandResolver, HAIVE_EMAIL_BRAND } from '../mail/email-brand';
import { EffectiveBranding, UNRESTRICTED_CAPABILITIES, computeEffectiveBranding, computeEmailBrand } from './theme/effective-branding';

/** Where the browser fetches a published image from (relative to the API base). */
export const publicAssetPath = (assetId: string) => `/v1/branding/assets/${assetId}`;

export type BrandingSource = 'platform' | 'custom_domain' | 'organization';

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
  private readonly cache = new ShortCache<{ effective: EffectiveBranding; email: BrandingEmailSettings }>(30_000, 2000);

  constructor(
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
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
    const organizationId = await this.domains.organizationForHost(host);
    if (!organizationId) return { branding: this.platformDefault(), source: 'platform' };
    return { branding: await this.forOrganization(organizationId), source: 'custom_domain' };
  }

  async emailBrand(organizationId: string | undefined | null): Promise<EmailBrand> {
    if (!organizationId) return { ...HAIVE_EMAIL_BRAND };
    const [{ effective, email }, caps, appUrl] = await Promise.all([
      this.load(organizationId),
      this.entitlements.capabilities(organizationId),
      this.domains.primaryAppUrl(organizationId),
    ]);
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
      const { effective } = await this.load(organizationId);
      if (effective.mode === 'haive') return HAIVE_PDF_BRAND;
      const name = (effective.mode === 'white_label' ? effective.applicationName : (effective.companyName ?? effective.applicationName)).trim() || HAIVE_PDF_BRAND.name;
      const logoId = assetIdFromPath(effective.assets.logoUrl);
      const logo = logoId ? await this.assets.dataUriForOrganization(organizationId, logoId, PDF_IMAGE_TYPES) : undefined;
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

  private load(organizationId: string) {
    return this.cache.get(organizationId, async () => {
      const [org, branding, caps] = await Promise.all([
        this.orgModel.findById(organizationId).select({ name: 1, status: 1 }).lean().exec(),
        this.brandingModel.findOne({ organizationId }).select({ published: 1, publishedVersion: 1 }).lean().exec(),
        this.entitlements.capabilities(organizationId),
      ]);
      // A suspended or archived organization shows nothing of its own.
      if (!org || isOrganizationBlocked(org.status)) {
        return { effective: this.platformDefault(), email: { showLogo: true } };
      }
      const effective = computeEffectiveBranding(branding?.published ?? null, caps, {
        version: branding?.publishedVersion ?? 0,
        organizationName: org.name,
        assetUrl: publicAssetPath,
      });
      return { effective, email: branding?.published?.email ?? { showLogo: true } };
    });
  }
}

type BrandingEmailSettings = NonNullable<OrganizationBranding['published']>['email'];
