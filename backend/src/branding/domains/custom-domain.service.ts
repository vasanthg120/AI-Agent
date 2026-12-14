import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Resolver } from 'dns/promises';
import { Model, isValidObjectId } from 'mongoose';
import * as tls from 'tls';
import { ShortCache } from '../../common/short-cache';
import { isPartnerOwnerKey, partnerIdFromOwnerKey } from '../../partners/partner.constants';
import { assertPublicHttpUrl } from '../../common/security/ssrf-guard';
import { BrandingAuditService } from '../branding-audit.service';
import { BrandingEntitlementService } from '../branding-entitlement.service';
import { CustomDomain, CustomDomainDocument } from '../schemas/custom-domain.schema';
import {
  hostFromHeader,
  isPlatformDomain,
  normalizeDomain,
  verificationRecordName,
  verificationRecordValue,
} from './domain-name';

/** DNS and TLS are reached through these two, so tests can stand in for the internet. */
export interface DnsTxtResolver {
  resolveTxt(name: string): Promise<string[][]>;
}
export interface TlsProbeResult {
  ok: boolean;
  validTo?: Date;
  error?: string;
}
export interface TlsProber {
  probe(domain: string): Promise<TlsProbeResult>;
}
export const DNS_TXT_RESOLVER = Symbol('DNS_TXT_RESOLVER');
export const TLS_PROBER = Symbol('TLS_PROBER');

export function systemDnsResolver(): DnsTxtResolver {
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  return { resolveTxt: (name) => resolver.resolveTxt(name) };
}

/** A real TLS handshake with certificate validation for the name — nothing is sent after it. */
export function systemTlsProber(): TlsProber {
  return {
    async probe(domain: string): Promise<TlsProbeResult> {
      try {
        // Refuses names that resolve to this server's own network (SSRF guard).
        await assertPublicHttpUrl(`https://${domain}/`);
      } catch {
        return { ok: false, error: 'The domain points at a private network address.' };
      }
      return new Promise((resolve) => {
        const socket = tls.connect({ host: domain, port: 443, servername: domain, rejectUnauthorized: true, timeout: 8000 });
        const done = (result: TlsProbeResult) => {
          socket.destroy();
          resolve(result);
        };
        socket.once('secureConnect', () => {
          const cert = socket.getPeerCertificate();
          done({ ok: socket.authorized, validTo: cert?.valid_to ? new Date(cert.valid_to) : undefined });
        });
        socket.once('timeout', () => done({ ok: false, error: 'No answer on port 443 yet.' }));
        socket.once('error', (err: NodeJS.ErrnoException) =>
          done({ ok: false, error: err.code === 'ENOTFOUND' ? 'The domain doesn’t resolve yet.' : `No valid certificate yet (${err.code ?? err.message}).` }),
        );
      });
    },
  };
}

export interface CustomDomainView {
  id: string;
  domain: string;
  verificationStatus: CustomDomain['verificationStatus'];
  sslStatus: CustomDomain['sslStatus'];
  isPrimary: boolean;
  suspended: boolean;
  /** Owned by a partner rather than an organization. */
  partnerId?: string;
  verifiedAt?: Date;
  lastCheckedAt?: Date;
  lastCheckError?: string;
  sslCheckedAt?: Date;
  sslError?: string;
  sslExpiresAt?: Date;
  createdAt?: Date;
  dns: {
    verification: { type: 'TXT'; name: string; value: string };
    routing: { type: 'CNAME'; name: string; value: string } | null;
  };
}

// Absolute ceiling, whatever the plan says: domain records are cheap to create
// and each one is checked against DNS.
const MAX_DOMAINS_PER_ORGANIZATION = 20;

// An organization's custom domains, from claim to verified to served. A domain
// is only ever used — for branding, CORS or a certificate — once its DNS has
// proven control AND the organization's plan still includes custom domains.
@Injectable()
export class CustomDomainService {
  private readonly logger = new Logger(CustomDomainService.name);
  private readonly hostCache = new ShortCache<string | null>(30_000, 5000);

  constructor(
    @InjectModel(CustomDomain.name) private readonly domainModel: Model<CustomDomainDocument>,
    private readonly entitlements: BrandingEntitlementService,
    private readonly audit: BrandingAuditService,
    private readonly config: ConfigService,
    @Inject(DNS_TXT_RESOLVER) private readonly dns: DnsTxtResolver,
    @Inject(TLS_PROBER) private readonly tlsProber: TlsProber,
  ) {}

  /** The platform's own hostnames: configured ones plus those of CORS_ORIGIN and APP_URL. */
  platformHosts(): string[] {
    const hosts = new Set(this.config.get<string[]>('branding.platformHosts') ?? []);
    for (const url of [this.config.get<string>('corsOrigin'), this.config.get<string>('mail.appUrl')]) {
      const host = hostFromHeader(url);
      if (host) hosts.add(host);
    }
    const target = this.config.get<string>('branding.cnameTarget');
    if (target) hosts.add(target);
    return [...hosts];
  }

  async list(organizationId: string): Promise<CustomDomainView[]> {
    const domains = await this.domainModel.find({ organizationId }).sort({ isPrimary: -1, createdAt: 1 }).exec();
    return domains.map((d) => this.view(d));
  }

  /**
   * `organizationId` is an organization id, or a partner owner key. `opts.admin` is
   * a HaiVE Super Admin acting for the owner: the plan/grant doesn't gate adding
   * (what is *served* is still gated), but ownership is proved by DNS exactly the same.
   */
  async add(organizationId: string, userId: string, input: string, opts: { admin?: boolean } = {}): Promise<CustomDomainView> {
    if (!opts.admin) {
      const caps = await this.entitlements.capabilities(organizationId);
      if (!caps.customDomains.allowed) throw new ForbiddenException('Custom domains aren’t included in your current plan.');
    }
    const check = normalizeDomain(input);
    if (!check.ok) throw new BadRequestException(check.reason);
    const domain = check.domain;
    if (isPlatformDomain(domain, this.platformHosts())) throw new BadRequestException('That domain belongs to the platform and can’t be connected.');

    const count = await this.domainModel.countDocuments({ organizationId }).exec();
    const limit = opts.admin
      ? MAX_DOMAINS_PER_ORGANIZATION
      : Math.min((await this.entitlements.capabilities(organizationId)).customDomains.limit ?? MAX_DOMAINS_PER_ORGANIZATION, MAX_DOMAINS_PER_ORGANIZATION);
    if (count >= limit) throw new ForbiddenException(`Your plan allows ${limit} custom domain${limit === 1 ? '' : 's'}. Remove one to add another.`);
    if (await this.domainModel.exists({ domain, verificationStatus: 'verified', organizationId: { $ne: organizationId } })) {
      throw new ConflictException('That domain is already connected to another organization.');
    }

    try {
      const created = await this.domainModel.create({
        organizationId,
        domain,
        verificationToken: randomBytes(24).toString('base64url'),
        createdBy: userId,
        isPrimary: count === 0,
        ...(isPartnerOwnerKey(organizationId) ? { partnerId: partnerIdFromOwnerKey(organizationId) } : {}),
        ...(opts.admin ? { adminManaged: true } : {}),
      });
      void this.audit.record(organizationId, userId, 'domain.added', { domain });
      return this.view(created);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ConflictException('That domain is already listed.');
      throw err;
    }
  }

  async verify(organizationId: string, userId: string, id: string, opts: { admin?: boolean } = {}): Promise<CustomDomainView> {
    const doc = await this.owned(organizationId, id);
    if (!opts.admin && !doc.adminManaged) {
      const caps = await this.entitlements.capabilities(organizationId);
      if (!caps.customDomains.allowed) throw new ForbiddenException('Custom domains aren’t included in your current plan.');
    }
    if (doc.verificationStatus === 'verified') return this.checkSsl(organizationId, userId, id);

    const expected = verificationRecordValue(doc.verificationToken);
    let found: string[] = [];
    let lookupError: string | undefined;
    try {
      found = (await this.dns.resolveTxt(verificationRecordName(doc.domain))).map((chunks) => chunks.join(''));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      lookupError = code === 'ENOTFOUND' || code === 'ENODATA' ? 'The TXT record wasn’t found yet. DNS changes can take up to an hour.' : `DNS lookup failed (${code ?? 'error'}). Try again shortly.`;
    }
    doc.lastCheckedAt = new Date();

    if (!found.includes(expected)) {
      doc.verificationStatus = 'failed';
      doc.lastCheckError = lookupError ?? 'A TXT record exists but doesn’t contain the expected value.';
      await doc.save();
      void this.audit.record(organizationId, userId, 'domain.verification_failed', { domain: doc.domain });
      return this.view(doc);
    }

    doc.verificationStatus = 'verified';
    doc.verifiedAt = new Date();
    doc.lastCheckError = undefined;
    try {
      await doc.save();
    } catch (err) {
      // The unique index on verified names: another organization proved it first.
      if ((err as { code?: number }).code === 11000) {
        throw new ConflictException('That domain was verified by another organization first.');
      }
      throw err;
    }
    this.hostCache.clear();
    void this.audit.record(organizationId, userId, 'domain.verified', { domain: doc.domain });
    return this.checkSsl(organizationId, userId, id);
  }

  async checkSsl(organizationId: string, userId: string, id: string): Promise<CustomDomainView> {
    const doc = await this.owned(organizationId, id);
    if (doc.verificationStatus !== 'verified') throw new BadRequestException('Verify the domain first.');
    const result = await this.tlsProber.probe(doc.domain);
    doc.sslStatus = result.ok ? 'active' : 'pending';
    doc.sslCheckedAt = new Date();
    doc.sslError = result.ok ? undefined : result.error;
    doc.sslExpiresAt = result.validTo;
    await doc.save();
    void this.audit.record(organizationId, userId, 'domain.ssl_checked', { domain: doc.domain, sslStatus: doc.sslStatus });
    return this.view(doc);
  }

  async setPrimary(organizationId: string, userId: string, id: string): Promise<CustomDomainView[]> {
    const doc = await this.owned(organizationId, id);
    if (doc.verificationStatus !== 'verified') throw new BadRequestException('Only a verified domain can be the primary one.');
    await this.domainModel.updateMany({ organizationId, _id: { $ne: doc._id } }, { $set: { isPrimary: false } }).exec();
    await this.domainModel.updateOne({ _id: doc._id, organizationId }, { $set: { isPrimary: true } }).exec();
    void this.audit.record(organizationId, userId, 'domain.primary_set', { domain: doc.domain });
    return this.list(organizationId);
  }

  async remove(organizationId: string, userId: string, id: string): Promise<void> {
    const doc = await this.owned(organizationId, id);
    await this.domainModel.deleteOne({ _id: doc._id, organizationId }).exec();
    this.hostCache.clear();
    void this.audit.record(organizationId, userId, 'domain.removed', { domain: doc.domain });
  }

  // ---- platform administration -------------------------------------------------------

  async listAll(filter: { domain?: string; status?: string } = {}) {
    const query: Record<string, unknown> = {};
    if (filter.domain) query.domain = { $regex: filter.domain.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') };
    if (filter.status) query.verificationStatus = filter.status;
    const docs = await this.domainModel.find(query).sort({ createdAt: -1 }).limit(500).exec();
    return docs.map((d) => ({ ...this.view(d), organizationId: isPartnerOwnerKey(d.organizationId) ? undefined : d.organizationId }));
  }

  /** Forget which host belongs to whom (after any change to a domain, a partner or a grant). */
  clearCache(): void {
    this.hostCache.clear();
  }

  /**
   * Moves a domain to another owner (a partner owner key or an organization id).
   * The new owner starts from scratch: the claim is unverified, with a new token,
   * until its own DNS record proves control. Assigning never makes a domain live.
   */
  async reassign(adminId: string, id: string, targetOwner: string, audit?: { from?: string }): Promise<CustomDomainView> {
    if (!isValidObjectId(id)) throw new NotFoundException('Domain not found.');
    const doc = await this.domainModel.findById(id).exec();
    if (!doc) throw new NotFoundException('Domain not found.');
    if (doc.organizationId === targetOwner) throw new BadRequestException('That domain already belongs to this owner.');
    if (await this.domainModel.exists({ organizationId: targetOwner, domain: doc.domain })) throw new ConflictException('That owner already lists this domain.');
    const from = doc.organizationId;
    doc.organizationId = targetOwner;
    doc.partnerId = isPartnerOwnerKey(targetOwner) ? partnerIdFromOwnerKey(targetOwner) : undefined;
    doc.verificationToken = randomBytes(24).toString('base64url');
    doc.verificationStatus = 'pending';
    doc.sslStatus = 'pending';
    doc.isPrimary = false;
    doc.suspended = false;
    doc.adminManaged = true;
    doc.verifiedAt = undefined;
    doc.lastCheckedAt = undefined;
    doc.lastCheckError = undefined;
    doc.sslCheckedAt = undefined;
    doc.sslError = undefined;
    doc.sslExpiresAt = undefined;
    await doc.save();
    this.hostCache.clear();
    void this.audit.record(from, `platform:${adminId}`, 'domain.reassigned_away', { domain: doc.domain, to: targetOwner });
    void this.audit.record(targetOwner, `platform:${adminId}`, 'domain.reassigned', { domain: doc.domain, from: audit?.from ?? from });
    return this.view(doc);
  }

  /** A suspended domain stays on record (and verified) but serves nothing until resumed. */
  async setSuspended(ownerKey: string, adminId: string, id: string, suspended: boolean): Promise<CustomDomainView> {
    const doc = await this.owned(ownerKey, id);
    doc.suspended = suspended;
    await doc.save();
    this.hostCache.clear();
    void this.audit.record(ownerKey, `platform:${adminId}`, suspended ? 'domain.suspended' : 'domain.resumed', { domain: doc.domain });
    return this.view(doc);
  }

  /** Verified, unsuspended domains of these owners, for the customer's read-only brand page. */
  async verifiedDomainsFor(ownerKeys: string[]): Promise<{ domain: string; isPrimary: boolean; sslStatus: string }[]> {
    const docs = await this.domainModel
      .find({ organizationId: { $in: ownerKeys }, verificationStatus: 'verified', suspended: { $ne: true } })
      .sort({ isPrimary: -1, createdAt: 1 })
      .select({ domain: 1, isPrimary: 1, sslStatus: 1 })
      .lean()
      .exec();
    return docs.map((d) => ({ domain: d.domain, isPrimary: d.isPrimary, sslStatus: d.sslStatus }));
  }

  /** Frees a name for reassignment (a disputed or abandoned domain). Recorded on the organization that had it. */
  async release(adminId: string, id: string): Promise<void> {
    if (!isValidObjectId(id)) throw new NotFoundException();
    const doc = await this.domainModel.findById(id).exec();
    if (!doc) throw new NotFoundException();
    await this.domainModel.deleteOne({ _id: doc._id }).exec();
    this.hostCache.clear();
    void this.audit.record(doc.organizationId, `platform:${adminId}`, 'domain.released_by_platform', { domain: doc.domain });
  }

  // ---- resolution (used without a signed-in user) -------------------------------------

  /** The organization a hostname is verified for — and still entitled to use — or null. */
  organizationForHost(host: string | null | undefined): Promise<string | null> {
    const normalized = hostFromHeader(host ?? '');
    if (!normalized || isPlatformDomain(normalized, this.platformHosts())) return Promise.resolve(null);
    return this.hostCache.get(normalized, async () => {
      const doc = await this.domainModel
        .findOne({ domain: normalized, verificationStatus: 'verified' })
        .select({ organizationId: 1, adminManaged: 1, suspended: 1 })
        .lean()
        .exec();
      if (!doc || doc.suspended) return null;
      // Super Admin-managed organization domains are an explicit grant; a partner's
      // domain serves only while the partner is active and its grants include domains.
      if (doc.adminManaged && !isPartnerOwnerKey(doc.organizationId)) return doc.organizationId;
      const caps = await this.entitlements.capabilities(doc.organizationId);
      return caps.customDomains.allowed ? doc.organizationId : null;
    });
  }

  /**
   * Where an organization's links should lead (emails): its primary domain, but
   * only once it is verified, serving a valid certificate and still in the plan.
   */
  async primaryAppUrl(organizationId: string): Promise<string | undefined> {
    const doc = await this.domainModel
      .findOne({ organizationId, isPrimary: true, verificationStatus: 'verified', sslStatus: 'active', suspended: { $ne: true } })
      .select({ domain: 1, adminManaged: 1 })
      .lean()
      .exec();
    if (!doc) return undefined;
    if (doc.adminManaged && !isPartnerOwnerKey(organizationId)) return `https://${doc.domain}`;
    const caps = await this.entitlements.capabilities(organizationId);
    return caps.customDomains.allowed ? `https://${doc.domain}` : undefined;
  }

  /** For CORS: a browser origin on a verified, entitled custom domain over HTTPS. */
  async isAllowedOrigin(origin: string): Promise<boolean> {
    if (!/^https:\/\//i.test(origin)) return false;
    try {
      return (await this.organizationForHost(new URL(origin).hostname)) !== null;
    } catch (err) {
      this.logger.warn(`Origin check failed: ${(err as Error).message}`);
      return false;
    }
  }

  private async owned(organizationId: string, id: string): Promise<CustomDomainDocument> {
    if (!isValidObjectId(id)) throw new NotFoundException('Domain not found.');
    const doc = await this.domainModel.findOne({ _id: id, organizationId }).exec();
    if (!doc) throw new NotFoundException('Domain not found.');
    return doc;
  }

  private view(d: CustomDomainDocument): CustomDomainView {
    const target = this.config.get<string>('branding.cnameTarget');
    return {
      id: d.id,
      domain: d.domain,
      verificationStatus: d.verificationStatus,
      sslStatus: d.sslStatus,
      isPrimary: d.isPrimary,
      suspended: !!d.suspended,
      partnerId: d.partnerId,
      verifiedAt: d.verifiedAt,
      lastCheckedAt: d.lastCheckedAt,
      lastCheckError: d.lastCheckError,
      sslCheckedAt: d.sslCheckedAt,
      sslError: d.sslError,
      sslExpiresAt: d.sslExpiresAt,
      createdAt: (d as unknown as { createdAt?: Date }).createdAt,
      dns: {
        verification: { type: 'TXT', name: verificationRecordName(d.domain), value: verificationRecordValue(d.verificationToken) },
        routing: target ? { type: 'CNAME', name: d.domain, value: target } : null,
      },
    };
  }
}
