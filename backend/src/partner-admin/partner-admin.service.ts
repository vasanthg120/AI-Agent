import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types, isValidObjectId } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { Organization, OrganizationDocument } from '../organizations/schemas/organization.schema';
import { partnerOwnerKey } from '../partners/partner.constants';
import { PartnersService } from '../partners/partners.service';
import { Partner, PartnerCommission, PartnerDocument } from '../partners/schemas/partner.schema';
import { InvitationsService } from '../users/invitations.service';
import { UsersService } from '../users/users.service';
import { AnalyticsQueryDto, AssignCustomerDto, CreatePartnerCustomerDto, CustomersQueryDto } from './dto/partner-admin.dto';

type Doc = Record<string, any>;
const LIVE = ['trialing', 'active', 'past_due'];
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface DateRange {
  from: Date;
  to: Date;
}

export function resolveRange(query: { from?: string; to?: string }, defaultDays = 30): DateRange {
  const to = query.to ? new Date(query.to) : new Date();
  const from = query.from ? new Date(query.from) : new Date(to.getTime() - defaultDays * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Enter valid dates.');
  if (from > to) throw new BadRequestException('The start date is after the end date.');
  return { from, to };
}

/** What a payment contributes to a commission under each basis. All amounts are in the payment's own currency. */
export function commissionBaseOf(payment: { amount: number; refundedAmount?: number }, taxAmount: number, basis: PartnerCommission['basis']): number {
  const refunded = Math.min(payment.refundedAmount ?? 0, payment.amount);
  const net = payment.amount - refunded;
  if (basis === 'gross') return payment.amount;
  if (basis === 'net_of_refunds') return net;
  // Tax is refunded in proportion to what was refunded.
  const taxKept = payment.amount > 0 ? taxAmount * (net / payment.amount) : 0;
  return Math.max(net - taxKept, 0);
}

export function commissionFor(commission: PartnerCommission, bases: number[]): number {
  if (commission.type === 'none' || commission.status !== 'active') return 0;
  const positive = bases.filter((b) => b > 0);
  if (commission.type === 'fixed') return round2(positive.length * commission.value);
  return round2(positive.reduce((sum, b) => sum + (b * commission.value) / 100, 0));
}

// Platform-admin operations on a partner's customers, usage and money. It never
// writes to wallets, subscriptions, payments or usage records: organization-level
// billing stays exactly as it is, and partner reporting is a read-only aggregation
// of those records through Organization.partnerId.
@Injectable()
export class PartnerAdminService {
  constructor(
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(Partner.name) private readonly partnerModel: Model<PartnerDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly partners: PartnersService,
    private readonly organizations: OrganizationsService,
    private readonly users: UsersService,
    private readonly invitations: InvitationsService,
    private readonly audit: AuditService,
  ) {}

  private col(name: string) {
    return this.connection.collection(name);
  }

  // ---- customers ---------------------------------------------------------------------

  async listCustomers(partnerId: string, query: CustomersQueryDto) {
    await this.partners.mustFind(partnerId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const filter: Record<string, unknown> = { partnerId };
    if (query.status) filter.status = query.status;
    if (query.search?.trim()) filter.name = { $regex: escapeRegex(query.search.trim()), $options: 'i' };
    const [orgs, total] = await Promise.all([
      this.orgModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean().exec(),
      this.orgModel.countDocuments(filter).exec(),
    ]);
    const ids = orgs.map((o) => String(o._id));
    const [wallets, subs, userCounts, brandings] = await Promise.all([
      this.col('wallets').find({ organizationId: { $in: ids } }, { projection: { organizationId: 1, balanceCredits: 1, reservedCredits: 1 } }).toArray(),
      this.subscriptionSnapshots(ids),
      this.col('users').aggregate([{ $match: { organizationId: { $in: ids }, linkedLoginUserId: { $exists: false } } }, { $group: { _id: '$organizationId', n: { $sum: 1 } } }]).toArray(),
      this.col('organization_brandings').find({ organizationId: { $in: ids }, publishedVersion: { $gt: 0 } }, { projection: { organizationId: 1 } }).toArray(),
    ]);
    const walletBy = new Map(wallets.map((w) => [w.organizationId, w]));
    const usersBy = new Map(userCounts.map((u) => [u._id as string, u.n as number]));
    const overridden = new Set(brandings.map((b) => b.organizationId));
    return {
      items: orgs.map((o) => {
        const id = String(o._id);
        const w = walletBy.get(id);
        return {
          id,
          name: o.name,
          status: o.status,
          accountType: o.parentOrganizationId ? 'sub' : 'main',
          parentOrganizationId: o.parentOrganizationId ?? null,
          createdAt: (o as unknown as { createdAt?: Date }).createdAt,
          userCount: usersBy.get(id) ?? 0,
          walletBalanceCredits: w ? (w.balanceCredits ?? 0) - (w.reservedCredits ?? 0) : null,
          subscription: subs.get(id) ?? null,
          // Where this organization's look comes from: its own override, else the partner's brand.
          brandingSource: overridden.has(id) ? 'organization' : 'partner',
        };
      }),
      total,
      page,
      limit,
    };
  }

  /** Creates a new business (with its owner login) that belongs to this partner from the start. */
  async createCustomer(partnerId: string, adminId: string, dto: CreatePartnerCustomerDto) {
    const partner = await this.partners.mustFind(partnerId);
    this.assertCanHaveCustomers(partner);
    await this.assertCapacity(partner);
    const email = dto.ownerEmail.trim().toLowerCase();
    if (await this.users.emailInUse(email)) throw new ConflictException('An account with this email address already exists. Use a different one.');

    const { organization, store } = await this.organizations.createOrganizationWithOwner(dto.name.trim());
    const organizationId = String(organization._id);
    try {
      organization.partnerId = partnerId;
      if (dto.timezone) organization.timezone = dto.timezone;
      if (dto.currency) organization.currency = dto.currency.toUpperCase();
      organization.profile = { businessEmail: email };
      await organization.save();
      const owner = await this.users.create({ email, name: dto.ownerName?.trim() || dto.name.trim(), organizationId, storeId: String(store._id), roles: ['owner', 'admin'] });
      organization.ownerUserId = String(owner._id);
      await organization.save();
      const invitation = dto.sendInvite === false ? null : await this.invitations.invite(owner);
      this.recordOwnership(adminId, partnerId, organizationId, 'partner.customer_created', { name: dto.name });
      this.partners.invalidate();
      return {
        id: organizationId,
        name: organization.name,
        ownerEmail: email,
        invited: !!invitation,
        activationLink: invitation?.activationLink,
        ...(invitation ? { emailSent: invitation.emailSent, emailProblem: invitation.emailProblem } : {}),
      };
    } catch (err) {
      // Nothing is in the new business yet, so removing it leaves no trace.
      await this.organizations.removeEmptyOrganization(organizationId).catch(() => undefined);
      if ((err as { code?: number }).code === 11000) throw new ConflictException('An account with this email address already exists. Use a different one.');
      throw err;
    }
  }

  /**
   * Puts an existing business (and its sub-accounts) under this partner. Users,
   * wallets, subscriptions and integrations are untouched: only partnerId is set.
   */
  async assignCustomer(partnerId: string, adminId: string, dto: AssignCustomerDto) {
    const partner = await this.partners.mustFind(partnerId);
    this.assertCanHaveCustomers(partner);
    const org = await this.orgModel.findById(dto.organizationId).exec();
    if (!org) throw new NotFoundException('Organization not found.');
    if (org.parentOrganizationId) {
      throw new BadRequestException('This is a sub-account. Assign its Main Account instead; sub-accounts follow it.');
    }
    if (org.partnerId === partnerId) return { organizationId: dto.organizationId, partnerId, changed: false };
    if (org.partnerId && !dto.confirmReassign) {
      throw new ConflictException('This organization already belongs to another partner. Confirm the move to reassign it.');
    }
    await this.assertCapacity(partner);
    const previous = org.partnerId ?? null;
    const result = await this.orgModel.updateMany({ $or: [{ _id: org._id }, { parentOrganizationId: dto.organizationId }] }, { $set: { partnerId } }).exec();
    this.recordOwnership(adminId, partnerId, dto.organizationId, 'partner.customer_assigned', { from: previous, accounts: result.modifiedCount });
    if (previous) this.recordOwnership(adminId, previous, dto.organizationId, 'partner.customer_moved_away', { to: partnerId });
    this.partners.invalidate();
    return { organizationId: dto.organizationId, partnerId, previousPartnerId: previous, changed: true, accounts: result.modifiedCount };
  }

  /** The organization (and its sub-accounts) becomes a direct HaiVE customer again. Nothing else changes. */
  async unassignCustomer(partnerId: string, adminId: string, organizationId: string) {
    await this.partners.mustFind(partnerId);
    if (!isValidObjectId(organizationId)) throw new NotFoundException('Organization not found.');
    const org = await this.orgModel.findOne({ _id: organizationId, partnerId }).exec();
    // Another partner's organization looks exactly like a missing one.
    if (!org) throw new NotFoundException('That organization isn’t a customer of this partner.');
    const result = await this.orgModel.updateMany({ partnerId, $or: [{ _id: org._id }, { parentOrganizationId: organizationId }] }, { $unset: { partnerId: '' } }).exec();
    this.recordOwnership(adminId, partnerId, organizationId, 'partner.customer_unassigned', { accounts: result.modifiedCount });
    this.partners.invalidate();
    return { organizationId, partnerId: null, accounts: result.modifiedCount };
  }

  async partnerIdOfOrganization(organizationId: string): Promise<string | null> {
    if (!isValidObjectId(organizationId)) return null;
    return (await this.orgModel.findById(organizationId).select({ partnerId: 1 }).lean().exec())?.partnerId ?? null;
  }

  /** Every organization of this partner (main accounts and sub-accounts) — the scope of every report. */
  async organizationIdsOf(partnerId: string): Promise<string[]> {
    const rows = await this.orgModel.find({ partnerId }).select({ _id: 1 }).lean().exec();
    return rows.map((r) => String(r._id));
  }

  /** Narrows to one organization, which must be this partner's. */
  private async scopeIds(partnerId: string, organizationId?: string): Promise<string[]> {
    const ids = await this.organizationIdsOf(partnerId);
    if (!organizationId) return ids;
    if (!ids.includes(organizationId)) throw new NotFoundException('That organization isn’t a customer of this partner.');
    return [organizationId];
  }

  // ---- usage -------------------------------------------------------------------------

  async usage(partnerId: string, query: AnalyticsQueryDto) {
    await this.partners.mustFind(partnerId);
    const range = resolveRange(query);
    const ids = await this.scopeIds(partnerId, query.organizationId);
    return { range, ...(await this.usageFor(ids, range)) };
  }

  /** Credits charged to customers and what the AI providers cost, per organization. */
  async usageFor(ids: string[], range: DateRange) {
    if (!ids.length) return { totals: { creditsConsumed: 0, providerCostUsd: 0, requests: 0 }, byOrganization: [] as Doc[] };
    const [credits, costs, names] = await Promise.all([
      this.col('wallet_transactions')
        .aggregate([
          { $match: { organizationId: { $in: ids }, type: 'AI_USAGE', createdAt: { $gte: range.from, $lte: range.to } } },
          { $group: { _id: '$organizationId', credits: { $sum: { $abs: '$amountCredits' } }, charges: { $sum: 1 } } },
        ])
        .toArray(),
      // kind:'llm' only, as every other cost sum in the platform: a tool span carries no cost.
      this.col('agent_executions')
        .aggregate([
          { $match: { organizationId: { $in: ids }, kind: 'llm', occurredAt: { $gte: range.from, $lte: range.to } } },
          { $group: { _id: '$organizationId', cost: { $sum: { $ifNull: ['$costUsd', 0] } }, requests: { $addToSet: '$requestId' } } },
        ])
        .toArray(),
      this.orgModel.find({ _id: { $in: ids } }).select({ name: 1 }).lean().exec(),
    ]);
    const nameBy = new Map(names.map((n) => [String(n._id), n.name]));
    const creditBy = new Map(credits.map((c) => [c._id as string, c]));
    const costBy = new Map(costs.map((c) => [c._id as string, c]));
    const rows = ids
      .map((id) => ({
        organizationId: id,
        name: nameBy.get(id) ?? id,
        creditsConsumed: round2(creditBy.get(id)?.credits ?? 0),
        providerCostUsd: Math.round((costBy.get(id)?.cost ?? 0) * 10000) / 10000,
        requests: (costBy.get(id)?.requests as unknown[] | undefined)?.length ?? 0,
      }))
      .filter((r) => r.creditsConsumed > 0 || r.providerCostUsd > 0 || r.requests > 0)
      .sort((a, b) => b.creditsConsumed - a.creditsConsumed);
    return {
      totals: {
        creditsConsumed: round2(rows.reduce((s, r) => s + r.creditsConsumed, 0)),
        providerCostUsd: Math.round(rows.reduce((s, r) => s + r.providerCostUsd, 0) * 10000) / 10000,
        requests: rows.reduce((s, r) => s + r.requests, 0),
      },
      byOrganization: rows,
    };
  }

  // ---- subscriptions -----------------------------------------------------------------

  async subscriptions(partnerId: string, query: AnalyticsQueryDto) {
    await this.partners.mustFind(partnerId);
    const ids = await this.scopeIds(partnerId, query.organizationId);
    const filter: Doc = { organizationId: { $in: ids } };
    if (query.planId) filter.planId = query.planId;
    const subs = await this.col('billing_subscriptions').find(filter).sort({ createdAt: -1 }).limit(500).toArray();
    const names = new Map((await this.orgModel.find({ _id: { $in: ids } }).select({ name: 1 }).lean().exec()).map((o) => [String(o._id), o.name]));
    const { plans, prices } = await this.planLookups(subs);
    const items = subs.map((s) => {
      const price = prices.get(String(s.planPriceId));
      return {
        id: String(s._id),
        organizationId: s.organizationId,
        organizationName: names.get(s.organizationId) ?? s.organizationId,
        planId: String(s.planId),
        planName: plans.get(String(s.planId)) ?? null,
        status: s.status,
        amount: price?.amount ?? null,
        currency: price?.currencyCode ?? null,
        cycle: price?.billingCycle ?? null,
        currentPeriodEnd: s.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: !!s.cancelAtPeriodEnd,
        failedRenewals: s.renewalFailureCount ?? 0,
      };
    });
    return { items, mrr: this.mrrByCurrency(items), total: items.length };
  }

  // ---- revenue and commission --------------------------------------------------------

  async revenue(partnerId: string, query: AnalyticsQueryDto) {
    const partner = await this.partners.mustFind(partnerId);
    const range = resolveRange(query);
    const ids = await this.scopeIds(partnerId, query.organizationId);
    const report = await this.revenueFor(ids, range, partner.commission, query);
    return { range, commission: { ...partner.commission }, ...report };
  }

  async revenueFor(ids: string[], range: DateRange, commission: PartnerCommission, filters: { planId?: string; paymentStatus?: string } = {}) {
    const empty = { revenueByCurrency: {} as Record<string, Doc>, payments: [] as Doc[], commissionByCurrency: {} as Record<string, number>, outstanding: { pendingPayments: 0, pastDueSubscriptions: 0 }, notes: [] as string[] };
    if (!ids.length) return empty;
    const match: Doc = { organizationId: { $in: ids }, createdAt: { $gte: range.from, $lte: range.to } };
    if (filters.planId) match.subscriptionPlanId = filters.planId;
    if (filters.paymentStatus) match.status = filters.paymentStatus;
    else match.status = { $in: ['captured', 'refunded', 'partially_refunded'] };

    const payments = await this.col('payment_records')
      .find(match, { projection: { organizationId: 1, amount: 1, currency: 1, status: 1, refundedAmount: 1, simulated: 1, createdAt: 1, type: 1, subscriptionPlanId: 1 } })
      .sort({ createdAt: -1 })
      .limit(5000)
      .toArray();
    const invoices = payments.length
      ? await this.col('billing_invoices')
          .find({ paymentRecordId: { $in: payments.map((p) => String(p._id)) }, status: 'paid' }, { projection: { paymentRecordId: 1, taxAmount: 1 } })
          .toArray()
      : [];
    const taxBy = new Map(invoices.map((i) => [String(i.paymentRecordId), i.taxAmount ?? 0]));

    const window = this.commissionWindow(commission, range);
    const revenueByCurrency: Record<string, Doc> = {};
    const basesByCurrency: Record<string, number[]> = {};
    for (const p of payments) {
      const cur = String(p.currency ?? 'UNKNOWN').toUpperCase();
      const row = (revenueByCurrency[cur] ??= { gross: 0, refunded: 0, tax: 0, net: 0, payments: 0, simulatedExcluded: 0 });
      // Dev-mode simulated payments (no real gateway call) are never revenue.
      if (p.simulated) {
        row.simulatedExcluded += 1;
        continue;
      }
      const tax = taxBy.get(String(p._id)) ?? 0;
      const pay = { amount: Number(p.amount) || 0, refundedAmount: Number(p.refundedAmount) || 0 };
      row.gross += pay.amount;
      row.refunded += p.refundedAmount ?? 0;
      row.tax += tax;
      row.net += commissionBaseOf(pay, tax, 'net_of_refunds_and_tax');
      row.payments += 1;
      if (window && p.createdAt >= window.from && p.createdAt <= window.to) {
        (basesByCurrency[cur] ??= []).push(commissionBaseOf(pay, tax, commission.basis));
      }
    }
    for (const row of Object.values(revenueByCurrency)) for (const k of ['gross', 'refunded', 'tax', 'net']) row[k] = round2(row[k]);

    const commissionByCurrency: Record<string, number> = {};
    for (const [cur, bases] of Object.entries(basesByCurrency)) {
      // A fixed amount is a number in one currency; it is never added to another's.
      commissionByCurrency[cur] = commissionFor(commission, bases);
    }

    const [pending, pastDue] = await Promise.all([
      this.col('payment_records').countDocuments({ organizationId: { $in: ids }, status: { $in: ['created', 'authorized'] }, simulated: { $ne: true } }),
      this.col('billing_subscriptions').countDocuments({ organizationId: { $in: ids }, status: 'past_due' }),
    ]);
    const names = new Map((await this.orgModel.find({ _id: { $in: ids } }).select({ name: 1 }).lean().exec()).map((o) => [String(o._id), o.name]));
    const notes = [
      `Commission basis: ${commission.basis.replace(/_/g, ' ')}.`,
      'Gateway processing fees aren’t recorded on payments, so they can’t be deducted from the commission base.',
      'Accrued commission is a calculation only: no payout is made or recorded by the platform.',
    ];
    return {
      revenueByCurrency,
      payments: payments.slice(0, 200).map((p) => ({ id: String(p._id), organizationId: p.organizationId, organizationName: names.get(String(p.organizationId)) ?? null, amount: p.amount, currency: p.currency, status: p.status, refundedAmount: p.refundedAmount ?? 0, simulated: !!p.simulated, createdAt: p.createdAt })),
      commissionByCurrency,
      outstanding: { pendingPayments: pending, pastDueSubscriptions: pastDue },
      notes,
    };
  }

  /** The part of the report's range the commission agreement covers. Null = no commission applies. */
  private commissionWindow(c: PartnerCommission, range: DateRange): DateRange | null {
    if (c.type === 'none' || c.status !== 'active') return null;
    const from = c.startDate && new Date(c.startDate) > range.from ? new Date(c.startDate) : range.from;
    const to = c.endDate && new Date(c.endDate) < range.to ? new Date(c.endDate) : range.to;
    return from <= to ? { from, to } : null;
  }

  // ---- platform-wide partner dashboard ----------------------------------------------

  async summary(query: AnalyticsQueryDto) {
    const range = resolveRange(query);
    const partnerFilter: Doc = query.partnerId ? { _id: new Types.ObjectId(query.partnerId) } : {};
    const [partners, statusCounts] = await Promise.all([
      this.partnerModel.find(partnerFilter).limit(500).exec(),
      this.partnerModel.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]).exec(),
    ]);
    const byStatus = Object.fromEntries(statusCounts.map((s) => [s._id, s.n]));
    const orgs = await this.orgModel.find({ partnerId: { $in: partners.map((p) => String(p._id)) } }).select({ partnerId: 1 }).lean().exec();
    const idsByPartner = new Map<string, string[]>();
    for (const o of orgs) {
      const list = idsByPartner.get(o.partnerId!) ?? [];
      list.push(String(o._id));
      idsByPartner.set(o.partnerId!, list);
    }
    const allIds = orgs.map((o) => String(o._id));

    const revenueByCurrency: Record<string, number> = {};
    const commissionByCurrency: Record<string, number> = {};
    let pendingPayments = 0;
    let pastDue = 0;
    for (const partner of partners) {
      const ids = idsByPartner.get(String(partner._id)) ?? [];
      const report = await this.revenueFor(ids, range, partner.commission);
      for (const [cur, row] of Object.entries(report.revenueByCurrency)) revenueByCurrency[cur] = round2((revenueByCurrency[cur] ?? 0) + row.net);
      for (const [cur, amount] of Object.entries(report.commissionByCurrency)) commissionByCurrency[cur] = round2((commissionByCurrency[cur] ?? 0) + amount);
      pendingPayments += report.outstanding.pendingPayments;
      pastDue += report.outstanding.pastDueSubscriptions;
    }
    const subs = allIds.length ? await this.col('billing_subscriptions').find({ organizationId: { $in: allIds }, status: { $in: LIVE } }).toArray() : [];
    const { prices } = await this.planLookups(subs);
    const items = subs.map((s) => {
      const price = prices.get(String(s.planPriceId));
      return { status: s.status as string, amount: (price?.amount ?? null) as number | null, currency: (price?.currencyCode ?? null) as string | null, cycle: (price?.billingCycle ?? null) as string | null };
    });
    const usage = await this.usageFor(allIds, range);

    return {
      range,
      partners: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), active: byStatus.active ?? 0, pending: byStatus.pending ?? 0, suspended: byStatus.suspended ?? 0, terminated: byStatus.terminated ?? 0 },
      customers: allIds.length,
      subscriptions: { live: subs.length, mrrByCurrency: this.mrrByCurrency(items) },
      usage: usage.totals,
      revenueByCurrency,
      commissionAccruedByCurrency: commissionByCurrency,
      outstanding: { pendingPayments, pastDueSubscriptions: pastDue },
    };
  }

  // ---- helpers -----------------------------------------------------------------------

  private assertCanHaveCustomers(partner: PartnerDocument) {
    if (partner.status === 'terminated') throw new ForbiddenException('A terminated partner can’t receive customers.');
  }

  private async assertCapacity(partner: PartnerDocument) {
    const limit = partner.commercial?.maxCustomerOrganizations;
    if (limit === undefined || limit === null) return;
    const used = await this.orgModel.countDocuments({ partnerId: String(partner._id), parentOrganizationId: { $exists: false } }).exec();
    if (used >= limit) throw new ForbiddenException(`This partner’s plan allows ${limit} customer organization${limit === 1 ? '' : 's'}. Raise the limit to add another.`);
  }

  private recordOwnership(adminId: string, partnerId: string, organizationId: string, action: string, details: Record<string, unknown>) {
    // On both sides: the partner's history shows who it gained or lost, the organization's who it belongs to.
    for (const scope of [partnerOwnerKey(partnerId), organizationId]) {
      void this.audit.log({ userId: `platform:${adminId}`, organizationId: scope, method: 'EVENT', route: '/v1/admin/partners', statusCode: 200, durationMs: 0, action, metadata: { partnerId, organizationId, ...details } });
    }
  }

  private async planLookups(subs: Doc[]) {
    const oid = (ids: unknown[]) => [...new Set(ids.map(String))].filter(isValidObjectId).map((id) => new Types.ObjectId(id));
    const [planRows, priceRows] = await Promise.all([
      this.col('billing_plans').find({ _id: { $in: oid(subs.map((s) => s.planId)) } }, { projection: { name: 1 } }).toArray(),
      this.col('billing_plan_prices').find({ _id: { $in: oid(subs.map((s) => s.planPriceId)) } }, { projection: { amount: 1, currencyCode: 1, billingCycle: 1 } }).toArray(),
    ]);
    return { plans: new Map(planRows.map((p) => [String(p._id), p.name as string])), prices: new Map(priceRows.map((p) => [String(p._id), p])) };
  }

  private async subscriptionSnapshots(ids: string[]) {
    const out = new Map<string, Doc>();
    if (!ids.length) return out;
    const subs = await this.col('billing_subscriptions').find({ organizationId: { $in: ids } }).sort({ createdAt: -1 }).toArray();
    const chosen = new Map<string, Doc>();
    for (const s of subs) {
      const cur = chosen.get(s.organizationId);
      if (!cur || (LIVE.includes(s.status) && !LIVE.includes(cur.status))) chosen.set(s.organizationId, s);
    }
    const { plans, prices } = await this.planLookups([...chosen.values()]);
    for (const [orgId, s] of chosen) {
      const price = prices.get(String(s.planPriceId));
      out.set(orgId, { status: s.status, planName: plans.get(String(s.planId)) ?? null, amount: price?.amount ?? null, currency: price?.currencyCode ?? null, cycle: price?.billingCycle ?? null, renewsAt: s.currentPeriodEnd ?? null });
    }
    return out;
  }

  private mrrByCurrency(items: { status: string; amount: number | null; currency: string | null; cycle: string | null }[]): Record<string, number> {
    const mrr: Record<string, number> = {};
    for (const i of items) {
      if (!LIVE.includes(i.status) || i.amount == null || !i.currency) continue;
      const perMonth = i.cycle === 'yearly' ? i.amount / 12 : i.cycle === 'quarterly' ? i.amount / 3 : i.cycle === 'weekly' ? (i.amount * 52) / 12 : i.amount;
      mrr[i.currency] = round2((mrr[i.currency] ?? 0) + perMonth);
    }
    return mrr;
  }
}
