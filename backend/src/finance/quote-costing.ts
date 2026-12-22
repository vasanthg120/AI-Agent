// Quote costing: what one customer quote earns once every vendor document
// linked to it (invoices, receipts, shipping bills…) is paid for.
//
//   profit  = quote amount − vendor cost
//   margin  = profit ÷ quote amount × 100
//   markup  = profit ÷ vendor cost × 100
//
// Amounts are compared as written on both documents, GST included: quotes in
// HaiVE store only a total (no tax split), so that is the only like-for-like
// basis. The vendor documents' own GST is summed separately, for reference.
//
// One source of truth for Finance AI's quote costing and Vendor
// Profitability's per-quote rows, so the two can never disagree.

import type { FinanceDocumentDocument } from './schemas/finance-document.schema';
import { currencyOf, findDuplicates, isCreditNote, round2 } from './finance-calculations';

export type CostingExclusion = 'processing' | 'extraction_failed' | 'amount_missing' | 'cancelled' | 'currency_mismatch' | 'duplicate';

// These leave a real cost out of the sum (the bill exists, its amount isn't in
// it), so the profit they leave behind is too high. A cancelled bill or a second
// copy costs nothing.
const LEAVES_COST_OUT: CostingExclusion[] = ['processing', 'extraction_failed', 'amount_missing', 'currency_mismatch'];

// 'none': no vendor document has a usable cost yet, so there is no profit to
// state. 'incomplete': some have, some are still missing.
export type CostStatus = 'complete' | 'incomplete' | 'none';

export interface CostingQuoteInput {
  quoteAmount: number;
  currency: string;
}

export interface CostingDocumentInput {
  id: string;
  vendorName?: string;
  invoiceNumber?: string;
  originalFilename: string;
  paymentAmount: number;
  taxAmount?: number;
  currency: string;
  extractionStatus: 'processing' | 'completed' | 'failed';
  // A person checked or typed in the figures: they count even if the AI couldn't read the file.
  reviewed?: boolean;
  paymentStatus: string;
  documentKind?: string;
  duplicateDismissed?: boolean;
  createdAt?: Date;
}

export interface CostingLine {
  documentId: string;
  included: boolean;
  excludedReason?: CostingExclusion;
  // Set with excludedReason 'duplicate': the earlier upload that is counted instead.
  duplicateOfDocumentId?: string;
}

export interface QuoteCostingTotals {
  quoteAmount: number;
  currency: string;
  vendorCost: number;
  vendorTax: number;
  // null until at least one vendor cost counts: a quote nobody has costed has
  // an unknown profit, not a 100% margin.
  profit: number | null;
  marginPct: number | null;
  markupPct: number | null;
  // Anything but 'complete' means profit and margin are not final.
  costStatus: CostStatus;
  includedCount: number;
  excludedCount: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Lines come back in the order the documents were given. The earliest upload
 * of a duplicate is the one counted, whatever that order.
 */
export function computeQuoteCosting(
  quote: CostingQuoteInput,
  documents: CostingDocumentInput[],
): { lines: CostingLine[]; totals: QuoteCostingTotals } {
  const reasons = new Map<string, CostingExclusion>();
  for (const doc of documents) {
    const unread = doc.extractionStatus !== 'completed' && !doc.reviewed;
    if (doc.paymentStatus === 'cancelled') reasons.set(doc.id, 'cancelled');
    else if (unread) reasons.set(doc.id, doc.extractionStatus === 'processing' ? 'processing' : 'extraction_failed');
    else if (!doc.reviewed && !((doc.paymentAmount ?? 0) > 0)) reasons.set(doc.id, 'amount_missing');
    else if (currencyOf(doc.currency) !== currencyOf(quote.currency)) reasons.set(doc.id, 'currency_mismatch');
  }
  const duplicates = findDuplicates(documents.filter((d) => !reasons.has(d.id)));

  const lines = documents.map((doc): CostingLine => {
    const duplicateOfDocumentId = duplicates.get(doc.id);
    const excludedReason = duplicateOfDocumentId ? 'duplicate' : reasons.get(doc.id);
    return {
      documentId: doc.id,
      included: !excludedReason,
      ...(excludedReason ? { excludedReason } : {}),
      ...(duplicateOfDocumentId ? { duplicateOfDocumentId } : {}),
    };
  });

  let vendorCost = 0;
  let vendorTax = 0;
  documents.forEach((doc, i) => {
    if (!lines[i].included) return;
    const sign = isCreditNote(doc) ? -1 : 1;
    vendorCost += sign * (doc.paymentAmount ?? 0);
    vendorTax += sign * (doc.taxAmount ?? 0);
  });

  vendorCost = round2(vendorCost);
  const quoteAmount = round2(quote.quoteAmount ?? 0);
  const includedCount = lines.filter((l) => l.included).length;
  const costLeftOut = lines.some((l) => l.excludedReason && LEAVES_COST_OUT.includes(l.excludedReason));
  const costStatus: CostStatus = includedCount === 0 ? 'none' : costLeftOut ? 'incomplete' : 'complete';
  const profit = includedCount === 0 ? null : round2(quoteAmount - vendorCost);

  return {
    lines,
    totals: {
      quoteAmount,
      currency: quote.currency,
      vendorCost,
      vendorTax: round2(vendorTax),
      profit,
      marginPct: profit !== null && quoteAmount > 0 ? round1((profit / quoteAmount) * 100) : null,
      markupPct: profit !== null && vendorCost > 0 ? round1((profit / vendorCost) * 100) : null,
      costStatus,
      includedCount,
      excludedCount: lines.length - includedCount,
    },
  };
}

export function costingInputFrom(d: FinanceDocumentDocument): CostingDocumentInput {
  return {
    id: d._id.toString(),
    vendorName: d.vendorName,
    invoiceNumber: d.invoiceNumber,
    originalFilename: d.originalFilename,
    paymentAmount: d.paymentAmount ?? 0,
    taxAmount: d.taxAmount ?? 0,
    currency: d.currency,
    extractionStatus: d.extractionStatus,
    reviewed: d.reviewStatus === 'reviewed',
    paymentStatus: d.paymentStatus,
    documentKind: d.documentKind,
    duplicateDismissed: d.duplicateDismissed,
    createdAt: (d as unknown as { createdAt?: Date }).createdAt,
  };
}

// ---------------------------------------------------------------- which quotes count

export interface QuoteStanding {
  quoteStatus?: string | null;
  clientApprovalStatus?: string | null;
  archived?: boolean | null;
}

export type QuoteExclusion = 'rejected' | 'not_approved' | 'archived' | 'superseded';

const DEAD = new Set(['voided', 'void', 'lost', 'rejected', 'declined', 'cancelled', 'canceled', 'superseded', 'expired']);
const AGREED = new Set(['approved', 'accepted', 'won']);
const low = (v?: string | null) => (v ?? '').trim().toLowerCase();

/**
 * Only a quote the customer agreed to is revenue. Undefined = it counts. An
 * expiry date alone never excludes one: an approved quote was accepted in time,
 * and one that ran out without approval is already "not approved".
 */
export function quoteExclusion(quote: QuoteStanding): QuoteExclusion | undefined {
  if (quote.archived) return 'archived';
  if (DEAD.has(low(quote.clientApprovalStatus)) || DEAD.has(low(quote.quoteStatus))) return 'rejected';
  return AGREED.has(low(quote.clientApprovalStatus)) || AGREED.has(low(quote.quoteStatus)) ? undefined : 'not_approved';
}

// "118", "118-R2", "118 rev 3" and "118 v2" are revisions of one quote. A bare
// "118-2" is not assumed to be: plenty of businesses number separate quotes so.
const REVISION = /[\s\-_/.]*\(?(?:rev(?:ision)?|ver(?:sion)?|r|v)[\s.\-]*(\d+)\)?$/i;

export function quoteRevision(quoteNumber?: string | null): { base: string; revision: number } | null {
  const number = (quoteNumber ?? '').trim();
  if (!number) return null;
  const match = REVISION.exec(number);
  const base = match ? number.slice(0, match.index).trim() : number;
  return match && base ? { base: low(base), revision: Number(match[1]) } : { base: low(number), revision: 0 };
}

/**
 * The quotes whose amounts are revenue, out of everything on one deal: agreed
 * ones only, and of several revisions of the same quote only the latest agreed
 * one. Two different agreed quotes on a deal are two orders, and both count.
 */
export function selectCountedQuotes<T extends QuoteStanding & { quoteNumber?: string | null; createdAt?: Date }>(
  quotes: T[],
): { counted: T[]; excluded: { quote: T; reason: QuoteExclusion; supersededBy?: T }[] } {
  const excluded: { quote: T; reason: QuoteExclusion; supersededBy?: T }[] = [];
  const agreed = quotes.filter((quote) => {
    const reason = quoteExclusion(quote);
    if (reason) excluded.push({ quote, reason });
    return !reason;
  });
  const latest = new Map<string, T>();
  const newer = (a: T, b: T) =>
    quoteRevision(a.quoteNumber)!.revision - quoteRevision(b.quoteNumber)!.revision || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
  for (const quote of agreed) {
    const key = quoteRevision(quote.quoteNumber)?.base;
    if (!key) continue;
    const current = latest.get(key);
    if (!current || newer(quote, current) > 0) latest.set(key, quote);
  }
  const counted = agreed.filter((quote) => {
    const key = quoteRevision(quote.quoteNumber)?.base;
    if (!key || latest.get(key) === quote) return true;
    excluded.push({ quote, reason: 'superseded', supersededBy: latest.get(key) });
    return false;
  });
  return { counted, excluded };
}
