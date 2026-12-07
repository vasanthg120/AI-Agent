import { HttpService } from '@nestjs/axios';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectConnection } from '@nestjs/mongoose';
import { createHash, randomUUID } from 'crypto';
import { Connection, isValidObjectId, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ReservationService } from '../billing/reservation.service';
import { businessDayOf, validTimeZone } from '../common/business-day';
import { holdsPermission, isPermissionManaged } from '../common/permissions/permission.decorator';
import { CustomerDirectoryService, GrowthCustomerBasis } from '../customer-intelligence/customer-directory.service';
import { NotificationsService } from '../notifications/notifications.service';
import { GrowthSettings, resolveGrowthSettings } from './growth-settings';
import { AssistantAnswer, RecommendationInsight, validateAnswer, validateRecommendationInsight } from './growth-ai';
import {
  automaticTransition,
  canApply,
  CustomerState,
  dueNotifications,
  dueOn,
  FollowUpView,
  isOpen,
  OPEN_STATUSES,
  OpportunityAction,
  OpportunityDoc,
  OpportunityStatus,
  viewFilter,
} from './opportunities';
import { buildPurchaseIntelligence, CatalogProduct, PurchaseIntelligence, productKeyOf } from './purchase-intelligence';
import { buildProductAffinity, ProductAffinity, recommendProducts, RecommendationSet } from './recommendations';
import { predictReorder, ReorderPrediction } from './reorder-prediction';

type Doc = Record<string, any>;

export const SETTINGS = 'customer_growth_settings';
export const OPPORTUNITIES = 'customer_reorder_opportunities';
export const OVERRIDES = 'customer_reorder_overrides';
export const NOTIFICATION_LEDGER = 'customer_growth_notification_log';
export const RUNS = 'customer_growth_runs';
export const AI_CACHE = 'customer_growth_ai';

const CACHE_TTL_MS = 60_000;
const BATCH = 200;
/** Per organization per run — a safety cap so a misconfiguration can never flood anyone. */
const MAX_NOTIFICATIONS_PER_RUN = 500;
const text = (v: unknown, max = 500) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');

interface CustomerFacts {
  basis: GrowthCustomerBasis;
  purchases: PurchaseIntelligence;
}

interface OrgAnalysis {
  organizationId: string;
  timeZone: string;
  today: string;
  settings: GrowthSettings;
  catalog: Map<string, CatalogProduct>;
  customers: Map<string, CustomerFacts>;
  affinity: Map<string, ProductAffinity>;
}

export interface SyncResult {
  customers: number;
  created: number;
  updated: number;
  converted: number;
  quotationSent: number;
  notifications: number;
}

// Customer Growth: purchase history, profit & margin, reorder prediction, follow-ups
// and next-best-product recommendations for the Customers page — built on the
// customer directory's own customers and orders (customer-intelligence/), never a
// second copy of them. Everything is worked out deterministically from records;
// the AI runs only when someone asks (billed, cached), and never sets a price,
// changes a record or sends a quotation.
@Injectable()
export class CustomerGrowthService implements OnModuleInit {
  private readonly logger = new Logger(CustomerGrowthService.name);
  private readonly pythonAgentUrl: string;
  private readonly cache = new Map<string, { at: number; analysis: OrgAnalysis }>();

  constructor(
    @InjectConnection() private connection: Connection,
    private directory: CustomerDirectoryService,
    private notifications: NotificationsService,
    private reservations: ReservationService,
    private http: HttpService,
    private jwt: JwtService,
    config: ConfigService,
  ) {
    this.pythonAgentUrl = config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  async onModuleInit() {
    const ensure = (name: string, keys: Record<string, 1 | -1>, unique = false) =>
      this.connection
        .collection(name)
        .createIndex(keys, { unique })
        .catch((err) => this.logger.warn(`Index on ${name} not created: ${(err as Error).message}`));
    await Promise.all([
      ensure(SETTINGS, { organizationId: 1 }, true),
      // One opportunity per customer per purchase cycle — never a duplicate reminder.
      ensure(OPPORTUNITIES, { organizationId: 1, customerId: 1, cycleKey: 1 }, true),
      ensure(OPPORTUNITIES, { organizationId: 1, status: 1, expectedReorderOn: 1 }),
      ensure(OPPORTUNITIES, { organizationId: 1, assignedUserId: 1, status: 1 }),
      ensure(OVERRIDES, { organizationId: 1, customerId: 1 }, true),
      // One notification per person per situation.
      ensure(NOTIFICATION_LEDGER, { organizationId: 1, userId: 1, key: 1 }, true),
      ensure(RUNS, { organizationId: 1, day: 1 }, true),
      ensure(AI_CACHE, { organizationId: 1, customerId: 1, kind: 1 }, true),
    ]);
  }

  // ---- settings -------------------------------------------------------------------------------

  async settings(organizationId: string): Promise<GrowthSettings> {
    const saved = await this.connection.collection(SETTINGS).findOne({ organizationId });
    return resolveGrowthSettings(saved?.settings as Partial<GrowthSettings> | undefined);
  }

  async getSettings(caller: JwtPayload) {
    return { settings: await this.settings(caller.organizationId), canEdit: isAdmin(caller) };
  }

  async saveSettings(caller: JwtPayload, body: Partial<GrowthSettings>) {
    if (!isAdmin(caller)) throw new ForbiddenException('Only the business owner or an admin can change Customer Growth settings.');
    const settings = resolveGrowthSettings({ ...(await this.settings(caller.organizationId)), ...body });
    await this.connection
      .collection(SETTINGS)
      .updateOne({ organizationId: caller.organizationId }, { $set: { organizationId: caller.organizationId, settings, updatedAt: new Date(), updatedBy: caller.sub } }, { upsert: true });
    this.cache.delete(caller.organizationId);
    return { settings, canEdit: true };
  }

  // ---- the organization, analysed once (cached briefly, like the directory itself) ----------------

  private async timeZoneOf(organizationId: string): Promise<string> {
    if (!isValidObjectId(organizationId)) return validTimeZone(undefined);
    const org = await this.connection.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { timezone: 1 } });
    return validTimeZone(org?.timezone as string | undefined);
  }

  private async catalog(organizationId: string): Promise<Map<string, CatalogProduct>> {
    const docs = await this.connection
      .collection('crm_products')
      .find({ organizationId }, { projection: { name: 1, sku: 1, unitPrice: 1, isActive: 1, currency: 1 } })
      .limit(10_000)
      .toArray();
    return new Map(
      docs.map((p) => [
        p._id.toString(),
        { id: p._id.toString(), name: text(p.name, 200) || 'Product', sku: text(p.sku, 100) || undefined, unitPrice: Number(p.unitPrice) || 0, isActive: p.isActive !== false, currency: text(p.currency, 10) || undefined },
      ]),
    );
  }

  async analysis(organizationId: string, fresh = false): Promise<OrgAnalysis> {
    const hit = this.cache.get(organizationId);
    if (!fresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.analysis;
    const [{ customers }, catalog, settings, timeZone] = await Promise.all([
      this.directory.growthBasis(organizationId),
      this.catalog(organizationId),
      this.settings(organizationId),
      this.timeZoneOf(organizationId),
    ]);
    const map = new Map<string, CustomerFacts>();
    for (const basis of customers) map.set(basis.id, { basis, purchases: buildPurchaseIntelligence(basis, catalog) });
    const analysis: OrgAnalysis = {
      organizationId,
      timeZone,
      today: businessDayOf(timeZone, new Date()),
      settings,
      catalog,
      customers: map,
      affinity: buildProductAffinity([...map.values()].filter((c) => !c.basis.archived).map((c) => c.purchases)),
    };
    this.cache.set(organizationId, { at: Date.now(), analysis });
    return analysis;
  }

  /** The cycle a reorder belongs to: the latest order. A new order starts a new cycle. */
  private cycleKeyOf(purchases: PurchaseIntelligence): string {
    const latest = purchases.orders.find((o) => o.date) ?? purchases.orders[0];
    return latest ? `order:${latest.id}` : 'no-order';
  }

  private async manualDates(organizationId: string, customerIds: string[]): Promise<Map<string, Doc>> {
    const docs = await this.connection.collection(OVERRIDES).find({ organizationId, customerId: { $in: customerIds } }).toArray();
    return new Map(docs.map((d) => [text(d.customerId), d]));
  }

  private predict(a: OrgAnalysis, c: CustomerFacts, override?: Doc | null): ReorderPrediction {
    // A date set by hand holds for the cycle it was set in; a new order makes it stale.
    const manual = override && text(override.cycleKey) === this.cycleKeyOf(c.purchases) ? text(override.expectedOn, 10) || null : null;
    return predictReorder({ purchases: c.purchases, settings: a.settings, today: a.today, dayOf: (d) => businessDayOf(a.timeZone, d), manualExpectedOn: manual });
  }

  private recommend(a: OrgAnalysis, c: CustomerFacts, reorder: ReorderPrediction): RecommendationSet {
    const openQuotes = c.basis.quotes
      .filter((q) => q.state === 'sent' && (!q.expiresAt || q.expiresAt.getTime() >= Date.now()))
      .map((q) => ({ number: q.number ?? q.name ?? 'quotation', productKeys: q.items.map((i) => productKeyOf(i.productId, i.description)).filter((k): k is string => !!k) }));
    return recommendProducts({
      currency: c.basis.currency,
      purchases: c.purchases,
      reorder,
      catalog: a.catalog,
      affinity: a.affinity,
      openQuotes,
      minimumMarkupPct: c.basis.minimumMarkupPct,
      salesDiscountPct: c.basis.salesDiscountPct,
    });
  }

  private customerOf(a: OrgAnalysis, customerId: string): CustomerFacts {
    const c = a.customers.get(customerId);
    if (!c) throw new NotFoundException('Customer not found.');
    return c;
  }

  // ---- one customer's intelligence (Phases 1, 2, 5, 6) -------------------------------------------------

  async customerIntelligence(caller: JwtPayload, customerId: string, page = 1, pageSize = 20) {
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    const c = this.customerOf(a, customerId);
    const override = (await this.manualDates(organizationId, [customerId])).get(customerId) ?? null;
    const reorder = this.predict(a, c, override);
    const recommendations = this.recommend(a, c, reorder);
    // This customer's follow-up brought in step with their records now (one customer: cheap, never notifies).
    if (!c.basis.archived) await this.syncCustomers(a, [customerId], false);
    const [opportunity, insight] = await Promise.all([
      this.connection.collection(OPPORTUNITIES).find({ organizationId, customerId }).sort({ createdAt: -1 }).limit(1).next(),
      this.savedInsight(organizationId, customerId, this.recommendationHash(c, recommendations)),
    ]);
    const size = Math.min(100, Math.max(5, Math.floor(pageSize) || 20));
    const pages = Math.max(1, Math.ceil(c.purchases.orders.length / size));
    const current = Math.min(pages, Math.max(1, Math.floor(page) || 1));
    return {
      customer: { id: c.basis.id, name: c.basis.name, company: c.basis.company, repName: c.basis.repName, currency: c.basis.currency, archived: c.basis.archived },
      today: a.today,
      timeZone: a.timeZone,
      summary: c.purchases.summary,
      orders: { page: current, pageSize: size, total: c.purchases.orders.length, items: c.purchases.orders.slice((current - 1) * size, current * size) },
      products: c.purchases.products.slice(0, 50),
      margin: c.purchases.margin,
      reorder,
      recommendations,
      aiInsight: insight,
      opportunity: opportunity ? this.present(opportunity as unknown as OpportunityDoc & { _id: Types.ObjectId }, a.today) : null,
      canEdit: canEdit(caller),
      canAdjustReorder: canEdit(caller),
    };
  }

  /** Set (or clear, with null) the next expected reorder date by hand. */
  async setExpectedReorder(caller: JwtPayload, customerId: string, expectedOn: string | null) {
    if (!canEdit(caller)) throw new ForbiddenException('You can view this customer but not change their reorder date.');
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    const c = this.customerOf(a, customerId);
    const collection = this.connection.collection(OVERRIDES);
    if (expectedOn === null) {
      await collection.deleteOne({ organizationId, customerId });
    } else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedOn) || Number.isNaN(Date.parse(`${expectedOn}T00:00:00Z`))) throw new BadRequestException('The date must be YYYY-MM-DD.');
      await collection.updateOne(
        { organizationId, customerId },
        { $set: { organizationId, customerId, expectedOn, cycleKey: this.cycleKeyOf(c.purchases), by: caller.sub, byName: text(caller.email) || 'Team member', at: new Date() } },
        { upsert: true },
      );
    }
    // The open follow-up moves with it.
    const reorder = this.predict(a, c, expectedOn === null ? null : { cycleKey: this.cycleKeyOf(c.purchases), expectedOn });
    if (reorder.expectedOn) {
      await this.connection
        .collection(OPPORTUNITIES)
        .updateMany(
          { organizationId, customerId, status: { $in: OPEN_STATUSES } },
          { $set: { expectedReorderOn: reorder.expectedOn, method: reorder.method ?? 'estimated', updatedAt: new Date() } },
        );
    }
    await this.syncCustomers(a, [customerId], false);
    return reorder;
  }

  // ---- follow-ups (Phase 3) --------------------------------------------------------------------------------

  private present(o: OpportunityDoc & { _id: Types.ObjectId }, today: string) {
    const due = dueOn(o);
    const { _id, organizationId: _org, history, ...rest } = o as OpportunityDoc & { _id: Types.ObjectId };
    return {
      id: _id.toString(),
      ...rest,
      history: (history ?? []).slice(-20),
      dueOn: due,
      dueState: !isOpen(o.status) ? 'closed' : due < today ? 'overdue' : due === today ? 'due_today' : 'upcoming',
    };
  }

  async listFollowUps(caller: JwtPayload, query: { view?: string; page?: number; pageSize?: number; search?: string; mine?: boolean; assignee?: string }) {
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    await this.ensureSynced(a);
    const view = (['all', 'upcoming', 'due_today', 'overdue', 'not_contacted', 'contacted', 'quotation_sent', 'converted', 'lost'].includes(query.view ?? '') ? query.view : 'all') as FollowUpView;
    const filter: Doc = { organizationId, ...viewFilter(view, a.today, a.settings) };
    if (query.mine) filter.assignedUserId = caller.sub;
    else if (query.assignee && /^[a-f0-9]{24}$/i.test(query.assignee)) filter.assignedUserId = query.assignee;
    const search = text(query.search, 80);
    if (search) {
      const rx = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$and = [...((filter.$and as Doc[]) ?? []), { $or: [{ customerName: rx }, { company: rx }, { customerId: search }] }];
    }
    const size = Math.min(100, Math.max(5, Math.floor(query.pageSize ?? 25) || 25));
    const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
    const collection = this.connection.collection(OPPORTUNITIES);
    const [total, docs] = await Promise.all([
      collection.countDocuments(filter),
      collection
        .find(filter)
        .sort({ expectedReorderOn: 1, _id: 1 })
        .skip((page - 1) * size)
        .limit(size)
        .toArray(),
    ]);
    return { view, page, pageSize: size, total, today: a.today, items: docs.map((d) => this.present(d as unknown as OpportunityDoc & { _id: Types.ObjectId }, a.today)) };
  }

  async dashboard(caller: JwtPayload) {
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    await this.ensureSynced(a);
    const col = this.connection.collection(OPPORTUNITIES);
    const count = (view: FollowUpView) => col.countDocuments({ organizationId, ...viewFilter(view, a.today, a.settings) });
    const [upcoming, dueToday, overdue, pipeline] = await Promise.all([
      count('upcoming'),
      count('due_today'),
      count('overdue'),
      col
        .aggregate([
          { $match: { organizationId, status: { $in: OPEN_STATUSES } } },
          {
            $group: {
              _id: null,
              value: { $sum: { $ifNull: ['$estimatedValue', 0] } },
              gp: { $sum: { $ifNull: ['$estimatedGrossProfit', 0] } },
              open: { $sum: 1 },
              valued: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$estimatedValue', null] }, null] }, 1, 0] } },
              withGp: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$estimatedGrossProfit', null] }, null] }, 1, 0] } },
            },
          },
        ])
        .toArray(),
    ]);
    const p = (pipeline[0] ?? {}) as Doc;
    const customers = [...a.customers.values()].filter((c) => !c.basis.archived);
    return {
      today: a.today,
      timeZone: a.timeZone,
      currency: customers[0]?.basis.currency ?? 'INR',
      totalCustomers: customers.length,
      upcomingReorders: upcoming,
      followUpsDueToday: dueToday,
      overdueFollowUps: overdue,
      openOpportunities: Number(p.open ?? 0),
      potentialPipeline: Number(p.value ?? 0),
      potentialGrossProfit: Number(p.withGp ?? 0) > 0 ? Number(p.gp ?? 0) : null,
      grossProfitCoverage: { withMargin: Number(p.withGp ?? 0), open: Number(p.open ?? 0) },
      note: 'Pipeline is the estimated value of open reorder opportunities (median of each customer’s recent orders). Gross profit counts only customers with a recorded margin.',
    };
  }

  async updateFollowUp(
    caller: JwtPayload,
    id: string,
    body: { action: OpportunityAction; note?: string; nextFollowUpOn?: string; assigneeId?: string; lostReason?: string; quotationId?: string; expectedOn?: string },
  ) {
    if (!canEdit(caller)) throw new ForbiddenException('You can view follow-ups but not change them.');
    if (!isValidObjectId(id)) throw new NotFoundException('Follow-up not found.');
    const organizationId = caller.organizationId;
    const col = this.connection.collection(OPPORTUNITIES);
    const opp = (await col.findOne({ _id: new Types.ObjectId(id), organizationId })) as unknown as (OpportunityDoc & { _id: Types.ObjectId }) | null;
    if (!opp) throw new NotFoundException('Follow-up not found.');
    const problem = canApply(opp.status, body.action);
    if (problem) throw new BadRequestException(problem);
    const now = new Date();
    const by = caller.sub;
    const byName = text(caller.email) || 'Team member';
    const set: Doc = { updatedAt: now };
    const push: Doc = {};
    const note = text(body.note, 2000);
    const addHistory = (status: OpportunityStatus, extra?: string) => (push.history = { status, at: now, by, ...(extra ? { note: extra } : {}) });
    if (note) push.notes = { id: randomUUID(), text: note, by, byName, at: now };
    const isDay = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

    switch (body.action) {
      case 'add_note':
        if (!note) throw new BadRequestException('Write the note.');
        break;
      case 'mark_contacted':
        set.status = 'contacted';
        set.contactedAt = now;
        addHistory('contacted', note || undefined);
        if (body.nextFollowUpOn) {
          if (!isDay(body.nextFollowUpOn)) throw new BadRequestException('The follow-up date must be YYYY-MM-DD.');
          set.nextFollowUpOn = body.nextFollowUpOn;
        }
        break;
      case 'schedule':
        if (!isDay(body.nextFollowUpOn)) throw new BadRequestException('Pick the next follow-up date (YYYY-MM-DD).');
        set.nextFollowUpOn = body.nextFollowUpOn;
        break;
      case 'set_expected':
        await this.setExpectedReorder(caller, opp.customerId, isDay(body.expectedOn) ? body.expectedOn! : null);
        return this.present((await col.findOne({ _id: opp._id })) as unknown as OpportunityDoc & { _id: Types.ObjectId }, (await this.analysis(organizationId)).today);
      case 'assign': {
        const assignee = await this.assignable(caller, body.assigneeId);
        set.assignedUserId = assignee?.id ?? null;
        set.assignedName = assignee?.name ?? null;
        break;
      }
      case 'quotation_created': {
        const quotationId = text(body.quotationId, 64);
        if (!isValidObjectId(quotationId)) throw new BadRequestException('Which quotation?');
        const quote = await this.connection.collection('crm_quotes').findOne({ _id: new Types.ObjectId(quotationId), organizationId }, { projection: { quoteNumber: 1 } });
        if (!quote) throw new BadRequestException('That quotation is not one of this business’s.');
        set.status = 'quotation_sent';
        set.quotationId = quotationId;
        set.quotationNumber = text(quote.quoteNumber, 50) || undefined;
        addHistory('quotation_sent');
        break;
      }
      case 'close':
        set.status = 'closed';
        set.closedAt = now;
        addHistory('closed', note || undefined);
        break;
      case 'mark_lost': {
        const reason = text(body.lostReason, 500);
        if (!reason) throw new BadRequestException('Say why the opportunity was lost.');
        set.status = 'lost';
        set.lostReason = reason;
        set.closedAt = now;
        addHistory('lost', reason);
        break;
      }
      case 'reopen':
        set.status = opp.contactedAt ? 'contacted' : 'not_contacted';
        set.closedAt = null;
        set.lostReason = null;
        addHistory(set.status as OpportunityStatus, note || undefined);
        break;
      default:
        throw new BadRequestException('Unknown action.');
    }
    const update: Doc = { $set: set };
    if (Object.keys(push).length) update.$push = push;
    // Only if nobody changed its status meanwhile.
    const res = await col.updateOne({ _id: opp._id, organizationId, status: opp.status }, update);
    if (res.matchedCount === 0) throw new BadRequestException('This follow-up was just changed by someone else — reload and try again.');
    const a = await this.analysis(organizationId);
    return this.present((await col.findOne({ _id: opp._id })) as unknown as OpportunityDoc & { _id: Types.ObjectId }, a.today);
  }

  /** Who the caller may assign a follow-up to: owners/admins anyone active in the business; a manager, people of their own store. */
  private async assignable(caller: JwtPayload, assigneeId?: string): Promise<{ id: string; name: string } | null> {
    if (!assigneeId) return null;
    if (!isValidObjectId(assigneeId)) throw new BadRequestException('Unknown salesperson.');
    const user = await this.connection
      .collection('users')
      .findOne({ _id: new Types.ObjectId(assigneeId), organizationId: caller.organizationId, active: { $ne: false } }, { projection: { name: 1, email: 1, storeId: 1 } });
    if (!user) throw new BadRequestException('That person is not an active member of this business.');
    if (!isAdmin(caller) && caller.storeId && user.storeId && user.storeId !== caller.storeId)
      throw new ForbiddenException('You can assign follow-ups only to people of your own store.');
    return { id: user._id.toString(), name: text(user.name, 120) || text(user.email, 120) || 'Team member' };
  }

  // ---- keeping opportunities in step with the records (Phase 10) -------------------------------------------

  /** First visit after a deploy (or for a business the daily run hasn't reached yet): build its opportunities now, without notifying. */
  private async ensureSynced(a: OrgAnalysis) {
    const any = await this.connection.collection(RUNS).findOne({ organizationId: a.organizationId }, { projection: { _id: 1 } });
    if (any) return;
    await this.syncCustomers(a, undefined, false);
    await this.connection
      .collection(RUNS)
      .updateOne({ organizationId: a.organizationId, day: `bootstrap` }, { $setOnInsert: { organizationId: a.organizationId, day: 'bootstrap', status: 'done', at: new Date() } }, { upsert: true });
  }

  async syncNow(caller: JwtPayload) {
    if (!canEdit(caller)) throw new ForbiddenException('You can view follow-ups but not refresh them.');
    const a = await this.analysis(caller.organizationId, true);
    return this.syncCustomers(a, undefined, false);
  }

  /**
   * Brings every opportunity of the business in step with its records, in batches. Idempotent: the same
   * records give the same opportunities (unique per customer and purchase cycle), so running it twice
   * changes nothing. With `notify`, also sends what is due today (each situation once per person).
   */
  async syncCustomers(a: OrgAnalysis, onlyIds?: string[], notify = false): Promise<SyncResult> {
    const organizationId = a.organizationId;
    const dayOf = (d: Date) => businessDayOf(a.timeZone, d);
    const col = this.connection.collection(OPPORTUNITIES);
    const result: SyncResult = { customers: 0, created: 0, updated: 0, converted: 0, quotationSent: 0, notifications: 0 };
    const ids = (onlyIds ?? [...a.customers.keys()]).filter((id) => {
      const c = a.customers.get(id);
      return c && !c.basis.archived;
    });
    const users = notify ? await this.people(organizationId) : null;
    let sent = 0;

    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      const [overrides, openDocs] = await Promise.all([
        this.manualDates(organizationId, chunk),
        col.find({ organizationId, customerId: { $in: chunk }, status: { $in: OPEN_STATUSES } }).toArray(),
      ]);
      const openByCustomer = new Map<string, Doc[]>();
      for (const d of openDocs) openByCustomer.set(text(d.customerId), [...(openByCustomer.get(text(d.customerId)) ?? []), d]);
      const ops: Doc[] = [];
      const now = new Date();

      for (const customerId of chunk) {
        const c = a.customers.get(customerId)!;
        result.customers += 1;
        const reorder = this.predict(a, c, overrides.get(customerId));
        const cycleKey = this.cycleKeyOf(c.purchases);
        const latest = c.purchases.orders.find((o) => o.date);
        const state: CustomerState = {
          lastOrderId: latest?.id,
          lastOrderOn: latest?.date ? dayOf(latest.date) : undefined,
          quotes: c.basis.quotes.map((q) => ({ id: q.id, number: q.number, on: q.date ? dayOf(q.date) : undefined, state: q.state })),
        };

        // Records first: a newer order converts an open opportunity; a new quotation marks it sent.
        for (const open of openByCustomer.get(customerId) ?? []) {
          const t = automaticTransition(open as unknown as OpportunityDoc, state, dayOf);
          if (!t) continue;
          if (t.status === 'converted') result.converted += 1;
          else result.quotationSent += 1;
          ops.push({
            updateOne: {
              filter: { _id: open._id, status: open.status },
              update: {
                $set: { status: t.status, updatedAt: now, ...(t.convertedOrderId ? { convertedOrderId: t.convertedOrderId, closedAt: now } : {}), ...(t.quotationId ? { quotationId: t.quotationId, quotationNumber: t.quotationNumber } : {}) },
                $push: { history: { status: t.status, at: now, by: 'system', note: t.status === 'converted' ? 'A new order was recorded.' : 'A quotation was raised.' } },
              },
            },
          });
        }

        const due = reorder.status === 'overdue' || reorder.status === 'due_today' || reorder.status === 'upcoming';
        if (!due || !reorder.expectedOn || (cycleKey === 'no-order' && reorder.method !== 'manual')) continue;
        const lastOrder = c.purchases.orders.find((o) => o.id === latest?.id);
        const recommendations = this.recommend(a, c, reorder);
        const estimatedValue = reorder.estimatedOrderValue;
        const marginPct = c.purchases.summary.averageMarginPct;
        const fields = {
          customerName: c.basis.name,
          company: c.basis.company,
          currency: c.basis.currency,
          lastOrderId: latest?.id,
          lastPurchaseOn: reorder.lastPurchaseOn ?? undefined,
          lastOrderValue: lastOrder?.value,
          lastOrderMarginPct: lastOrder?.marginPct ?? null,
          expectedReorderOn: reorder.expectedOn,
          method: reorder.method ?? 'estimated',
          confidence: reorder.confidence,
          recommendedProducts: recommendations.items.slice(0, 5).map((r) => ({ key: r.key, name: r.name, quantity: r.suggestedQuantity })),
          estimatedValue,
          estimatedGrossProfit: estimatedValue !== null && marginPct !== null ? Math.round(estimatedValue * marginPct) / 100 : null,
        };
        const assigned = c.basis.repUserId && isValidObjectId(c.basis.repUserId) ? { assignedUserId: c.basis.repUserId, assignedName: c.basis.repName } : {};
        // Raised once per cycle (unique index); a lost or closed one for this cycle is not raised again.
        ops.push({
          updateOne: {
            filter: { organizationId, customerId, cycleKey },
            update: {
              $setOnInsert: { organizationId, customerId, cycleKey, status: 'not_contacted', notes: [], history: [{ status: 'not_contacted', at: now, by: 'system' }], createdAt: now, ...assigned },
            },
            upsert: true,
          },
        });
        // Kept current while it is open (never overrides a person's own decisions).
        ops.push({ updateOne: { filter: { organizationId, customerId, cycleKey, status: { $in: OPEN_STATUSES } }, update: { $set: { ...fields, updatedAt: now } } } });
      }

      if (ops.length) {
        const res = await col.bulkWrite(ops as unknown as Parameters<typeof col.bulkWrite>[0], { ordered: true });
        result.created += res.upsertedCount;
        result.updated += res.modifiedCount;
      }

      if (notify && users && a.settings.notificationsEnabled && sent < MAX_NOTIFICATIONS_PER_RUN) {
        const open = await col.find({ organizationId, customerId: { $in: chunk }, status: { $in: OPEN_STATUSES } }).toArray();
        for (const doc of open) {
          if (sent >= MAX_NOTIFICATIONS_PER_RUN) break;
          const c = a.customers.get(text(doc.customerId));
          if (!c) continue;
          const quote = doc.quotationId ? c.basis.quotes.find((q) => q.id === doc.quotationId) : undefined;
          const lapsed = c.purchases.summary.lastPurchaseAt ? (Date.now() - c.purchases.summary.lastPurchaseAt.getTime()) / 86_400_000 >= a.settings.notPurchasedRecentlyDays : false;
          const events = dueNotifications(
            { ...(doc as unknown as OpportunityDoc), id: doc._id.toString(), quotationOn: quote?.date ? dayOf(quote.date) : undefined, quotationState: quote?.state },
            a.today,
            a.settings,
          ).map((e) => (lapsed && e.event === 'reorder_overdue' ? { ...e, key: e.key.replace(/:\d+$/, ':0') } : e));
          const recipients = this.recipientsFor(users, text(doc.assignedUserId) || c.basis.repUserId, a.settings.notifyManagers);
          for (const event of events) {
            for (const userId of recipients) {
              if (sent >= MAX_NOTIFICATIONS_PER_RUN) break;
              if (await this.notifyOnce(organizationId, userId, event.key, event, text(doc.customerId))) sent += 1;
            }
          }
        }
      }
    }
    result.notifications = sent;
    if (sent >= MAX_NOTIFICATIONS_PER_RUN) this.logger.warn(`Customer Growth notification cap reached for org ${organizationId}`);
    return result;
  }

  // ---- notifications (Phase 4) --------------------------------------------------------------------------------

  private async people(organizationId: string): Promise<Map<string, Doc>> {
    const docs = await this.connection
      .collection('users')
      .find({ organizationId, active: { $ne: false } }, { projection: { roles: 1, storeId: 1, reportingManagerId: 1, permissions: 1 } })
      .toArray();
    return new Map(docs.map((u) => [u._id.toString(), u]));
  }

  /**
   * Who hears about a customer's follow-up: the salesperson (when they may open Customers), and — when the
   * business wants managers told — the person they report to (Users → reporting manager), else the managers of
   * their store. With nobody assigned, the owners and admins.
   */
  recipientsFor(users: Map<string, Doc>, salespersonId: string | undefined, notifyManagers: boolean): string[] {
    const mayOpen = (u: Doc | undefined) => {
      if (!u) return false;
      const roles: string[] = Array.isArray(u.roles) ? u.roles : [];
      if (roles.some((r) => r === 'owner' || r === 'admin' || r === 'manager')) return true;
      return Array.isArray(u.permissions) && u.permissions.includes('customers:view');
    };
    const out = new Set<string>();
    const rep = salespersonId ? users.get(salespersonId) : undefined;
    if (rep && mayOpen(rep)) out.add(salespersonId!);
    const withRole = (role: string) => [...users.entries()].filter(([, u]) => (u.roles ?? []).includes(role)).map(([id]) => id);
    if (!rep) {
      for (const id of [...withRole('owner'), ...withRole('admin')]) out.add(id);
    } else if (notifyManagers) {
      const manager = text(rep.reportingManagerId);
      if (manager && mayOpen(users.get(manager))) out.add(manager);
      else if (rep.storeId) for (const id of withRole('manager')) if (users.get(id)?.storeId === rep.storeId && id !== salespersonId) out.add(id);
    }
    return [...out];
  }

  /** Sends one situation to one person once, ever: the ledger's unique key is claimed first; a failed send gives it back. */
  private async notifyOnce(organizationId: string, userId: string, key: string, event: { title: string; description: string; severity: 'info' | 'warning'; event: string }, customerId: string): Promise<boolean> {
    const ledger = this.connection.collection(NOTIFICATION_LEDGER);
    try {
      await ledger.insertOne({ organizationId, userId, key, event: event.event, customerId, at: new Date() });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
    try {
      await this.notifications.create(
        userId,
        { kind: event.severity === 'warning' ? 'warning' : 'system', title: event.title, description: event.description, source: 'customer_growth', entityType: 'customer', entityId: customerId },
        organizationId,
      );
      return true;
    } catch (err) {
      await ledger.deleteOne({ organizationId, userId, key }).catch(() => undefined);
      this.logger.warn(`Customer Growth notification not sent (org ${organizationId}): ${(err as Error).message}`);
      return false;
    }
  }

  // ---- the AI (Phases 6 and 7): only when asked, billed, and checked ----------------------------------------------

  private recommendationHash(c: CustomerFacts, recs: RecommendationSet): string {
    return createHash('sha256')
      .update(JSON.stringify([c.purchases.summary.totalOrders, c.purchases.summary.lastPurchaseAt, recs.items.map((i) => [i.key, i.suggestedQuantity, i.suggestedUnitPrice, i.estimatedCost])]))
      .digest('hex')
      .slice(0, 24);
  }

  private async savedInsight(organizationId: string, customerId: string, hash: string) {
    const saved = await this.connection.collection(AI_CACHE).findOne({ organizationId, customerId, kind: 'recommendations' });
    if (!saved) return null;
    return { ...(saved.result as RecommendationInsight), generatedAt: saved.generatedAt as Date, stale: saved.factsHash !== hash };
  }

  private async callAgent(caller: JwtPayload, path: string, body: Doc, feature: string): Promise<unknown> {
    if (caller.aiAccessEnabled === false) throw new ForbiddenException('AI access has been disabled for your account by an administrator.');
    const organizationId = caller.organizationId;
    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, caller.sub), caller.sub, requestId, feature);
    try {
      const token = this.jwt.sign({ sub: caller.sub, organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(this.http.post(`${this.pythonAgentUrl}${path}`, { ...body, request_id: requestId }, { headers: { Authorization: `Bearer ${token}` }, timeout: 120_000 }));
      await this.reservations.settle(requestId);
      return data;
    } catch (err) {
      await this.reservations.release(requestId);
      // The customer's facts are never logged — only that the call failed.
      this.logger.error(`Customer Growth AI call ${path} failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('The AI couldn’t answer right now. Please try again in a minute.');
    }
  }

  /** Facts for the AI: no contact details, only what the screens show — numbered so answers can cite them. */
  private facts(a: OrgAnalysis, c: CustomerFacts, reorder: ReorderPrediction, recs: RecommendationSet) {
    const evidence: { id: string; kind: string; data: Doc }[] = [];
    const add = (kind: string, data: Doc) => {
      const id = `E${evidence.length + 1}`;
      evidence.push({ id, kind, data });
      return id;
    };
    add('purchase_summary', { ...c.purchases.summary, payment: c.purchases.summary.payment });
    add('margin', { ...c.purchases.margin, sellingPriceTrends: c.purchases.margin.sellingPriceTrends.slice(0, 5) });
    add('reorder_prediction', reorder as unknown as Doc);
    for (const o of c.purchases.orders.slice(0, 30))
      add('order', { number: o.number, date: o.date, value: o.value, netSales: o.netSales, cost: o.cost, grossProfit: o.grossProfit, marginPct: o.marginPct, paid: o.paid, outstanding: o.outstanding, lines: o.lines.map((l) => ({ product: l.product, quantity: l.quantity, unitPrice: l.unitPrice, salesValue: l.salesValue })) });
    for (const p of c.purchases.products.slice(0, 20)) add('product', { name: p.name, orders: p.orders, quantity: p.quantity, netSales: p.netSales, lastPurchasedAt: p.lastPurchasedAt, lastUnitPrice: p.lastUnitPrice, attributableProfit: p.attributable });
    for (const q of c.basis.quotes.slice(0, 15)) add('quotation', { number: q.number, name: q.name, date: q.date, amount: q.amount, state: q.state, validUntil: q.expiresAt, items: q.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPrice: i.unitPrice })) });
    for (const r of recs.items) add('recommendation_candidate', { ...r } as unknown as Doc);
    return {
      today: a.today,
      currency: c.basis.currency,
      customer: { name: c.basis.name, company: c.basis.company ?? null, salesperson: c.basis.repName ?? null },
      pricingPolicy: { minimumMarkupPct: c.basis.minimumMarkupPct ?? null, salesDiscountPct: c.basis.salesDiscountPct ?? null, targetMargin: recs.targetMargin },
      knownGaps: [...c.purchases.summary.notes, ...recs.notes],
      evidence,
    };
  }

  async recommendationInsight(caller: JwtPayload, customerId: string, refresh: boolean) {
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    const c = this.customerOf(a, customerId);
    const reorder = this.predict(a, c, (await this.manualDates(organizationId, [customerId])).get(customerId));
    const recs = this.recommend(a, c, reorder);
    const hash = this.recommendationHash(c, recs);
    const saved = await this.savedInsight(organizationId, customerId, hash);
    if (saved && !saved.stale && !refresh) return saved;
    if (!recs.items.length) throw new BadRequestException('There is nothing to recommend yet: this customer has no itemised order.');
    const raw = await this.callAgent(caller, '/customers/growth/recommendations', this.facts(a, c, reorder, recs), 'customer-growth');
    const result = validateRecommendationInsight(raw, recs.items.map((i) => i.key));
    const generatedAt = new Date();
    await this.connection
      .collection(AI_CACHE)
      .updateOne({ organizationId, customerId, kind: 'recommendations' }, { $set: { organizationId, customerId, kind: 'recommendations', result, factsHash: hash, generatedAt, generatedBy: caller.sub } }, { upsert: true });
    return { ...result, generatedAt, stale: false };
  }

  async ask(caller: JwtPayload, customerId: string, question: string): Promise<AssistantAnswer & { evidence: { id: string; kind: string; label: string }[] }> {
    const q = text(question, 500);
    if (q.length < 3) throw new BadRequestException('Ask a question about this customer.');
    const organizationId = caller.organizationId;
    const a = await this.analysis(organizationId);
    const c = this.customerOf(a, customerId);
    const reorder = this.predict(a, c, (await this.manualDates(organizationId, [customerId])).get(customerId));
    const recs = this.recommend(a, c, reorder);
    const facts = this.facts(a, c, reorder, recs);
    const raw = await this.callAgent(caller, '/customers/growth/ask', { ...facts, question: q }, 'customer-growth');
    const answer = validateAnswer(raw, facts.evidence.map((e) => e.id));
    const label = (e: { kind: string; data: Doc }) => text(e.data.number) || text(e.data.name) || e.kind.replace(/_/g, ' ');
    return { ...answer, evidence: facts.evidence.filter((e) => answer.citations.includes(e.id)).map((e) => ({ id: e.id, kind: e.kind, label: label(e) })) };
  }
}

export function isAdmin(caller: Pick<JwtPayload, 'roles'>) {
  return caller.roles.includes('owner') || caller.roles.includes('admin');
}

/** Changing follow-ups and reorder dates is the Customers module's "edit" (owners/admins/managers always; a permission list must hold it). */
export function canEdit(caller: Pick<JwtPayload, 'roles' | 'permissions'>) {
  if (isPermissionManaged(caller)) return holdsPermission(caller, 'customers', 'edit');
  return caller.roles.some((r) => r === 'owner' || r === 'admin' || r === 'manager');
}
