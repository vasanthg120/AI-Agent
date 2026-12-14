import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { isPartnerOwnerKey, partnerIdFromOwnerKey } from '../partners/partner.constants';
import { Partner, PartnerDocument } from '../partners/schemas/partner.schema';
import { MAX_NAV_OVERRIDES, NAV_ID_PATTERN } from './branding.constants';
import { BrandingAssetsService } from './branding-assets.service';
import { BrandingAuditService } from './branding-audit.service';
import { BrandingEntitlementService } from './branding-entitlement.service';
import {
  OrganizationBranding,
  OrganizationBrandingDocument,
  BrandingStatus,
} from './schemas/organization-branding.schema';
import {
  OrganizationBrandingVersion,
  OrganizationBrandingVersionDocument,
} from './schemas/organization-branding-version.schema';
import { BrandingAsset, BrandingAssetDocument } from './schemas/branding-asset.schema';
import { TenantBrandingResolver } from './tenant-branding.resolver';
import {
  BrandingConfig,
  ContrastCheck,
  HAIVE_THEME,
  blockingContrastFailures,
  completeBrandingConfig,
  contrastChecks,
  defaultBrandingConfig,
  referencedAssetIds,
} from './theme/brand-config';
import { BrandingCapabilities } from './theme/effective-branding';

export interface PublishProblem {
  field: string;
  message: string;
  /** 'plan' problems go away with an upgrade; 'content' ones by changing the draft. */
  kind: 'plan' | 'content';
}

export interface BrandingState {
  draft: BrandingConfig;
  draftRevision: number;
  draftUpdatedAt?: Date;
  published: BrandingConfig | null;
  publishedVersion: number;
  publishedAt?: Date;
  status: BrandingStatus;
  capabilities: BrandingCapabilities;
  contrast: ContrastCheck[];
  publishProblems: PublishProblem[];
}

const SECTIONS = ['mode', 'companyName', 'applicationName', 'tagline', 'description', 'theme', 'assets', 'attribution', 'navigation', 'welcome', 'email', 'support'] as const;

// Draft → publish → (rollback) for one organization's branding. Editing only
// ever touches the draft; people see a change when an administrator publishes
// it, and every publish is a version that can be restored.
@Injectable()
export class BrandingService {
  constructor(
    @InjectModel(OrganizationBranding.name) private readonly brandingModel: Model<OrganizationBrandingDocument>,
    @InjectModel(OrganizationBrandingVersion.name) private readonly versionModel: Model<OrganizationBrandingVersionDocument>,
    @InjectModel(BrandingAsset.name) private readonly assetModel: Model<BrandingAssetDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    private readonly assets: BrandingAssetsService,
    private readonly entitlements: BrandingEntitlementService,
    private readonly audit: BrandingAuditService,
    private readonly resolver: TenantBrandingResolver,
  ) {}

  /**
   * `capsOverride` is for platform administrators viewing an organization they
   * haven't edited yet: what they could publish for it, not what its plan allows.
   */
  async getState(organizationId: string, capsOverride?: BrandingCapabilities): Promise<BrandingState> {
    const doc = await this.ensure(organizationId);
    const caps = capsOverride ?? (await this.capsFor(organizationId));
    return this.state(doc, caps);
  }

  async saveDraft(organizationId: string, userId: string, config: BrandingConfig, expectedRevision: number): Promise<BrandingState> {
    const clean = this.sanitize(config);
    await this.assets.assertUsable(organizationId, clean.assets);
    const before = await this.ensure(organizationId);
    const updated = await this.brandingModel
      .findOneAndUpdate(
        { organizationId, draftRevision: expectedRevision },
        { $set: { draft: clean, draftUpdatedBy: userId, draftUpdatedAt: new Date() }, $inc: { draftRevision: 1 } },
        { new: true },
      )
      .exec();
    if (!updated) throw this.staleDraft();
    void this.audit.record(organizationId, userId, 'branding.draft_saved', {
      revision: updated.draftRevision,
      changed: changedSections(before.draft, clean),
    });
    return this.state(updated, await this.capsFor(organizationId));
  }

  /** Back to what is live (or Haive's defaults if nothing was ever published). */
  async discardDraft(organizationId: string, userId: string): Promise<BrandingState> {
    const doc = await this.ensure(organizationId);
    const draft = doc.published ? completeBrandingConfig(doc.published) : defaultBrandingConfig(await this.ownerName(organizationId));
    const updated = await this.brandingModel
      .findOneAndUpdate({ organizationId }, { $set: { draft, draftUpdatedBy: userId, draftUpdatedAt: new Date() }, $inc: { draftRevision: 1 } }, { new: true })
      .exec();
    void this.audit.record(organizationId, userId, 'branding.draft_discarded', { revision: updated!.draftRevision });
    return this.state(updated!, await this.capsFor(organizationId));
  }

  async publish(organizationId: string, userId: string, expectedRevision: number): Promise<BrandingState> {
    const doc = await this.ensure(organizationId);
    if (doc.draftRevision !== expectedRevision) throw this.staleDraft();
    const draft = completeBrandingConfig(doc.draft);
    const published = doc.published ? completeBrandingConfig(doc.published) : null;
    if (published && JSON.stringify(published) === JSON.stringify(draft)) {
      throw new BadRequestException('Nothing has changed since the last publish.');
    }
    const caps = await this.capsFor(organizationId);
    await this.assets.assertUsable(organizationId, draft.assets);
    const problems = this.problems(draft, caps);
    if (problems.length) {
      throw new UnprocessableEntityException({ message: 'The draft can’t be published yet.', problems });
    }
    const updated = await this.makeLive(organizationId, userId, doc, draft, 'publish');
    void this.audit.record(organizationId, userId, 'branding.published', {
      version: updated.publishedVersion,
      mode: draft.mode,
      changed: changedSections(published ?? defaultBrandingConfig(), draft),
    });
    return this.state(updated, caps);
  }

  async listVersions(organizationId: string) {
    const versions = await this.versionModel
      .find({ organizationId })
      .sort({ version: -1 })
      .limit(50)
      .select({ version: 1, publishedBy: 1, publishedAt: 1, source: 1, restoredFrom: 1, 'config.mode': 1, 'config.applicationName': 1, 'config.companyName': 1 })
      .lean()
      .exec();
    return versions.map((v) => ({
      version: v.version,
      publishedAt: v.publishedAt,
      publishedBy: v.publishedBy,
      source: v.source,
      restoredFrom: v.restoredFrom,
      mode: v.config?.mode,
      name: v.config?.applicationName || v.config?.companyName,
    }));
  }

  async getVersion(organizationId: string, version: number): Promise<BrandingConfig> {
    const found = await this.versionModel.findOne({ organizationId, version }).lean().exec();
    if (!found) throw new NotFoundException('That version doesn’t exist.');
    return completeBrandingConfig(found.config);
  }

  /** Publishes an earlier version again, as a new version; the draft becomes that version too. */
  async rollback(organizationId: string, userId: string, version: number): Promise<BrandingState> {
    const doc = await this.ensure(organizationId);
    const config = structuredClone(await this.getVersion(organizationId, version));
    // Images deleted since then are dropped rather than left pointing at nothing.
    const ids = referencedAssetIds(config).filter(isValidObjectId);
    const existing = new Set((await this.assetModel.find({ _id: { $in: ids }, organizationId }).select({ _id: 1 }).lean().exec()).map((a) => String(a._id)));
    for (const slot of Object.keys(config.assets) as (keyof BrandingConfig['assets'])[]) {
      if (config.assets[slot] && !existing.has(config.assets[slot]!)) delete config.assets[slot];
    }
    const caps = await this.capsFor(organizationId);
    const problems = this.problems(config, caps);
    if (problems.length) {
      throw new UnprocessableEntityException({ message: `Version ${version} can’t be restored on the current plan.`, problems });
    }
    const updated = await this.makeLive(organizationId, userId, doc, config, 'rollback', version);
    void this.audit.record(organizationId, userId, 'branding.rolled_back', { restoredFrom: version, version: updated.publishedVersion });
    return this.state(updated, caps);
  }

  /** What stops this config from going live on this plan. Empty = publishable. */
  problems(config: BrandingConfig, caps: BrandingCapabilities): PublishProblem[] {
    const problems: PublishProblem[] = [];
    const plan = (field: string, message: string) => problems.push({ field, message, kind: 'plan' });
    const content = (field: string, message: string) => problems.push({ field, message, kind: 'content' });
    const branded = config.mode !== 'haive';

    if (!caps.modes.includes(config.mode)) {
      plan('mode', config.mode === 'white_label' ? 'White-label isn’t included in your plan.' : 'Co-branding isn’t included in your plan.');
    }
    if (config.mode === 'white_label' && !config.attribution.showPoweredBy && !caps.removeAttribution) {
      plan('attribution.showPoweredBy', 'Hiding “Powered by Haive” isn’t included in your plan.');
    }
    if (branded && !caps.customTheme) {
      const limited = { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette, primary: config.theme.palette.primary } };
      if (JSON.stringify(limited) !== JSON.stringify(config.theme)) {
        plan('theme', 'Your plan includes the primary colour only. Reset the other theme settings or upgrade for a full custom theme.');
      }
    }
    if (branded && !caps.customOnboarding && (config.welcome.title || config.welcome.message || config.assets.loginImage)) {
      plan('welcome', 'Custom onboarding (welcome message and login image) isn’t included in your plan.');
    }
    if (branded && !caps.customEmail && (config.email.senderName || config.email.replyTo || config.email.footerText)) {
      plan('email', 'Email branding (sender name, reply-to and footer) isn’t included in your plan.');
    }

    if (branded && !config.companyName?.trim() && !config.applicationName?.trim()) {
      content('companyName', 'Add a company or application name.');
    }
    if (branded && !config.assets.logo) content('assets.logo', 'Upload a logo.');
    for (const failure of blockingContrastFailures(config.theme.palette)) {
      content('theme.palette', `${failure.pair} contrast is ${failure.ratio}:1 — at least ${failure.minimum}:1 is needed so text stays readable.`);
    }
    return problems;
  }

  // ---------------------------------------------------------------------------------------

  /** The organization's branding document, created with Haive's defaults on first use. */
  private async ensure(organizationId: string): Promise<OrganizationBrandingDocument> {
    const existing = await this.brandingModel.findOne({ organizationId }).exec();
    if (existing) return existing;
    const name = await this.ownerName(organizationId);
    if (name === undefined) throw new NotFoundException(isPartnerOwnerKey(organizationId) ? 'Partner not found.' : 'Organization not found.');
    try {
      const owner = isPartnerOwnerKey(organizationId) ? { scope: 'partner' as const, partnerId: partnerIdFromOwnerKey(organizationId) } : {};
      return await this.brandingModel.create({ organizationId, ...owner, draft: defaultBrandingConfig(name) });
    } catch (err) {
      // Two first requests at once: the unique index keeps one; use it.
      if ((err as { code?: number }).code === 11000) return (await this.brandingModel.findOne({ organizationId }).exec())!;
      throw err;
    }
  }

  /** Capabilities to validate against while managing: a partner's grants, an organization's plan (or Super Admin grant). */
  private capsFor(key: string): Promise<BrandingCapabilities> {
    return isPartnerOwnerKey(key) ? this.entitlements.managementCapabilities(key) : this.entitlements.capabilities(key);
  }

  /** The organization's or partner's name; undefined when it doesn't exist. */
  private async ownerName(key: string): Promise<string | undefined> {
    if (isPartnerOwnerKey(key)) {
      const id = partnerIdFromOwnerKey(key);
      if (!isValidObjectId(id)) return undefined;
      return (await this.partnerModel.findById(id).select({ companyName: 1 }).lean().exec())?.companyName;
    }
    if (!isValidObjectId(key)) return undefined;
    return (await this.orgModel.findById(key).select({ name: 1 }).lean().exec())?.name;
  }

  private async makeLive(
    organizationId: string,
    userId: string,
    doc: OrganizationBrandingDocument,
    config: BrandingConfig,
    source: 'publish' | 'rollback',
    restoredFrom?: number,
  ): Promise<OrganizationBrandingDocument> {
    const version = doc.publishedVersion + 1;
    const publishedAt = new Date();
    try {
      // The unique {organizationId, version} index makes two simultaneous publishes
      // of the same version impossible: the second fails here and changes nothing.
      await this.versionModel.create({ organizationId, version, config, publishedBy: userId, publishedAt, source, restoredFrom });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ConflictException('Someone else just published. Reload to see the latest version.');
      throw err;
    }
    const set: Record<string, unknown> = { published: config, publishedVersion: version, publishedBy: userId, publishedAt };
    const update: Record<string, unknown> = { $set: set };
    if (source === 'rollback') {
      set.draft = config;
      set.draftUpdatedBy = userId;
      set.draftUpdatedAt = publishedAt;
      update.$inc = { draftRevision: 1 };
    }
    const updated = await this.brandingModel.findOneAndUpdate({ organizationId, publishedVersion: doc.publishedVersion }, update, { new: true }).exec();
    if (!updated) throw new ConflictException('Someone else just published. Reload to see the latest version.');
    this.resolver.invalidate();
    return updated;
  }

  /** What the class-validator DTO can't express: the navigation maps. Returns a plain, trimmed copy. */
  private sanitize(input: BrandingConfig): BrandingConfig {
    const config = JSON.parse(JSON.stringify(input)) as BrandingConfig;
    const labels: Record<string, string> = {};
    const entries = Object.entries(config.navigation?.labels ?? {});
    if (entries.length > MAX_NAV_OVERRIDES) throw new BadRequestException(`At most ${MAX_NAV_OVERRIDES} navigation labels can be changed.`);
    for (const [key, value] of entries) {
      if (!NAV_ID_PATTERN.test(key)) throw new BadRequestException(`“${key}” isn’t a navigation item.`);
      if (typeof value !== 'string') throw new BadRequestException('Navigation labels must be text.');
      const label = value.trim();
      if (!label) continue;
      if (label.length > 40 || /[\r\n<>]/.test(label)) throw new BadRequestException('Navigation labels are one line of at most 40 characters, without < or >.');
      labels[key] = label;
    }
    const hidden = [...new Set(config.navigation?.hidden ?? [])];
    if (hidden.some((id) => !NAV_ID_PATTERN.test(id))) throw new BadRequestException('Unknown navigation item.');
    config.navigation = { labels, hidden };
    for (const key of ['companyName', 'applicationName', 'tagline', 'description'] as const) {
      const value = config[key]?.trim();
      if (value) config[key] = value;
      else delete config[key];
    }
    for (const key of ['title', 'message'] as const) {
      const value = config.welcome[key]?.trim();
      if (value) config.welcome[key] = value;
      else delete config.welcome[key];
    }
    for (const key of ['senderName', 'replyTo', 'footerText'] as const) {
      const value = config.email[key]?.trim();
      if (value) config.email[key] = key === 'replyTo' ? value.toLowerCase() : value;
      else delete config.email[key];
    }
    for (const slot of Object.keys(config.assets) as (keyof BrandingConfig['assets'])[]) {
      if (!config.assets[slot]) delete config.assets[slot];
    }
    const support: NonNullable<BrandingConfig['support']> = {};
    for (const key of ['email', 'website', 'privacyUrl', 'termsUrl'] as const) {
      const value = config.support?.[key]?.trim();
      if (value) support[key] = key === 'email' ? value.toLowerCase() : value;
    }
    config.support = support;
    for (const key of Object.keys(config.theme.palette) as (keyof BrandingConfig['theme']['palette'])[]) {
      const value = config.theme.palette[key];
      if (value) config.theme.palette[key] = value.toLowerCase();
      else delete (config.theme.palette as Partial<BrandingConfig['theme']['palette']>)[key];
    }
    return config;
  }

  private state(doc: OrganizationBrandingDocument, caps: BrandingCapabilities): BrandingState {
    // Complete configs both ways: what is stored may lack empty sections.
    const draft = completeBrandingConfig(doc.draft);
    const published = doc.published ? completeBrandingConfig(doc.published) : null;
    const status: BrandingStatus = !published ? 'unpublished' : JSON.stringify(published) === JSON.stringify(draft) ? 'published' : 'changes_pending';
    return {
      draft,
      draftRevision: doc.draftRevision,
      draftUpdatedAt: doc.draftUpdatedAt,
      published,
      publishedVersion: doc.publishedVersion,
      publishedAt: doc.publishedAt,
      status,
      capabilities: caps,
      contrast: contrastChecks(draft.theme.palette),
      publishProblems: this.problems(draft, caps),
    };
  }

  private staleDraft() {
    return new ConflictException('The draft was changed by someone else since you opened it. Reload to see their changes.');
  }
}

function changedSections(before: BrandingConfig, after: BrandingConfig): string[] {
  return SECTIONS.filter((key) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
}
