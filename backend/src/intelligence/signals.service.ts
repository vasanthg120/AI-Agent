import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types, isValidObjectId } from 'mongoose';
import { BusinessesOverviewService } from '../analytics-dashboard/businesses-overview.service';
import { VendorProfitabilityService } from '../business-intelligence/vendor-profitability.service';
import { businessDayOf, validTimeZone } from '../common/business-day';
import { countedOnDays } from '../crm/deal-filter.util';
import { Deal, DealDocument } from '../crm/schemas/deal.schema';
import { Quote, QuoteDocument } from '../crm/schemas/quote.schema';
import { runWithDataSourceScope } from '../data-sources/data-source-context';
import { DataSourcesService } from '../data-sources/data-sources.service';
import { currencyOf } from '../data-sources/scope-currency';
import { EmailIntelligenceService } from '../email-intelligence/email-intelligence.service';
import { balanceOf, currencyOf as financeCurrencyOf, effectiveStatus, effectiveStatusExpr } from '../finance/finance-calculations';
import { financeContext } from '../finance/finance-context';
import { financeDuplicates } from '../finance/finance-duplicates';
import { FinanceDocument, FinanceDocumentDocument } from '../finance/schemas/finance-document.schema';
import { isOrganizationBlocked } from '../organizations/schemas/organization.schema';
import { AgentId } from './insight.types';
import {
  BusinessRef,
  CustomerHistory,
  detectCallReviews,
  detectCallTrends,
  detectCustomers,
  detectDealRisks,
  detectInbox,
  detectLowMargins,
  detectOverdueBills,
  detectOverdueFollowUps,
  detectRevenuePace,
  detectSync,
  OpenDeal,
  OverdueBill,
  PendingQuote,
  PersonCallScores,
  QuoteMargin,
  ReviewedCall,
  THRESHOLDS,
  WaitingEmail,
} from './detectors';
import { InsightDraft } from './insight.types';

type Doc = Record<string, any>;
const DAY = 24 * 60 * 60 * 1000;

/** What one agent found in one business: its insights, or why it couldn't look. */
export interface AgentFindings {
  agent: AgentId;
  ok: boolean;
  insights: InsightDraft[];
  error?: string;
  // What it read, for the run log ("read 350 open deals").
  read: string;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : 0;
};

/** One customer across quotations: their email, else their company name. */
export function customerIdentity(details: Doc | undefined): { identity: string; name: string; email?: string } | null {
  const email = typeof details?.email === 'string' ? details.email.trim().toLowerCase() : '';
  const company = typeof details?.companyName === 'string' ? details.companyName.trim() : '';
  const contact = typeof details?.contactName === 'string' ? details.contactName.trim() : '';
  if (!email && !company) return null;
  return { identity: email || company.toLowerCase(), name: company || contact || email, email: email || undefined };
}

/** The address in "Name <a@b.com>" or a bare address. */
export function addressOf(from: string): string | undefined {
  const inBrackets = /<([^>]+@[^>]+)>/.exec(from)?.[1];
  const bare = /[^\s<>"']+@[^\s<>"']+/.exec(from)?.[0];
  return (inBrackets ?? bare)?.trim().toLowerCase();
}

// Reads what each agent needs from one business's records and hands it to the
// detectors. Deals and quotations are read in the business's default CRM (its
// data-source scope), as the Dashboard reads them, so a figure here is the
// same figure there. Each agent's reading is separate: one failing (a mailbox
// service down) never stops the others, and its insights are then left as they
// were rather than marked resolved.
@Injectable()
export class SignalsService {
  private readonly logger = new Logger(SignalsService.name);

  constructor(
    @InjectConnection() private connection: Connection,
    @InjectModel(Deal.name) private dealModel: Model<DealDocument>,
    @InjectModel(Quote.name) private quoteModel: Model<QuoteDocument>,
    private dataSources: DataSourcesService,
    private emails: EmailIntelligenceService,
    private overview: BusinessesOverviewService,
    @InjectModel(FinanceDocument.name) private financeModel: Model<FinanceDocumentDocument>,
    private profitability: VendorProfitabilityService,
  ) {}

  private col(name: string) {
    return this.connection.collection(name);
  }

  /** Every business Haive watches: not archived or suspended. */
  async businesses(organizationIds?: string[]): Promise<BusinessRef[]> {
    const filter: Doc = {};
    if (organizationIds) filter._id = { $in: organizationIds.filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id)) };
    const orgs = await this.col('organizations').find(filter, { projection: { name: 1, timezone: 1, status: 1 } }).toArray();
    const live = orgs.filter((o) => !isOrganizationBlocked(o.status));
    return this.refs(live);
  }

  /** One business, as the detectors see it. */
  async business(organizationId: string): Promise<BusinessRef | null> {
    if (!isValidObjectId(organizationId)) return null;
    const org = await this.col('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { name: 1, timezone: 1, status: 1 } });
    if (!org) return null;
    return (await this.refs([org]))[0] ?? null;
  }

  private async refs(orgs: Doc[]): Promise<BusinessRef[]> {
    const ids = orgs.map((o) => o._id.toString());
    const sources = await this.col('crm_data_sources')
      .find({ organizationId: { $in: ids }, provider: { $ne: 'haive_native' } }, { projection: { organizationId: 1, provider: 1, metadata: 1, isDefault: 1 } })
      .sort({ isDefault: -1 })
      .toArray();
    return orgs.map((o) => {
      const id = o._id.toString();
      const source = sources.find((s) => s.organizationId === id);
      return { id, name: o.name ?? 'Business', timeZone: validTimeZone(o.timezone), currency: source ? currencyOf(source as never) : 'INR' };
    });
  }

  private async inBusiness<T>(organizationId: string, fn: () => Promise<T>): Promise<T> {
    const scope = await this.dataSources.resolveScope(organizationId, undefined);
    return runWithDataSourceScope(scope, fn);
  }

  /** What the given agents find in one business now. */
  async findings(business: BusinessRef, agents: AgentId[], now: Date): Promise<AgentFindings[]> {
    const want = new Set(agents);
    const jobs: Promise<AgentFindings>[] = [];
    const run = (agent: AgentId, fn: () => Promise<{ insights: InsightDraft[]; read: string }>) =>
      jobs.push(
        fn()
          .then((r) => ({ agent, ok: true, ...r }))
          .catch((err: Error) => {
            this.logger.warn(`${agent} agent could not read ${business.name}: ${err.message}`);
            return { agent, ok: false, insights: [], read: '', error: err.message };
          }),
      );
    // Customer (quotations) and finance read the same quotations: one read, both agents.
    const quotes = want.has('customer') || want.has('finance') ? this.quoteSignals(business, now) : null;
    // Each consumer handles the failure itself; this only keeps a shared read that fails from being reported as unhandled.
    quotes?.catch(() => undefined);

    if (want.has('orchestrator') || want.has('customer')) {
      // Connections and new enquiries come from the same look as Haive's proactive alerts.
      const alerts = this.overview.alertSignals({ ...business, isMain: false, isCurrent: false }, now);
      alerts.catch(() => undefined);
      if (want.has('orchestrator'))
        run('orchestrator', async () => {
          const s = await alerts;
          return { insights: detectSync(business, s.syncProblems), read: 'mailbox and CRM connections' };
        });
      if (want.has('customer'))
        run('customer', async () => {
          const [s, q, inbox, waiting] = await Promise.all([
            alerts,
            quotes!,
            this.emails.businessInboxCounts(business.id, now),
            this.emails.businessInboxList(business.id, 'waiting', 200, now),
          ]);
          const byEmail = new Map<string, WaitingEmail>();
          for (const row of waiting.items) {
            const address = addressOf(row.from);
            if (!address) continue;
            const seen = byEmail.get(address);
            const at = new Date(row.receivedAt);
            if (!seen) byEmail.set(address, { count: 1, oldest: at, subject: row.subject });
            else byEmail.set(address, { count: seen.count + 1, oldest: at < seen.oldest ? at : seen.oldest, subject: at < seen.oldest ? row.subject : seen.subject });
          }
          const rows = waiting.items.map((r) => ({ id: r.id, subject: r.subject, from: r.from, receivedAt: new Date(r.receivedAt) }));
          const insights = [
            ...detectInbox(business, s.enquiriesWaiting, inbox, rows, now),
            ...detectCustomers(business, q.pending, q.history, byEmail, now).filter((i) => i.kind === 'customer_at_risk'),
          ];
          return { insights, read: `${q.pending.length} quotations awaiting a decision, ${inbox.waiting} emails waiting` };
        });
    }
    if (want.has('finance'))
      run('finance', async () => {
        const [q, margins, bills] = await Promise.all([quotes!, this.margins(business, now), this.overdueBills(business, now)]);
        return {
          insights: [
            ...detectCustomers(business, q.pending, new Map(), new Map(), now).filter((i) => i.kind === 'quotes_waiting'),
            ...detectLowMargins(business, margins),
            ...detectOverdueBills(business, bills.bills, bills.today),
          ],
          read: `${q.pending.length} quotations, ${margins.length} fully costed agreed quotations, ${bills.bills.length} overdue vendor bills`,
        };
      });
    if (want.has('business')) run('business', () => this.revenue(business, now));
    if (want.has('sales')) run('sales', () => this.deals(business, now));
    if (want.has('calls') || want.has('employee')) {
      const calls = this.calls(business, now);
      if (want.has('calls'))
        run('calls', async () => {
          const c = await calls;
          return { insights: detectCallReviews(business, c.reviewed, now), read: `${c.reviewed.length} reviewed calls this week` };
        });
      if (want.has('employee'))
        run('employee', async () => {
          const [c, tasks] = await Promise.all([calls, this.overdueTasks(business, now)]);
          return {
            insights: [...detectCallTrends(business, c.people), ...detectOverdueFollowUps(business, tasks, now)],
            read: `call scores of ${c.people.length} people, ${tasks.length} overdue tasks`,
          };
        });
    }
    return Promise.all(jobs);
  }

  private async revenue(business: BusinessRef, now: Date) {
    const today = businessDayOf(business.timeZone, now);
    const monthStart = `${today.slice(0, 7)}-01`;
    const day = Number(today.slice(8, 10));
    const prev = new Date(`${monthStart}T00:00:00.000Z`);
    prev.setUTCMonth(prev.getUTCMonth() - 1);
    const lastFrom = prev.toISOString().slice(0, 10);
    const daysInPrev = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth() + 1, 0)).getUTCDate();
    const lastTo = `${lastFrom.slice(0, 8)}${String(Math.min(day, daysInPrev)).padStart(2, '0')}`;
    const sum = (from: string, to: string) =>
      this.dealModel
        .aggregate<{ value: number; count: number }>([
          { $match: { organizationId: business.id, dealStatus: 'won', ...countedOnDays(from, to, business.timeZone) } },
          { $group: { _id: null, value: { $sum: { $ifNull: ['$monetaryValue', 0] } }, count: { $sum: 1 } } },
        ])
        .exec()
        .then((rows) => ({ value: rows[0]?.value ?? 0, count: rows[0]?.count ?? 0 }));
    const [thisSpan, lastSpan] = await this.inBusiness(business.id, () => Promise.all([sum(monthStart, today), sum(lastFrom, lastTo)]));
    return { insights: detectRevenuePace(business, { today, thisSpan, lastSpan, lastFrom, lastTo }), read: `${thisSpan.count + lastSpan.count} won deals` };
  }

  private async deals(business: BusinessRef, now: Date) {
    const docs = await this.inBusiness(business.id, () =>
      this.dealModel
        .find({ organizationId: business.id, dealStatus: 'open' })
        .select({ name: 1, monetaryValue: 1, lastActivityAt: 1, updatedAt: 1, expectedClosingDate: 1 })
        .lean<Doc[]>()
        .exec(),
    );
    const deals: OpenDeal[] = docs.map((d) => ({
      id: d._id.toString(),
      name: String(d.name || 'Deal'),
      value: Number(d.monetaryValue) || 0,
      lastTouch: d.lastActivityAt ?? d.updatedAt,
      expectedClosingDate: typeof d.expectedClosingDate === 'string' ? d.expectedClosingDate : undefined,
    }));
    return { insights: detectDealRisks(business, deals, businessDayOf(business.timeZone, now), now), read: `${deals.length} open deals` };
  }

  private async quoteSignals(business: BusinessRef, now: Date): Promise<{ pending: PendingQuote[]; history: Map<string, CustomerHistory> }> {
    const projection = { clientDetails: 1, quoteName: 1, quoteNumber: 1, quoteAmount: 1, createdAt: 1, dealId: 1 };
    const [waiting, accepted] = await this.inBusiness(business.id, () =>
      Promise.all([
        this.quoteModel
          .find({
            organizationId: business.id,
            clientApprovalStatus: { $in: ['pending', 'awaiting_response'] },
            createdAt: { $gte: new Date(now.getTime() - THRESHOLDS.quoteMaxDays * DAY), $lte: new Date(now.getTime() - THRESHOLDS.quoteMinDays * DAY) },
          })
          .select(projection)
          .lean<Doc[]>()
          .exec(),
        this.quoteModel
          .find({ organizationId: business.id, clientApprovalStatus: 'approved', createdAt: { $gte: new Date(now.getTime() - 365 * DAY) } })
          .select({ clientDetails: 1, createdAt: 1 })
          .lean<Doc[]>()
          .exec(),
      ]),
    );
    const pending: PendingQuote[] = [];
    for (const q of waiting) {
      const who = customerIdentity(q.clientDetails);
      if (!who) continue;
      pending.push({
        id: q._id.toString(),
        dealId: q.dealId ? String(q.dealId) : undefined,
        label: String(q.quoteNumber || q.quoteName || q._id.toString().slice(-6)),
        customer: who.name,
        identity: who.identity,
        email: who.email,
        value: Number(q.quoteAmount) || 0,
        createdAt: new Date(q.createdAt),
      });
    }
    const dates = new Map<string, number[]>();
    for (const q of accepted) {
      const who = customerIdentity(q.clientDetails);
      if (!who || !q.createdAt) continue;
      dates.set(who.identity, [...(dates.get(who.identity) ?? []), new Date(q.createdAt).getTime()]);
    }
    const history = new Map<string, CustomerHistory>();
    for (const [identity, times] of dates) {
      const sorted = times.sort((a, b) => a - b);
      const gaps = sorted.slice(1).map((t, i) => Math.round((t - sorted[i]) / DAY));
      history.set(identity, {
        acceptedCount: sorted.length,
        lastAcceptedAt: new Date(sorted[sorted.length - 1]),
        typicalGapDays: gaps.length ? Math.max(1, median(gaps)) : undefined,
      });
    }
    return { pending, history };
  }

  /**
   * Agreed quotations of the last 90 days whose vendor costs are all known, from
   * Vendor Profitability's own calculation (never a second one), in the
   * business's default CRM as the Dashboard reads it.
   */
  private async margins(business: BusinessRef, now: Date): Promise<QuoteMargin[]> {
    const start = new Date(now.getTime() - 90 * DAY);
    // The period's end is exclusive: tomorrow, so today's bills are in.
    const end = new Date(now.getTime() + DAY);
    const { rows } = await this.inBusiness(business.id, () => this.profitability.getTransactions(business.id, start, end, {}));
    return rows
      .filter((r) => r.countedInTotals && r.profitAmount !== null && r.profitMarginPct !== null)
      .map((r) => ({
        id: r.transactionId,
        dealId: r.dealId,
        label: String(r.customerQuoteNo || r.transactionId.slice(-6)),
        customer: r.customerName || 'Customer',
        currency: financeCurrencyOf(r.quoteCurrency),
        quoteAmount: r.customerQuoteAmount,
        vendorCost: r.vendorInvoiceAmount,
        profit: r.profitAmount!,
        marginPct: r.profitMarginPct!,
      }));
  }

  /**
   * Vendor bills past their due date with money still owed, by the same rules
   * as the Finance dashboard: the organization's own calendar day, what is
   * still owed after payments and credits, nothing unread, cancelled or a
   * repeat upload of another bill.
   */
  private async overdueBills(business: BusinessRef, now: Date): Promise<{ today: string; bills: OverdueBill[] }> {
    const { today } = await financeContext(this.connection, business.id, now);
    const [duplicates, docs] = await Promise.all([
      financeDuplicates(this.financeModel, business.id),
      this.financeModel
        .find({
          organizationId: business.id,
          $or: [{ extractionStatus: 'completed' }, { reviewStatus: 'reviewed' }],
          $expr: { $eq: [effectiveStatusExpr(today), 'overdue'] },
        })
        .select({ vendorName: 1, invoiceNumber: 1, currency: 1, paymentAmount: 1, amountPaid: 1, amountCredited: 1, paymentStatus: 1, dueDate: 1, documentKind: 1 })
        .limit(2000)
        .lean<Doc[]>()
        .exec(),
    ]);
    const bills: OverdueBill[] = [];
    for (const d of docs) {
      const id = d._id.toString();
      if (duplicates.has(id) || effectiveStatus(d, today) !== 'overdue') continue;
      const balance = balanceOf(d);
      if (balance.outstanding <= 0) continue;
      bills.push({
        id,
        vendor: String(d.vendorName || 'Vendor'),
        invoiceNumber: d.invoiceNumber || undefined,
        currency: financeCurrencyOf(d.currency),
        outstanding: balance.outstanding,
        dueDate: typeof d.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.dueDate) ? d.dueDate : undefined,
        paidAmountUnknown: balance.paidAmountUnknown,
      });
    }
    return { today, bills };
  }

  private async names(ids: string[]): Promise<Map<string, string>> {
    const valid = [...new Set(ids)].filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id));
    const users = await this.col('users').find({ _id: { $in: valid } }, { projection: { name: 1, email: 1 } }).toArray();
    return new Map(users.map((u) => [u._id.toString(), String(u.name || u.email || 'Someone')]));
  }

  private async calls(business: BusinessRef, now: Date): Promise<{ reviewed: ReviewedCall[]; people: PersonCallScores[] }> {
    const period = THRESHOLDS.trendPeriodDays * DAY;
    const docs = await this.col('call_sessions')
      .find(
        { organizationId: business.id, overallScore: { $gt: 0 }, createdAt: { $gte: new Date(now.getTime() - 2 * period) } },
        {
          projection: {
            userId: 1,
            createdAt: 1,
            overallScore: 1,
            headline: 1,
            'evaluation.version': 1,
            'evaluation.analysis.objections': 1,
            'evaluation.analysis.buyingSignals': 1,
            'evaluation.challenge.missedOpportunities': 1,
            'evaluation.challenge.seriousConcerns': 1,
            'evaluation.conclusion.verdict': 1,
            'evaluation.conclusion.strengths': 1,
          },
        },
      )
      .toArray();
    const names = await this.names(docs.map((d) => String(d.userId)));
    const reviewed: ReviewedCall[] = [];
    const byPerson = new Map<string, PersonCallScores>();
    for (const d of docs) {
      const userId = String(d.userId);
      const at = new Date(d.createdAt);
      const score = Math.round(Number(d.overallScore) * 10) / 10;
      const person = byPerson.get(userId) ?? { userId, userName: names.get(userId) ?? 'Someone', recent: [], previous: [] };
      (now.getTime() - at.getTime() <= period ? person.recent : person.previous).push(score);
      byPerson.set(userId, person);
      const e: Doc | undefined = d.evaluation;
      if (e?.version !== 2) continue;
      reviewed.push({
        id: d._id.toString(),
        userId,
        userName: person.userName,
        at,
        score,
        verdict: e.conclusion?.verdict || undefined,
        headline: d.headline || undefined,
        missed: (e.challenge?.missedOpportunities ?? []).map((m: Doc) => ({ kind: String(m.kind ?? 'other'), text: String(m.text ?? ''), quote: m.evidence?.quote, at: m.at ?? null })),
        unhandledObjections: (e.analysis?.objections ?? [])
          .filter((o: Doc) => o.handling === 'not_handled')
          .map((o: Doc) => ({ objection: String(o.objection ?? ''), at: o.at ?? null })),
        missedSignals: (e.analysis?.buyingSignals ?? []).filter((s: Doc) => s.actedOn === false).map((s: Doc) => ({ signal: String(s.signal ?? ''), at: s.at ?? null })),
        concerns: (e.challenge?.seriousConcerns ?? []).map((c: Doc) => ({ kind: String(c.kind ?? 'other'), text: String(c.text ?? '') })),
        strengths: (e.conclusion?.strengths ?? []).map((s: Doc) => String(s.text ?? '')).filter(Boolean),
      });
    }
    return { reviewed, people: [...byPerson.values()] };
  }

  private async overdueTasks(business: BusinessRef, now: Date) {
    const docs = await this.col('customer_tasks')
      .find({ organizationId: business.id, status: { $ne: 'done' }, dueDate: { $lt: now }, assigneeId: { $exists: true, $ne: '' } }, { projection: { title: 1, dueDate: 1, assigneeId: 1, assigneeName: 1 } })
      .limit(2000)
      .toArray();
    const names = await this.names(docs.map((d) => String(d.assigneeId)));
    return docs.map((d) => ({
      id: d._id.toString(),
      title: String(d.title ?? 'Task'),
      dueDate: new Date(d.dueDate),
      assigneeId: String(d.assigneeId),
      assigneeName: names.get(String(d.assigneeId)) ?? String(d.assigneeName ?? 'Someone'),
    }));
  }
}
