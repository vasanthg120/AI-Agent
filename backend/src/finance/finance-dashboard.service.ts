import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model } from 'mongoose';
import { FinanceDocument, FinanceDocumentDocument } from './schemas/finance-document.schema';
import { FinanceOverviewQueryDto } from './dto/finance-overview-query.dto';
import { buildFinanceMatchStage } from './finance-filter.util';
import {
  addDays,
  Balance,
  balanceOf,
  CurrencyAmount,
  currencyOf,
  CurrencyTotals,
  effectiveStatus,
  isCreditNote,
  PaymentState,
  primaryCurrency,
  round2,
} from './finance-calculations';
import { financeContext, FinanceContext } from './finance-context';
import { financeDuplicates } from './finance-duplicates';
import { FinanceExchangeRatesService, UsedRate } from './finance-exchange-rates.service';

const VENDOR_BREAKDOWN_CAP = 8;
const RECENT_DOCUMENTS_LIMIT = 10;

// Only what the figures need, never whole documents.
const FIGURE_FIELDS = [
  'vendorName',
  'invoiceNumber',
  'originalFilename',
  'invoiceDate',
  'dueDate',
  'paymentAmount',
  'amountPaid',
  'amountCredited',
  'documentKind',
  'currency',
  'paymentStatus',
  'extractionStatus',
  'reviewStatus',
  'duplicateDismissed',
  'taxAmount',
  'taxDetails',
  'deliveryCharges',
  'isSubscriptionPayment',
  'subscriptionProvider',
  'subscriptionCharges',
  'paymentMethod',
  'expenseCategory',
] as const;

type Row = Pick<FinanceDocument, (typeof FIGURE_FIELDS)[number]> & { _id: { toString(): string }; createdAt?: Date };

/** A document that counts, with everything the figures need already worked out. */
interface Counted {
  row: Row;
  currency: string;
  status: PaymentState;
  balance: Balance;
  credit: boolean;
  // The document's amount as it counts towards spending: a credit note takes away.
  net: number;
}

function lastNPeriods(today: string, n: number): string[] {
  const [year, month] = today.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(year, month - 1 - (n - 1 - i), 1)).toISOString().slice(0, 7));
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/**
 * `value` is the amount in `currency` alone, never a sum of several currencies;
 * byCurrency has every currency. `count` is of all the documents.
 */
export interface FinanceAmount {
  count: number;
  value: number;
  currency: string;
  byCurrency: CurrencyAmount[];
}

export interface Breakdown {
  totalCount: number;
  taggedCount: number;
  coveragePct: number;
  // One entry per name and currency.
  breakdown: { key: string; currency: string; count: number; value: number }[];
}

/** Documents in view that no total includes, and why. */
export interface ExcludedCounts {
  cancelled: number;
  duplicate: number;
  processing: number;
  extractionFailed: number;
}

/** Everything in one currency at the organization's own rates. Always labelled as converted, beside the originals. */
export interface ConvertedSummary {
  currency: string;
  totalVendorPayments: number;
  totalExpenses: number;
  pendingPayments: number;
  overduePayments: number;
  rates: UsedRate[];
  // Currencies with no rate for the day of some document: those documents are NOT in the figures above.
  missingRates: string[];
}

@Injectable()
export class FinanceDashboardService {
  constructor(
    @InjectModel(FinanceDocument.name) private documentModel: Model<FinanceDocumentDocument>,
    @Optional() private rates?: FinanceExchangeRatesService,
  ) {}

  async getOverview(organizationId: string, filters: FinanceOverviewQueryDto) {
    const context = await financeContext(this.documentModel.db, organizationId);
    const { today } = context;
    const upcomingDueDays = filters.upcomingDueDays ?? 30;
    const periods = lastNPeriods(today, filters.months ?? 6);
    const match = buildFinanceMatchStage(organizationId, filters, { today });
    const dated = !!(filters.dateFrom || filters.dateTo);

    const [duplicates, rows, rowsAnyDate, recentDocuments, reviewQueueCount] = await Promise.all([
      financeDuplicates(this.documentModel, organizationId),
      this.figures(match),
      dated ? this.figures(buildFinanceMatchStage(organizationId, filters, { today, includeDateRange: false })) : undefined,
      this.documentModel.find(match).sort({ createdAt: -1, _id: -1 }).limit(RECENT_DOCUMENTS_LIMIT).exec(),
      this.documentModel.countDocuments({ ...match, reviewStatus: 'needs_review' }).exec(),
    ]);

    const { counted, excluded } = this.count(rows, duplicates, today);
    const anyDate = rowsAnyDate ? this.count(rowsAnyDate, duplicates, today).counted : counted;
    const primary = primaryCurrency(
      (counted.length ? counted : anyDate).map((d) => d.currency),
      context.reportingCurrency,
    );

    const amount = (docs: Counted[], value: (d: Counted) => number): FinanceAmount => {
      const totals = new CurrencyTotals();
      for (const d of docs) totals.add(d.currency, value(d));
      const byCurrency = totals.list(primary);
      return { count: docs.length, value: byCurrency.find((c) => c.currency === primary)?.value ?? 0, currency: primary, byCurrency };
    };

    const payable = counted.filter((d) => !d.credit);
    const owed = payable.filter((d) => d.balance.outstanding > 0);
    const overduePayments = amount(
      owed.filter((d) => d.status === 'overdue'),
      (d) => d.balance.outstanding,
    );
    const lastDay = addDays(today, upcomingDueDays);
    // Its own window (upcomingDueDays), so the date filter doesn't narrow it.
    const upcomingDuePayments = amount(
      anyDate.filter((d) => d.balance.outstanding > 0 && d.status !== 'overdue' && !!d.row.dueDate && d.row.dueDate >= today && d.row.dueDate <= lastDay),
      (d) => d.balance.outstanding,
    );

    return {
      period: today.slice(0, 7),
      asOf: today,
      timeZone: context.timeZone,
      filtersApplied: filters,
      currency: primary,
      reportingCurrency: context.reportingCurrency,
      // Every currency in view, the one single figures are given in first.
      currencies: [...new Set([primary, ...counted.map((d) => d.currency)])],
      excluded,
      // "Partially paid" with no amount recorded: what is owed on them is at most their full amount.
      partPaymentsWithoutAmount: payable.filter((d) => d.balance.paidAmountUnknown).length,
      summary: {
        // Everything billed to us, whatever its payment status, less credit notes.
        totalVendorPayments: amount(counted, (d) => d.net),
        // Money that has actually left the business: what was paid, on paid and part-paid documents.
        totalExpenses: amount(
          payable.filter((d) => d.balance.paid > 0),
          (d) => d.balance.paid,
        ),
        paymentsMade: amount(
          payable.filter((d) => d.status === 'paid'),
          (d) => d.balance.paid,
        ),
        // Still owed on anything not fully paid, overdue included.
        pendingPayments: amount(owed, (d) => d.balance.outstanding),
        overduePayments,
        upcomingDuePayments,
      },
      converted: await this.convert(organizationId, counted, context),
      monthlyExpenseTrend: this.monthlyTrend(anyDate, periods, primary),
      vendorSpending: this.breakdown(counted, (d) => d.row.vendorName, primary, VENDOR_BREAKDOWN_CAP),
      categorySpending: this.breakdown(counted, (d) => d.row.expenseCategory, primary),
      microsoftSubscriptionCosts: this.subscriptions(counted, primary),
      deliveryShippingCosts: amount(
        counted.filter((d) => (d.row.deliveryCharges ?? 0) > 0),
        (d) => this.signed(d, d.row.deliveryCharges),
      ),
      taxBreakdown: this.taxes(counted, primary),
      paymentMethodBreakdown: this.breakdown(counted, (d) => d.row.paymentMethod, primary),
      recentDocuments: recentDocuments.map((d) => withBalance(d, today, duplicates)),
      reviewQueueCount,
      aiInsight: this.buildFinanceInsight(overduePayments.count, upcomingDuePayments.count, reviewQueueCount),
    };
  }

  private figures(match: FilterQuery<FinanceDocument>): Promise<Row[]> {
    return this.documentModel
      .find(match)
      .select([...FIGURE_FIELDS])
      .lean<Row[]>()
      .exec();
  }

  private count(rows: Row[], duplicates: Map<string, string>, today: string): { counted: Counted[]; excluded: ExcludedCounts } {
    const excluded: ExcludedCounts = { cancelled: 0, duplicate: 0, processing: 0, extractionFailed: 0 };
    const counted: Counted[] = [];
    for (const row of rows) {
      // Not read, and nobody typed the figures in: there is no amount to count.
      const unread = row.extractionStatus !== 'completed' && row.reviewStatus !== 'reviewed';
      if (row.paymentStatus === 'cancelled') excluded.cancelled += 1;
      else if (unread && row.extractionStatus === 'failed') excluded.extractionFailed += 1;
      else if (unread) excluded.processing += 1;
      else if (duplicates.has(row._id.toString())) excluded.duplicate += 1;
      else {
        const balance = balanceOf(row);
        const credit = isCreditNote(row);
        counted.push({ row, currency: currencyOf(row.currency), status: effectiveStatus(row, today), balance, credit, net: credit ? -balance.total : balance.total });
      }
    }
    return { counted, excluded };
  }

  private signed(d: Counted, value?: number | null): number {
    return (d.credit ? -1 : 1) * (value ?? 0);
  }

  private async convert(organizationId: string, docs: Counted[], context: FinanceContext): Promise<ConvertedSummary | null> {
    const to = context.reportingCurrency;
    if (!this.rates || docs.every((d) => d.currency === to)) return null;
    const book = await this.rates.bookFor(organizationId, to);
    if (book.empty) return null;
    const sums = { totalVendorPayments: 0, totalExpenses: 0, pendingPayments: 0, overduePayments: 0 };
    for (const d of docs) {
      const rate = book.multiplier(d.currency, d.row.invoiceDate || context.today);
      if (rate === null) continue;
      sums.totalVendorPayments += d.net * rate;
      if (d.credit) continue;
      sums.totalExpenses += d.balance.paid * rate;
      sums.pendingPayments += d.balance.outstanding * rate;
      if (d.status === 'overdue') sums.overduePayments += d.balance.outstanding * rate;
    }
    return {
      currency: to,
      totalVendorPayments: round2(sums.totalVendorPayments),
      totalExpenses: round2(sums.totalExpenses),
      pendingPayments: round2(sums.pendingPayments),
      overduePayments: round2(sums.overduePayments),
      rates: [...book.used.values()].map(({ fromCurrency, toCurrency, rate, asOf, source }) => ({ fromCurrency, toCurrency, rate, asOf, source })),
      missingRates: [...book.missing].sort(),
    };
  }

  private monthlyTrend(docs: Counted[], periods: string[], primary: string) {
    const byPeriod = new Map(periods.map((p) => [p, new CurrencyTotals()]));
    for (const d of docs) byPeriod.get((d.row.invoiceDate ?? '').slice(0, 7))?.add(d.currency, d.net);
    return periods.map((period) => {
      const byCurrency = byPeriod.get(period)!.list(primary);
      return { period, currency: primary, amount: byCurrency.find((c) => c.currency === primary)?.value ?? 0, byCurrency };
    });
  }

  // Coverage (taggedCount of totalCount) always goes with it: these names are
  // filled in by the AI or by hand, never for every document.
  private breakdown(docs: Counted[], keyOf: (d: Counted) => string | undefined | null, primary: string, cap?: number): Breakdown {
    const byKey = new Map<string, CurrencyTotals>();
    let taggedCount = 0;
    for (const d of docs) {
      const key = keyOf(d)?.trim();
      if (!key) continue;
      taggedCount += 1;
      if (!byKey.has(key)) byKey.set(key, new CurrencyTotals());
      byKey.get(key)!.add(d.currency, d.net);
    }
    return { totalCount: docs.length, taggedCount, coveragePct: pct(taggedCount, docs.length), breakdown: this.ranked(byKey, primary, cap) };
  }

  /** Largest first within each currency, the primary currency's first; beyond the cap, one "Other" per currency. */
  private ranked(byKey: Map<string, CurrencyTotals>, primary: string, cap?: number): Breakdown['breakdown'] {
    const byCurrency = new Map<string, Breakdown['breakdown']>();
    for (const [key, totals] of byKey) {
      for (const c of totals.list(primary)) byCurrency.set(c.currency, [...(byCurrency.get(c.currency) ?? []), { key, ...c }]);
    }
    return [...byCurrency.entries()]
      .sort(([a], [b]) => Number(b === primary) - Number(a === primary) || a.localeCompare(b))
      .flatMap(([currency, list]) => {
        const sorted = list.sort((a, b) => b.value - a.value);
        if (!cap || sorted.length <= cap) return sorted;
        const rest = sorted.slice(cap);
        const other = { key: 'Other', currency, count: rest.reduce((n, r) => n + r.count, 0), value: round2(rest.reduce((n, r) => n + r.value, 0)) };
        return [...sorted.slice(0, cap), other];
      });
  }

  private subscriptions(docs: Counted[], primary: string) {
    const subscriptions = docs.filter((d) => d.row.isSubscriptionPayment);
    const totals = new CurrencyTotals();
    const microsoft = new CurrencyTotals();
    const byProvider = new Map<string, CurrencyTotals>();
    let microsoftCount = 0;
    for (const d of subscriptions) {
      const charge = this.signed(d, d.row.subscriptionCharges);
      totals.add(d.currency, charge);
      const provider = d.row.subscriptionProvider?.trim();
      if (!provider) continue;
      if (!byProvider.has(provider)) byProvider.set(provider, new CurrencyTotals());
      byProvider.get(provider)!.add(d.currency, charge);
      // Free text: azure, 365 and m365 are all Microsoft.
      if (/microsoft|azure|365/i.test(provider)) {
        microsoft.add(d.currency, charge);
        microsoftCount += 1;
      }
    }
    const totalByCurrency = totals.list(primary);
    const microsoftByCurrency = microsoft.list(primary);
    const inPrimary = (list: CurrencyAmount[]) => list.find((c) => c.currency === primary)?.value ?? 0;
    return {
      currency: primary,
      totalCount: subscriptions.length,
      totalAmount: inPrimary(totalByCurrency),
      totalByCurrency,
      microsoftCount,
      microsoftAmount: inPrimary(microsoftByCurrency),
      microsoftByCurrency,
      breakdown: this.ranked(byProvider, primary),
    };
  }

  private taxes(docs: Counted[], primary: string): Breakdown {
    const byKind = new Map([
      ['GST', new CurrencyTotals()],
      ['VAT', new CurrencyTotals()],
      ['Other', new CurrencyTotals()],
    ]);
    let taggedCount = 0;
    for (const d of docs) {
      const gst = d.row.taxDetails?.gstAmount ?? 0;
      const vat = d.row.taxDetails?.vatAmount ?? 0;
      const tax = d.row.taxAmount ?? 0;
      if (gst || vat || tax) taggedCount += 1;
      if (gst) byKind.get('GST')!.add(d.currency, this.signed(d, gst));
      if (vat) byKind.get('VAT')!.add(d.currency, this.signed(d, vat));
      if (!gst && !vat && tax) byKind.get('Other')!.add(d.currency, this.signed(d, tax));
    }
    return { totalCount: docs.length, taggedCount, coveragePct: pct(taggedCount, docs.length), breakdown: this.ranked(byKind, primary) };
  }

  // Deterministic text from the figures above: this endpoint is polled, so no
  // model call belongs here (finance-summary.service.ts has the AI one).
  private buildFinanceInsight(overdueCount: number, upcomingDueCount: number, reviewQueueCount: number): string {
    if (overdueCount > 0) return `${overdueCount} payment(s) are overdue and need attention.`;
    if (upcomingDueCount > 0) return `${upcomingDueCount} payment(s) are due in the coming period.`;
    if (reviewQueueCount > 0) return `${reviewQueueCount} document(s) are awaiting review.`;
    return 'No overdue or upcoming payments — finances are on track.';
  }
}

/** A document as the API sends it: what was stored, plus its status today, what is still owed and what it repeats. */
export function withBalance(doc: FinanceDocumentDocument, today: string, duplicates?: ReadonlyMap<string, string>) {
  const { paid, outstanding, paidAmountUnknown } = balanceOf(doc);
  const duplicateOf = duplicates?.get(doc._id.toString());
  return {
    ...(doc.toObject() as FinanceDocument & { _id: FinanceDocumentDocument['_id'] }),
    effectiveStatus: effectiveStatus(doc, today),
    paidAmount: paid,
    outstandingAmount: outstanding,
    paidAmountUnknown,
    ...(duplicates ? { possibleDuplicate: !!duplicateOf, duplicateOfDocumentId: duplicateOf } : {}),
  };
}
