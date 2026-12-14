import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, isValidObjectId } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { BrandingEntitlementService } from '../branding/branding-entitlement.service';
import { CustomDomainService } from '../branding/domains/custom-domain.service';
import { TenantBrandingResolver } from '../branding/tenant-branding.resolver';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { CreatePartnerDto, ListPartnersQueryDto, UpdatePartnerDto } from './dto/partner.dto';
import { PartnerBrandingModel, PartnerStatus, partnerOwnerKey } from './partner.constants';
import { Partner, PartnerBrandingGrants, PartnerCommission, PartnerCommercial, PartnerDocument } from './schemas/partner.schema';

/** The grants a branding model implies, before the Super Admin adjusts any. */
export function defaultGrants(model: PartnerBrandingModel): PartnerBrandingGrants {
  const white = model === 'white_label';
  const branded = model !== 'haive';
  return {
    coBranding: branded,
    whiteLabel: white,
    removeAttribution: white,
    customTheme: branded,
    customEmail: branded,
    customOnboarding: branded,
    customDomains: branded,
    maxCustomDomains: branded ? 5 : 0,
  };
}

const DEFAULT_COMMISSION: PartnerCommission = { type: 'none', value: 0, basis: 'net_of_refunds_and_tax', status: 'active' };

export interface PartnerView {
  id: string;
  companyName: string;
  slug: string;
  contactPerson?: string;
  contactEmail: string;
  contactPhone?: string;
  website?: string;
  country?: string;
  type: string;
  brandingModel: string;
  status: PartnerStatus;
  grants: PartnerBrandingGrants;
  commercial: PartnerCommercial;
  commission: PartnerCommission;
  notes: string;
  suspendedAt?: Date;
  suspendedReason?: string;
  createdAt?: Date;
  updatedAt?: Date;
  customerCount?: number;
}

export function toPartnerView(p: PartnerDocument | (Partner & { _id: unknown; createdAt?: Date; updatedAt?: Date }), customerCount?: number): PartnerView {
  const doc = p as unknown as PartnerDocument & { createdAt?: Date; updatedAt?: Date };
  return {
    id: String(doc._id),
    companyName: doc.companyName,
    slug: doc.slug,
    contactPerson: doc.contactPerson,
    contactEmail: doc.contactEmail,
    contactPhone: doc.contactPhone,
    website: doc.website,
    country: doc.country,
    type: doc.type,
    brandingModel: doc.brandingModel,
    status: doc.status,
    grants: doc.grants,
    commercial: { ...(doc.commercial ?? {}), allowedFeatures: doc.commercial?.allowedFeatures ?? [] },
    commission: { ...DEFAULT_COMMISSION, ...(doc.commission ?? {}) },
    notes: doc.notes ?? '',
    suspendedAt: doc.suspendedAt,
    suspendedReason: doc.suspendedReason,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    customerCount,
  };
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Partner records and their lifecycle. Everything here is reached only through the
// platform-admin API (partner-admin). A partner that is not 'active' stops serving
// its branding and domains immediately (see TenantBrandingResolver and
// BrandingEntitlementService), without anything being deleted.
@Injectable()
export class PartnersService {
  constructor(
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    private readonly audit: AuditService,
    private readonly resolver: TenantBrandingResolver,
    private readonly entitlements: BrandingEntitlementService,
    private readonly domains: CustomDomainService,
  ) {}

  async create(dto: CreatePartnerDto, adminId: string): Promise<PartnerView> {
    const grants = { ...defaultGrants(dto.brandingModel), ...stripUndefined(dto.grants) };
    this.assertGrantsCoherent(dto.brandingModel, grants);
    const slug = await this.uniqueSlug(dto.companyName);
    const created = await this.partnerModel.create({
      companyName: dto.companyName.trim(),
      slug,
      contactPerson: dto.contactPerson?.trim() || undefined,
      contactEmail: dto.contactEmail.trim().toLowerCase(),
      contactPhone: dto.contactPhone?.trim() || undefined,
      website: dto.website?.trim() || undefined,
      country: dto.country?.trim() || undefined,
      type: dto.type,
      brandingModel: dto.brandingModel,
      // A partner can only be created as pending or active; suspending/terminating has its own audited path.
      status: dto.status === 'active' ? 'active' : 'pending',
      grants,
      commercial: this.commercial(undefined, dto.commercial),
      commission: this.commission(undefined, dto.commission),
      notes: dto.notes ?? '',
      createdBy: adminId,
    });
    this.record(created.id, adminId, 'partner.created', { companyName: created.companyName, status: created.status });
    return toPartnerView(created);
  }

  async update(id: string, dto: UpdatePartnerDto, adminId: string): Promise<PartnerView> {
    const partner = await this.mustFind(id);
    if (partner.status === 'terminated') throw new BadRequestException('A terminated partner can’t be edited.');
    const before = JSON.stringify(toPartnerView(partner));

    for (const key of ['companyName', 'contactPerson', 'contactPhone', 'website', 'country', 'type', 'notes'] as const) {
      if (dto[key] !== undefined) (partner as unknown as Record<string, unknown>)[key] = typeof dto[key] === 'string' ? (dto[key] as string).trim() : dto[key];
    }
    if (dto.contactEmail !== undefined) partner.contactEmail = dto.contactEmail.trim().toLowerCase();

    if (dto.brandingModel && dto.brandingModel !== partner.brandingModel) {
      // Changing the model re-derives what the partner may use, unless the same request sets grants explicitly.
      partner.brandingModel = dto.brandingModel;
      partner.grants = { ...defaultGrants(dto.brandingModel), ...stripUndefined(dto.grants) };
    } else if (dto.grants) {
      partner.grants = { ...partner.grants, ...stripUndefined(dto.grants) };
    }
    this.assertGrantsCoherent(partner.brandingModel, partner.grants);
    if (dto.commercial) partner.commercial = this.commercial(partner.commercial, dto.commercial);
    if (dto.commission) partner.commission = this.commission(partner.commission, dto.commission);
    partner.markModified('grants');
    partner.markModified('commercial');
    partner.markModified('commission');
    partner.updatedBy = adminId;
    await partner.save();
    this.invalidate();

    const after = toPartnerView(partner);
    this.record(id, adminId, 'partner.updated', { changed: changedKeys(JSON.parse(before) as Record<string, unknown>, after as unknown as Record<string, unknown>) });
    return after;
  }

  async get(id: string): Promise<PartnerView> {
    const partner = await this.mustFind(id);
    const customerCount = await this.orgModel.countDocuments({ partnerId: id }).exec();
    return toPartnerView(partner, customerCount);
  }

  async list(query: ListPartnersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const filter: FilterQuery<PartnerDocument> = {};
    if (query.status) filter.status = query.status;
    if (query.type) filter.type = query.type;
    if (query.search?.trim()) {
      const rx = new RegExp(escapeRegex(query.search.trim()), 'i');
      filter.$or = [{ companyName: rx }, { contactEmail: rx }, { contactPerson: rx }, { slug: rx }];
    }
    const [items, total] = await Promise.all([
      this.partnerModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).exec(),
      this.partnerModel.countDocuments(filter).exec(),
    ]);
    const ids = items.map((p) => String(p._id));
    const counts = ids.length
      ? await this.orgModel.aggregate<{ _id: string; n: number }>([{ $match: { partnerId: { $in: ids } } }, { $group: { _id: '$partnerId', n: { $sum: 1 } } }]).exec()
      : [];
    const byId = new Map(counts.map((c) => [c._id, c.n]));
    return { items: items.map((p) => toPartnerView(p, byId.get(String(p._id)) ?? 0)), total, page, limit };
  }

  async activate(id: string, adminId: string): Promise<PartnerView> {
    const partner = await this.mustFind(id);
    if (partner.status === 'terminated') throw new BadRequestException('A terminated partner can’t be reactivated. Create a new partner instead.');
    if (partner.status === 'active') return toPartnerView(partner);
    const previous = partner.status;
    partner.status = 'active';
    partner.suspendedAt = undefined;
    partner.suspendedReason = undefined;
    partner.updatedBy = adminId;
    await partner.save();
    this.invalidate();
    this.record(id, adminId, 'partner.activated', { from: previous });
    return toPartnerView(partner);
  }

  async suspend(id: string, adminId: string, reason?: string): Promise<PartnerView> {
    return this.deactivate(id, adminId, 'suspended', reason);
  }

  async terminate(id: string, adminId: string, reason?: string): Promise<PartnerView> {
    return this.deactivate(id, adminId, 'terminated', reason);
  }

  /** Throws unless the partner exists. Used by every partner-scoped admin route before touching anything. */
  async mustFind(id: string): Promise<PartnerDocument> {
    if (!isValidObjectId(id)) throw new NotFoundException('Partner not found.');
    const partner = await this.partnerModel.findById(id).exec();
    if (!partner) throw new NotFoundException('Partner not found.');
    return partner;
  }

  /** The partner's branding model follows what its published branding actually is. */
  async syncBrandingModel(partnerId: string, mode: PartnerBrandingModel): Promise<void> {
    await this.partnerModel.updateOne({ _id: partnerId, brandingModel: { $ne: mode } }, { $set: { brandingModel: mode } }).exec();
  }

  /** Cleared after anything that changes how a partner's branding or domains resolve. */
  invalidate(): void {
    this.resolver.invalidate();
    this.entitlements.forget();
    this.domains.clearCache();
  }

  record(partnerId: string, adminId: string, action: string, details: Record<string, unknown> = {}): void {
    void this.audit.log({
      userId: `platform:${adminId}`,
      organizationId: partnerOwnerKey(partnerId),
      method: 'EVENT',
      route: '/v1/admin/partners',
      statusCode: 200,
      durationMs: 0,
      action,
      metadata: details,
    });
  }

  // ---------------------------------------------------------------------------------------

  private async deactivate(id: string, adminId: string, status: 'suspended' | 'terminated', reason?: string): Promise<PartnerView> {
    const partner = await this.mustFind(id);
    if (partner.status === status) return toPartnerView(partner);
    if (partner.status === 'terminated') throw new BadRequestException('This partner is already terminated.');
    const previous = partner.status;
    partner.status = status;
    partner.suspendedAt = new Date();
    partner.suspendedReason = reason?.trim() || undefined;
    partner.updatedBy = adminId;
    await partner.save();
    this.invalidate();
    this.record(id, adminId, status === 'suspended' ? 'partner.suspended' : 'partner.terminated', { from: previous, reason: partner.suspendedReason });
    return toPartnerView(partner);
  }

  private assertGrantsCoherent(model: PartnerBrandingModel, grants: PartnerBrandingGrants): void {
    if (model === 'white_label' && !grants.whiteLabel) throw new BadRequestException('A white-label partner needs the white-label grant.');
    if (model === 'co_branded' && !grants.coBranding && !grants.whiteLabel) throw new BadRequestException('A co-branded partner needs the co-branding grant.');
    if (grants.maxCustomDomains > 0 && !grants.customDomains) throw new BadRequestException('Custom domains are switched off for this partner, so the domain limit must be 0.');
  }

  private commercial(current: PartnerCommercial | undefined, input: Partial<PartnerCommercial> | undefined): PartnerCommercial {
    const merged = { allowedFeatures: [], ...(current ?? {}), ...stripUndefined(input) } as PartnerCommercial;
    if (merged.currency) merged.currency = merged.currency.toUpperCase();
    merged.allowedFeatures = [...new Set((merged.allowedFeatures ?? []).map((f) => f.trim()).filter(Boolean))];
    return merged;
  }

  private commission(current: PartnerCommission | undefined, input: { type: PartnerCommission['type']; value: number; basis: PartnerCommission['basis']; status?: PartnerCommission['status']; startDate?: string; endDate?: string } | undefined): PartnerCommission {
    if (!input) return { ...DEFAULT_COMMISSION, ...(current ?? {}) };
    if (input.type === 'percentage' && input.value > 100) throw new BadRequestException('A percentage commission can’t exceed 100.');
    const start = input.startDate ? new Date(input.startDate) : undefined;
    const end = input.endDate ? new Date(input.endDate) : undefined;
    if (start && end && end < start) throw new BadRequestException('The commission end date is before its start date.');
    return { type: input.type, value: input.type === 'none' ? 0 : input.value, basis: input.basis, status: input.status ?? current?.status ?? 'active', startDate: start, endDate: end };
  }

  private async uniqueSlug(name: string): Promise<string> {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'partner';
    let slug = base;
    for (let i = 2; await this.partnerModel.exists({ slug }); i++) {
      if (i > 50) throw new ConflictException('Couldn’t generate a unique partner identifier.');
      slug = `${base}-${i}`;
    }
    return slug;
  }
}

function stripUndefined<T extends object>(input: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(input ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return Object.keys(after).filter((k) => !['updatedAt', 'customerCount'].includes(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
}
