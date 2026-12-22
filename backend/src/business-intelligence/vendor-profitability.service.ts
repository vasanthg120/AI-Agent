import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, isValidObjectId, Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Deal, DealDocument } from '../crm/schemas/deal.schema';
import { Quote, QuoteDocument } from '../crm/schemas/quote.schema';
import { QuotePaymentsService } from '../crm/quote-payments.service';
import { QuotePaymentDocument } from '../crm/schemas/quote-payment.schema';
import { FinanceDocument, FinanceDocumentDocument } from '../finance/schemas/finance-document.schema';
import { ReservationService } from '../billing/reservation.service';
import { balanceOf, currencyOf, effectiveStatus, primaryCurrency } from '../finance/finance-calculations';
import { financeContext } from '../finance/finance-context';
import { computeQuoteCosting, costingInputFrom, selectCountedQuotes, type CostingExclusion, type CostStatus, type QuoteExclusion } from '../finance/quote-costing';
import { Vendor, VendorDocument } from '../vendors/schemas/vendor.schema';
import { VendorQuote, VendorQuoteDocument } from '../vendors/schemas/vendor-quote.schema';

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * Vendor documents that belong to a period: by the date on the invoice, which
 * is when the cost arose, not by the day somebody uploaded it. A document with
 * no date on it falls back to its upload day (counted in coverage.undated).
 */
function inPeriod(start: Date, end: Date): FilterQuery<FinanceDocument> {
  const from = start.toISOString().slice(0, 10);
  const until = end.toISOString().slice(0, 10);
  return { $or: [{ invoiceDate: { $gte: from, $lt: until } }, { invoiceDate: { $in: [null, ''] }, createdAt: { $gte: start, $lt: end } }] } as FilterQuery<FinanceDocument>;
}

const LINKED = { $nin: [null, ''] };

/** How much of the period's vendor spending these figures actually cover. */
export interface ProfitabilityCoverage {
  invoices: number;
  // Linked to a customer quote or deal. The rest is spending no quote's profit includes.
  linked: number;
  unlinked: number;
  undated: number;
}

// "A, B" from a list with repeats (any letter case) and blanks, first
// spelling kept; undefined when nothing is left.
function joinDistinct(values: (string | undefined)[]): string | undefined {
  const byKey = new Map<string, string>();
  for (const v of values) {
    const trimmed = v?.trim();
    if (trimmed && !byKey.has(trimmed.toLowerCase())) byKey.set(trimmed.toLowerCase(), trimmed);
  }
  return byKey.size ? [...byKey.values()].join(', ') : undefined;
}

export interface VendorProfitabilityFilters {
  vendorId?: string[];
}

// One row per linked (Customer Quote <-> Vendor Invoice) transaction — the
// FinanceDocument.quoteId link Finance AI's "Customer Quote No" field
// creates (see FinanceDocumentsService.linkCustomerQuote), never the
// FinanceDocument.dealId link getOverview()/computeDealProfitability() key
// off below. quoteId is unconditionally set by that link flow; dealId is
// only back-filled when the linked Quote itself happens to have one, which
// most quotes never do — keying this view off quoteId instead is what makes
// every successfully-linked invoice actually show up here, regardless of
// whether a Deal exists.
//
// ONE ROW PER CUSTOMER QUOTE (since 2026-11-06): every vendor document linked
// to the quote is listed in `invoices` and their costs are added up once, by
// finance/quote-costing.ts — the same calculation Finance AI's quote costing
// shows. Before, each linked document was its own row: a quote with three
// vendor invoices showed three rows, each claiming "quote − this one invoice"
// as profit, and the totals counted the quote's amount three times.
export interface VendorProfitabilityInvoice {
  documentId: string;
  vendorName?: string;
  vendorInvoiceNumber?: string;
  vendorInvoiceAmount: number;
  vendorCurrency: string;
  invoiceDate?: string;
  status: string;
  // Left out of the cost: still being read, unreadable, another currency than
  // the quote, or the same bill uploaded again (quote-costing.ts).
  included: boolean;
  excludedReason?: CostingExclusion;
}

export interface VendorProfitabilityTransactionRow {
  // The customer quote's id: one row per quote.
  transactionId: string;
  dealId?: string;
  customerName?: string;
  customerQuoteNo?: string;
  customerQuoteAmount: number;
  quoteCurrency: string;
  quoteDate?: Date;
  quoteStatus?: string;
  // Every linked vendor, comma-separated (search and display).
  vendorName?: string;
  vendorInvoiceNumber?: string;
  // Sum of the counted invoices.
  vendorInvoiceAmount: number;
  vendorCurrency: string;
  // The latest invoice date.
  invoiceDate?: string;
  // The invoices' payment status when they all share one, otherwise 'mixed'.
  status: string;
  // No invoice could be counted because every one is in another currency
  // than the quote: no profit, and the row stays out of the totals.
  currencyMismatch: boolean;
  // null when there is no honest figure: no usable vendor cost yet, a currency
  // mismatch, or a quote the customer hasn't agreed to.
  profitAmount: number | null;
  profitMarginPct: number | null;
  // 'incomplete': some vendor documents couldn't be counted yet, so the profit
  // is provisional (too high) and the row stays out of the totals.
  costStatus: CostStatus;
  // Set when the quote isn't revenue (not approved, rejected, archived): the
  // row is shown, without a profit and outside the totals.
  quoteExcludedReason?: QuoteExclusion;
  // Whether the row is part of the totals.
  countedInTotals: boolean;
  invoices: VendorProfitabilityInvoice[];
}

export interface TransactionTotals {
  currency: string;
  quoteCount: number;
  customerQuoteAmount: number;
  vendorInvoiceAmount: number;
  profitAmount: number;
  profitMarginPct: number | null;
}

export interface VendorProfitabilityRow {
  dealId: string;
  dealName?: string;
  vendorNames: string[];
  // Expected/agreed vendor cost — every non-cancelled linked FinanceDocument
  // for this deal, regardless of paymentStatus. This is the cost basis
  // gross profit/margin/markup are computed from (see the module comment
  // below for why payment status must never gate profitability).
  vendorCost: number;
  // Actual cash paid so far — the subset of the above with paymentStatus
  // paid/partially_paid. This is what the OLD `vendorCost` used to mean;
  // kept as its own field so "how much have I actually paid" is never lost.
  actualVendorCostPaid: number;
  vendorCostCurrency: string;
  customerRevenue: number;
  customerRevenueCurrency: string;
  customerPaid: number;
  grossProfit: number | null;
  grossMarginPct: number | null;
  // Gross Profit / Vendor Cost x 100 — a distinct figure from margin
  // (Gross Profit / Customer Revenue x 100). Never confuse the two.
  markupPct: number | null;
  currencyMismatch: boolean;
  costStatus: CostStatus;
  countedInTotals: boolean;
  vendorQuoteCount: number;
  // Quotes whose amount is revenue: agreed ones, latest revision only.
  quoteCount: number;
  // Collapsed 3-way summary across every linked FinanceDocument for this
  // deal — 'paid' only if ALL are paid, 'pending' only if NONE have any
  // money against them yet, 'partially_paid' otherwise.
  vendorPaymentStatus: 'paid' | 'partially_paid' | 'pending';
  // Same 3-way vocabulary, derived from the customer side (customerPaid vs
  // customerRevenue) — a completely independent number from the vendor side
  // above; the two are never conflated.
  customerPaymentStatus: 'paid' | 'partially_paid' | 'pending';
  vendorQuoteNumbers: string[];
  customerQuoteNo?: string;
}

export interface DealTotals {
  currency: string;
  dealCount: number;
  customerRevenue: number;
  vendorCost: number;
  actualVendorCostPaid: number;
  grossProfit: number;
  grossMarginPct: number | null;
  markupPct: number | null;
}

// Section 5 — Accounts Receivable & Vendor Profitability Analysis. Per-
// transaction row keyed by dealId: Customer Quote (quoteAmount = revenue) on
// one side, every linked vendor-payment FinanceDocument on the other ->
// Gross Profit. No Net Profit field (no overhead/commission/royalty-fee
// deduction model exists anywhere in this app — shipping that would be
// fabricating a number, not reporting one).
//
// Profitability is deliberately independent of vendor payment status —
// vendorCost above is the AGREED/quoted amount (what you committed to pay
// the vendor), not what's actually left your bank account yet. A deal whose
// vendor invoice is still "pending" has a real, known cost the moment that
// invoice exists; waiting for it to be paid before recognizing it would make
// Gross Profit swing from a real number to a fabricated ₹0-cost number for
// no reason tied to the actual deal. Finance AI's own dashboard
// (finance-dashboard.service.ts) is the correct, unchanged place for
// cash-basis reporting (paid/pending/overdue/upcoming) — actualVendorCostPaid
// on each row exists so that view is never lost here either, just never
// used to gate whether a deal counts as profitable.
//
// Every FinanceDocument/Quote/VendorQuote is unset for dealId/vendorRef on
// every pre-existing record (no backfill path — see finance-document.schema.ts's
// own comment), so this will show a small/near-empty dataset until users
// link new records going forward. coveragePct is always surfaced, never
// silently implied as complete.
@Injectable()
export class VendorProfitabilityService {
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(FinanceDocument.name) private financeDocumentModel: Model<FinanceDocumentDocument>,
    @InjectModel(Quote.name) private quoteModel: Model<QuoteDocument>,
    @InjectModel(Deal.name) private dealModel: Model<DealDocument>,
    @InjectModel(Vendor.name) private vendorModel: Model<VendorDocument>,
    @InjectModel(VendorQuote.name) private vendorQuoteModel: Model<VendorQuoteDocument>,
    private quotePaymentsService: QuotePaymentsService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private reservations: ReservationService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  // Stateless, on-demand only — no cache (unlike AiFollowupSummaryService's
  // daily snapshot). Reads the same rows as the table (getTransactions), and only
  // the ones its totals count, so the commentary can never disagree with the
  // figures on screen. `dealId` is each row's transactionId: the python-agent
  // contract only ever echoes it back.
  async requestAiComparison(caller: JwtPayload, rows: VendorProfitabilityTransactionRow[]): Promise<Record<string, unknown>> {
    const transactions = rows
      .filter((r) => r.countedInTotals)
      .map((r) => ({
        dealId: r.transactionId,
        dealName: [r.customerName, r.customerQuoteNo && `quote ${r.customerQuoteNo}`].filter(Boolean).join(', ') || undefined,
        currency: r.quoteCurrency,
        vendorNames: r.vendorName,
        vendorCost: r.vendorInvoiceAmount,
        customerRevenue: r.customerQuoteAmount,
        grossProfit: r.profitAmount,
        grossMarginPct: r.profitMarginPct,
      }));
    if (transactions.length === 0) throw new BadRequestException('There is no approved quote with complete vendor costs in this period to compare.');

    const token = this.jwt.sign({ sub: caller.sub, organizationId: caller.organizationId }, { expiresIn: '5m' });
    return this.reservations.metered(caller.organizationId, caller.sub, 'vendor-profitability-compare', async (requestId) => {
      const { data } = await firstValueFrom(
        this.http.post<Record<string, unknown>>(
          `${this.pythonAgentUrl}/business-intelligence/vendor-profitability/compare`,
          { transactions, request_id: requestId },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      return data;
    });
  }

  private async coverage(organizationId: string, start: Date, end: Date, filters: VendorProfitabilityFilters): Promise<ProfitabilityCoverage> {
    const base: FilterQuery<FinanceDocument> = {
      organizationId,
      paymentStatus: { $ne: 'cancelled' },
      documentKind: { $ne: 'credit_note' },
      $and: [inPeriod(start, end)],
      ...(filters.vendorId?.length ? { vendorRef: { $in: filters.vendorId } } : {}),
    };
    const [invoices, linked, undated] = await Promise.all([
      this.financeDocumentModel.countDocuments(base).exec(),
      this.financeDocumentModel.countDocuments({ ...base, $or: [{ quoteId: LINKED }, { dealId: LINKED }] } as FilterQuery<FinanceDocument>).exec(),
      this.financeDocumentModel.countDocuments({ ...base, invoiceDate: { $in: [null, ''] } } as FilterQuery<FinanceDocument>).exec(),
    ]);
    return { invoices, linked, unlinked: invoices - linked, undated };
  }

  // Per deal. A deal is listed when any of its vendor documents belongs to the
  // period; its cost is then all of them, exactly as in getTransactions and
  // getDealDetail, because a profit worked out from part of the cost is wrong.
  async getOverview(
    organizationId: string,
    start: Date,
    end: Date,
    filters: VendorProfitabilityFilters,
  ): Promise<{
    rows: VendorProfitabilityRow[];
    // In one currency (see `currency`); totalsByCurrency has them all.
    totals: DealTotals;
    totalsByCurrency: DealTotals[];
    coverage: ProfitabilityCoverage;
    coveragePct: number | null;
    currencyMismatchCount: number;
    incompleteCount: number;
  }> {
    const match: FilterQuery<FinanceDocument> = { organizationId, dealId: LINKED, paymentStatus: { $ne: 'cancelled' }, ...inPeriod(start, end) };
    if (filters.vendorId?.length) match.vendorRef = { $in: filters.vendorId };

    const [dealIds, coverage, context] = await Promise.all([
      this.financeDocumentModel.distinct('dealId', match).exec() as Promise<string[]>,
      this.coverage(organizationId, start, end, filters),
      financeContext(this.quoteModel.db, organizationId),
    ]);
    const [financeDocs, quotes, vendorQuotes, vendors, deals] = dealIds.length
      ? await Promise.all([
          this.financeDocumentModel.find({ organizationId, dealId: { $in: dealIds }, paymentStatus: { $ne: 'cancelled' } }).sort({ createdAt: 1, _id: 1 }).exec(),
          this.quoteModel.find({ organizationId, dealId: { $in: dealIds } }).exec(),
          this.vendorQuoteModel.find({ organizationId, dealId: { $in: dealIds } }).exec(),
          this.vendorModel.find({ organizationId }).exec(),
          this.dealModel.find({ organizationId, _id: { $in: dealIds } }).select({ name: 1 }).exec(),
        ])
      : [[], [], [], [], []];

    const vendorNameById = new Map(vendors.map((v) => [v._id.toString(), v.name]));
    const dealNameById = new Map(deals.map((d) => [d._id.toString(), d.name]));
    const paymentsByQuote = await this.quotePaymentsService.listPaymentsForQuotes(
      organizationId,
      quotes.map((q) => q._id.toString()),
    );
    const financeByDeal = this.groupBy(financeDocs, (f) => f.dealId!);
    const quotesByDeal = this.groupBy(quotes, (q) => q.dealId!);
    const vendorQuotesByDeal = this.groupBy(vendorQuotes, (vq) => vq.dealId!);

    const rows: VendorProfitabilityRow[] = dealIds.map((dealId) => ({
      dealId,
      dealName: dealNameById.get(dealId),
      ...this.computeDealProfitability(financeByDeal.get(dealId) ?? [], quotesByDeal.get(dealId) ?? [], vendorQuotesByDeal.get(dealId) ?? [], vendorNameById, paymentsByQuote, context.today),
    }));

    const counted = rows.filter((r) => r.countedInTotals);
    const primary = primaryCurrency(counted.map((r) => r.customerRevenueCurrency), context.reportingCurrency);
    const byCurrency = [...this.groupBy(counted, (r) => currencyOf(r.customerRevenueCurrency)).entries()].map(([currency, list]): DealTotals => {
      const customerRevenue = round2(list.reduce((sum, r) => sum + r.customerRevenue, 0));
      const vendorCost = round2(list.reduce((sum, r) => sum + r.vendorCost, 0));
      const grossProfit = round2(customerRevenue - vendorCost);
      return {
        currency,
        dealCount: list.length,
        customerRevenue,
        vendorCost,
        actualVendorCostPaid: round2(list.reduce((sum, r) => sum + r.actualVendorCostPaid, 0)),
        grossProfit,
        grossMarginPct: pct(grossProfit, customerRevenue),
        markupPct: pct(grossProfit, vendorCost),
      };
    });

    return {
      rows: rows.sort((a, b) => (b.grossProfit ?? 0) - (a.grossProfit ?? 0)),
      totals: byCurrency.find((t) => t.currency === primary) ?? {
        currency: primary,
        dealCount: 0,
        customerRevenue: 0,
        vendorCost: 0,
        actualVendorCostPaid: 0,
        grossProfit: 0,
        grossMarginPct: null,
        markupPct: null,
      },
      totalsByCurrency: byCurrency.sort((a, b) => Number(b.currency === primary) - Number(a.currency === primary) || a.currency.localeCompare(b.currency)),
      coverage,
      coveragePct: pct(coverage.linked, coverage.invoices),
      currencyMismatchCount: rows.filter((r) => r.currencyMismatch).length,
      incompleteCount: rows.filter((r) => r.costStatus !== 'complete' && !r.currencyMismatch).length,
    };
  }

  // "How much we quoted the customer, how much we paid the vendors, and the
  // resulting profit — for each customer quote." A quote is listed when any
  // of its linked vendor documents belongs to the period (by invoice date) (or, with a
  // vendor filter, is from one of those vendors); its cost is then ALL of its
  // linked documents, because a profit worked out from part of a quote's cost
  // would be wrong. quoteId is the only precondition — see
  // VendorProfitabilityTransactionRow above for why that, not dealId, is the key.
  async getTransactions(
    organizationId: string,
    start: Date,
    end: Date,
    filters: VendorProfitabilityFilters,
  ): Promise<{
    rows: VendorProfitabilityTransactionRow[];
    // In one currency (see `currency`); totalsByCurrency has them all.
    totals: TransactionTotals;
    totalsByCurrency: TransactionTotals[];
    coverage: ProfitabilityCoverage;
    currencyMismatchCount: number;
    // Rows left out of the totals because some vendor cost isn't known yet, or
    // because the customer hasn't agreed to the quote.
    incompleteCount: number;
    notApprovedCount: number;
  }> {
    const match: FilterQuery<FinanceDocument> = { organizationId, quoteId: LINKED, paymentStatus: { $ne: 'cancelled' }, ...inPeriod(start, end) };
    if (filters.vendorId?.length) match.vendorRef = { $in: filters.vendorId };

    const [linkedIds, coverage, context] = await Promise.all([
      this.financeDocumentModel.distinct('quoteId', match).exec() as Promise<string[]>,
      this.coverage(organizationId, start, end, filters),
      financeContext(this.quoteModel.db, organizationId),
    ]);
    const linked = linkedIds.length ? await this.quoteModel.find({ organizationId, _id: { $in: linkedIds } }).exec() : [];
    // The other quotes of the same deals say which revision is the one that counts.
    const dealIds = [...new Set(linked.map((q) => q.dealId).filter((d): d is string => !!d))];
    const siblings = dealIds.length ? await this.quoteModel.find({ organizationId, dealId: { $in: dealIds } }).exec() : [];
    const quoteById = new Map([...linked, ...siblings].map((q) => [q._id.toString(), q]));

    const exclusionById = new Map<string, QuoteExclusion>();
    // An invoice linked to revision 1 is a cost of revision 2, once that is the agreed one.
    const currentIdOf = new Map<string, string>();
    for (const group of this.groupBy([...quoteById.values()], (q) => q.dealId || q._id.toString()).values()) {
      for (const { quote, reason, supersededBy } of selectCountedQuotes(group).excluded) {
        if (supersededBy) currentIdOf.set(quote._id.toString(), supersededBy._id.toString());
        else exclusionById.set(quote._id.toString(), reason);
      }
    }
    const currentId = (id: string) => currentIdOf.get(id) ?? id;
    const shownIds = new Set(linked.map((q) => currentId(q._id.toString())));
    const quotes = [...shownIds].map((id) => quoteById.get(id)!);
    const financeDocs = quotes.length
      ? await this.financeDocumentModel
          // Oldest upload first: the first copy of a bill counts and a re-upload is the duplicate. _id breaks a tie in
          // createdAt (two bills in one millisecond), so which copy counts never changes between loads.
          .find({ organizationId, quoteId: { $in: [...quoteById.keys()].filter((id) => shownIds.has(currentId(id))) }, paymentStatus: { $ne: 'cancelled' } })
          .sort({ createdAt: 1, _id: 1 })
          .exec()
      : [];
    const vendorRefs = [...new Set(financeDocs.map((d) => d.vendorRef).filter((v): v is string => !!v))];
    const vendors = vendorRefs.length ? await this.vendorModel.find({ organizationId, _id: { $in: vendorRefs } }).exec() : [];
    const vendorNameById = new Map(vendors.map((v) => [v._id.toString(), v.name]));
    const docsByQuote = this.groupBy(financeDocs, (d) => currentId(d.quoteId!));

    let currencyMismatchCount = 0;
    const rows: { row: VendorProfitabilityTransactionRow; lastUpload: number }[] = [];
    // A link that points at a quote which no longer exists has no quote to
    // compare with: it is left out (quotes holds only the ones that exist).
    for (const quote of quotes) {
      const docs = docsByQuote.get(quote._id.toString()) ?? [];
      if (docs.length === 0) continue;

      const { lines, totals } = computeQuoteCosting({ quoteAmount: quote.quoteAmount, currency: quote.currency }, docs.map(costingInputFrom));
      const invoices: VendorProfitabilityInvoice[] = docs.map((doc, i) => ({
        documentId: doc._id.toString(),
        vendorName: (doc.vendorRef && vendorNameById.get(doc.vendorRef)) ?? doc.vendorName,
        vendorInvoiceNumber: doc.invoiceNumber,
        vendorInvoiceAmount: doc.paymentAmount,
        vendorCurrency: doc.currency,
        invoiceDate: doc.invoiceDate,
        status: effectiveStatus(doc, context.today),
        included: lines[i].included,
        ...(lines[i].excludedReason ? { excludedReason: lines[i].excludedReason } : {}),
      }));
      const mismatched = invoices.filter((inv) => inv.excludedReason === 'currency_mismatch').length;
      currencyMismatchCount += mismatched;
      const currencyMismatch = totals.includedCount === 0 && mismatched > 0;
      const quoteExcludedReason = exclusionById.get(quote._id.toString());
      const noProfit = currencyMismatch || !!quoteExcludedReason;
      const statuses = [...new Set(invoices.map((inv) => inv.status))];
      const invoiceDates = invoices.map((inv) => inv.invoiceDate).filter((d): d is string => !!d).sort();
      const lastDoc = docs[docs.length - 1] as unknown as { createdAt?: Date };

      rows.push({
        lastUpload: lastDoc.createdAt?.getTime() ?? 0,
        row: {
          transactionId: quote._id.toString(),
          dealId: quote.dealId,
          customerName: quote.clientDetails?.companyName ?? quote.quoteName,
          customerQuoteNo: quote.quoteNumber,
          customerQuoteAmount: quote.quoteAmount,
          quoteCurrency: quote.currency,
          quoteDate: quote.createdAt,
          quoteStatus: quote.clientApprovalStatus,
          vendorName: joinDistinct(invoices.map((inv) => inv.vendorName)),
          vendorInvoiceNumber: joinDistinct(invoices.map((inv) => inv.vendorInvoiceNumber)),
          vendorInvoiceAmount: totals.vendorCost,
          vendorCurrency: quote.currency,
          invoiceDate: invoiceDates[invoiceDates.length - 1],
          status: statuses.length === 1 ? statuses[0] : 'mixed',
          currencyMismatch,
          profitAmount: noProfit ? null : totals.profit,
          profitMarginPct: noProfit ? null : totals.marginPct,
          costStatus: totals.costStatus,
          ...(quoteExcludedReason ? { quoteExcludedReason } : {}),
          countedInTotals: !noProfit && totals.costStatus === 'complete',
          invoices,
        },
      });
    }
    rows.sort((a, b) => b.lastUpload - a.lastUpload);

    const all = rows.map((r) => r.row);
    const counted = all.filter((r) => r.countedInTotals);
    const primary = primaryCurrency(counted.map((r) => r.quoteCurrency), context.reportingCurrency);
    const byCurrency = [...this.groupBy(counted, (r) => currencyOf(r.quoteCurrency)).entries()].map(([currency, list]): TransactionTotals => {
      const customerQuoteAmount = round2(list.reduce((sum, r) => sum + r.customerQuoteAmount, 0));
      const vendorInvoiceAmount = round2(list.reduce((sum, r) => sum + r.vendorInvoiceAmount, 0));
      const profitAmount = round2(customerQuoteAmount - vendorInvoiceAmount);
      return { currency, quoteCount: list.length, customerQuoteAmount, vendorInvoiceAmount, profitAmount, profitMarginPct: pct(profitAmount, customerQuoteAmount) };
    });

    return {
      rows: all,
      totals: byCurrency.find((t) => t.currency === primary) ?? { currency: primary, quoteCount: 0, customerQuoteAmount: 0, vendorInvoiceAmount: 0, profitAmount: 0, profitMarginPct: null },
      totalsByCurrency: byCurrency.sort((a, b) => Number(b.currency === primary) - Number(a.currency === primary) || a.currency.localeCompare(b.currency)),
      coverage,
      currencyMismatchCount,
      incompleteCount: all.filter((r) => r.costStatus !== 'complete' && !r.currencyMismatch && !r.quoteExcludedReason).length,
      notApprovedCount: all.filter((r) => !!r.quoteExcludedReason).length,
    };
  }

  // Section 10 — "click a vendor quote to see the complete deal": every
  // linked FinanceDocument and Quote for one specific deal, with no date
  // window (a detail view shows everything about the thing already
  // selected, not a further-filtered slice of it) plus the raw
  // document/quote fields the frontend needs for a PDF link, AI summary, and
  // line items — reusing the exact same computation getOverview() uses, so
  // the two views can never disagree on a shared deal's numbers.
  async getDealDetail(organizationId: string, dealId: string) {
    const deal = isValidObjectId(dealId) ? await this.dealModel.findOne({ _id: dealId, organizationId }).select({ name: 1 }).exec() : null;
    if (!deal) throw new NotFoundException('Deal not found');

    const [financeDocs, quotes, vendorQuotes, vendors] = await Promise.all([
      this.financeDocumentModel.find({ organizationId, dealId, paymentStatus: { $ne: 'cancelled' } }).sort({ createdAt: -1, _id: -1 }).exec(),
      this.quoteModel.find({ organizationId, dealId }).sort({ createdAt: -1, _id: -1 }).exec(),
      this.vendorQuoteModel.find({ organizationId, dealId }).exec(),
      this.vendorModel.find({ organizationId }).exec(),
    ]);

    const vendorNameById = new Map(vendors.map((v) => [v._id.toString(), v.name]));
    const paymentsByQuote = await this.quotePaymentsService.listPaymentsForQuotes(organizationId, quotes.map((q) => q._id.toString()));
    const { today } = await financeContext(this.quoteModel.db, organizationId);
    const computed = this.computeDealProfitability(financeDocs, quotes, vendorQuotes, vendorNameById, paymentsByQuote, today);
    const excludedQuotes = new Map(selectCountedQuotes(quotes).excluded.map((e) => [e.quote._id.toString(), e.reason]));

    return {
      dealId,
      dealName: deal.name,
      ...computed,
      financeDocuments: financeDocs.map((f) => ({
        id: f._id.toString(),
        originalFilename: f.originalFilename,
        invoiceNumber: f.invoiceNumber,
        vendorName: f.vendorName,
        paymentAmount: f.paymentAmount,
        currency: f.currency,
        paymentStatus: effectiveStatus(f, today),
        outstandingAmount: balanceOf(f).outstanding,
        dueDate: f.dueDate,
        paymentDate: f.paymentDate,
        aiSummary: f.aiSummary,
        gridFsFileId: f.gridFsFileId,
      })),
      quotes: quotes.map((q) => ({
        id: q._id.toString(),
        quoteNumber: q.quoteNumber,
        customerName: q.clientDetails?.companyName ?? q.quoteName,
        quoteAmount: q.quoteAmount,
        currency: q.currency,
        clientApprovalStatus: q.clientApprovalStatus,
        paidAmount: q.paidAmount,
        // Why its amount isn't part of the revenue above, when it isn't.
        excludedReason: excludedQuotes.get(q._id.toString()),
        items: q.items,
      })),
    };
  }

  // Shared by getOverview() and getDealDetail(), and built on the same two
  // functions as getTransactions() and Finance AI's quote costing: which quotes
  // are revenue (selectCountedQuotes) and which documents are cost
  // (computeQuoteCosting). No view has a formula of its own.
  private computeDealProfitability(
    financeForDeal: FinanceDocumentDocument[],
    quotesForDeal: QuoteDocument[],
    vendorQuotesForDeal: VendorQuoteDocument[],
    vendorNameById: Map<string, string>,
    paymentsByQuote: Map<string, QuotePaymentDocument[]>,
    today: string,
  ): Omit<VendorProfitabilityRow, 'dealId' | 'dealName'> {
    const { counted } = selectCountedQuotes(quotesForDeal);
    const currency = counted[0]?.currency ?? financeForDeal[0]?.currency ?? 'INR';
    const quotesShareCurrency = counted.every((q) => currencyOf(q.currency) === currencyOf(currency));
    const customerRevenue = quotesShareCurrency ? round2(counted.reduce((sum, q) => sum + (q.quoteAmount ?? 0), 0)) : 0;

    const { lines, totals } = computeQuoteCosting({ quoteAmount: customerRevenue, currency }, financeForDeal.map(costingInputFrom));
    const included = financeForDeal.filter((_, i) => lines[i].included);
    const currencyMismatch = !quotesShareCurrency || (totals.includedCount === 0 && lines.some((l) => l.excludedReason === 'currency_mismatch'));

    const actualVendorCostPaid = round2(included.reduce((sum, f) => sum + balanceOf(f).paid, 0));
    const vendorPaymentStatus: 'paid' | 'partially_paid' | 'pending' =
      included.length > 0 && included.every((f) => effectiveStatus(f, today) === 'paid') ? 'paid' : actualVendorCostPaid > 0 ? 'partially_paid' : 'pending';

    const customerPaid = round2(
      counted.reduce((sum, q) => {
        const payments = paymentsByQuote.get(q._id.toString()) ?? [];
        return sum + payments.filter((p) => !p.voided).reduce((paid, p) => paid + p.amount, 0);
      }, 0),
    );
    const customerPaymentStatus: 'paid' | 'partially_paid' | 'pending' =
      customerRevenue > 0 && customerPaid >= customerRevenue ? 'paid' : customerPaid > 0 ? 'partially_paid' : 'pending';

    // No agreed quote, no revenue, so no profit to state (not a loss of the whole cost).
    const known = !currencyMismatch && counted.length > 0;
    const grossProfit = known ? totals.profit : null;
    const grossMarginPct = known ? totals.marginPct : null;
    const markupPct = known ? totals.markupPct : null;

    const vendorNames = [...new Set(vendorQuotesForDeal.map((vq) => vendorNameById.get(vq.vendorId) ?? 'Unknown vendor'))];
    if (vendorNames.length === 0 && financeForDeal.some((f) => f.vendorRef)) {
      for (const f of financeForDeal) {
        if (f.vendorRef && vendorNameById.has(f.vendorRef)) vendorNames.push(vendorNameById.get(f.vendorRef)!);
      }
    }

    const vendorQuoteNumbers = [...new Set(financeForDeal.map((f) => f.invoiceNumber).filter((v): v is string => !!v))];

    return {
      vendorNames: [...new Set(vendorNames)],
      vendorCost: totals.vendorCost,
      actualVendorCostPaid,
      vendorCostCurrency: currency,
      customerRevenue,
      customerRevenueCurrency: currency,
      customerPaid,
      grossProfit,
      grossMarginPct,
      markupPct,
      currencyMismatch,
      costStatus: totals.costStatus,
      countedInTotals: known && totals.costStatus === 'complete',
      vendorQuoteCount: vendorQuotesForDeal.length,
      quoteCount: counted.length,
      customerQuoteNo: (counted[0] ?? quotesForDeal[0])?.quoteNumber,
      vendorPaymentStatus,
      customerPaymentStatus,
      vendorQuoteNumbers,
    };
  }

  private groupBy<T>(items: T[], keyFn: (item: T) => string): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const item of items) {
      const key = keyFn(item);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    return map;
  }
}
