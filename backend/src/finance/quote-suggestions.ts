// Which customer quotation a vendor bill is probably a cost of: suggestions for
// a person to confirm in the review window, never a link made on its own (a
// wrong link puts the cost on the wrong quotation's profit). Pure: the
// documents and quotations are read by FinanceDocumentsService.suggestQuotes.
//
// Three reasons, strongest first:
//  - po_number: the bill's PO number is a quotation's number;
//  - mentioned: a quotation's number is written in what was read from the bill
//    (its summary, its other fields, its file name);
//  - same_vendor: the vendor's other bills were linked to that quotation lately.

export type QuoteSuggestionReason = 'po_number' | 'mentioned' | 'same_vendor';

export interface SuggestibleQuote {
  quoteId: string;
  quoteNumber?: string;
  dealId?: string;
  customerName?: string;
  quoteAmount: number;
  currency: string;
  clientApprovalStatus: string;
}

export interface QuoteSuggestion extends SuggestibleQuote {
  reason: QuoteSuggestionReason;
  // In words, for the person deciding.
  detail: string;
  // The costing counts a bill only in the quotation's currency.
  currencyMatches: boolean;
}

export interface BillText {
  poNumber?: string;
  invoiceNumber?: string;
  originalFilename?: string;
  aiSummary?: string;
  otherFinancialInfo?: Record<string, unknown>;
  currency?: string;
  quoteId?: string;
}

const RANK: Record<QuoteSuggestionReason, number> = { po_number: 0, mentioned: 1, same_vendor: 2 };
export const MAX_SUGGESTIONS = 5;
const MAX_CANDIDATES = 30;

const norm = (value?: string | null) => (value ?? '').trim().toUpperCase();

/** Strings anywhere in an extracted object, a few levels deep. */
function strings(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [];
  if (depth > 3 || !value || typeof value !== 'object') return [];
  return (Array.isArray(value) ? value : Object.values(value)).flatMap((v) => strings(v, depth + 1));
}

/**
 * Words in the bill that could be a quotation number: letters, digits and
 * - / _ . with at least one digit, 3 to 40 long. The bill's own invoice number
 * is left out: it is the vendor's numbering, not the customer quotation's.
 */
export function candidateQuoteNumbers(bill: BillText): string[] {
  const own = norm(bill.invoiceNumber);
  const text = [bill.poNumber, bill.aiSummary, bill.originalFilename?.replace(/\.[a-z0-9]+$/i, ''), ...strings(bill.otherFinancialInfo)].filter(Boolean).join(' ');
  const seen = new Set<string>();
  if (bill.poNumber && norm(bill.poNumber) !== own) seen.add(norm(bill.poNumber));
  for (const raw of text.match(/[A-Za-z0-9][A-Za-z0-9\-/_.]{1,38}[A-Za-z0-9]/g) ?? []) {
    const token = norm(raw);
    if (!/\d/.test(token) || token === own) continue;
    seen.add(token);
    if (seen.size >= MAX_CANDIDATES) break;
  }
  return [...seen];
}

/**
 * The suggestions, strongest reason first and each quotation once. The
 * quotation the bill is already linked to is not suggested again.
 */
export function rankQuoteSuggestions(
  bill: BillText,
  byNumber: SuggestibleQuote[],
  // The vendor's recently linked quotations, most recent first.
  sameVendor: SuggestibleQuote[],
): QuoteSuggestion[] {
  const po = norm(bill.poNumber);
  const mentioned = new Set(candidateQuoteNumbers(bill));
  const best = new Map<string, QuoteSuggestion>();
  const offer = (quote: SuggestibleQuote, reason: QuoteSuggestionReason, detail: string) => {
    if (quote.quoteId === bill.quoteId) return;
    const seen = best.get(quote.quoteId);
    if (seen && RANK[seen.reason] <= RANK[reason]) return;
    best.set(quote.quoteId, { ...quote, reason, detail, currencyMatches: norm(quote.currency) === norm(bill.currency) });
  };
  for (const quote of byNumber) {
    const number = norm(quote.quoteNumber);
    if (!number) continue;
    if (po && number === po) offer(quote, 'po_number', `The bill’s PO number ${bill.poNumber!.trim()} is this quotation’s number.`);
    else if (mentioned.has(number)) offer(quote, 'mentioned', `The bill mentions ${quote.quoteNumber}.`);
  }
  for (const quote of sameVendor) offer(quote, 'same_vendor', 'This vendor’s other bills were linked to this quotation.');
  return [...best.values()].sort((a, b) => RANK[a.reason] - RANK[b.reason]).slice(0, MAX_SUGGESTIONS);
}
