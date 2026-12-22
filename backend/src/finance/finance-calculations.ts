// What a vendor document is worth, what has been paid on it, what is still
// owed and whether it is overdue. One source of truth: the Finance dashboard,
// its filters, exports, the AI summary and Vendor Profitability all read these,
// so a document can never be "overdue" in one place and "pending" in another.
//
// Nothing here trusts the stored paymentStatus on its own. That field is what
// the document (or a person) said on the day it was read; whether an invoice is
// overdue depends on today, its due date and what is still owed.

export type PaymentState = 'paid' | 'pending' | 'overdue' | 'partially_paid' | 'cancelled';
export type DocumentKind = 'invoice' | 'credit_note';

export interface BalanceInput {
  paymentAmount?: number | null;
  amountPaid?: number | null;
  amountCredited?: number | null;
  paymentStatus?: string | null;
  dueDate?: string | null;
  documentKind?: string | null;
}

export interface Balance {
  /** The document's full amount, as written on it. */
  total: number;
  /** Money that has actually been paid on it. */
  paid: number;
  credited: number;
  /** Still owed: total − paid − credited, never below zero. */
  outstanding: number;
  /** "Partially paid", but nobody recorded how much: outstanding is then the full amount, an upper bound. */
  paidAmountUnknown: boolean;
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isoDay = (value?: string | null): string | undefined => (value && ISO_DAY.test(value) ? value : undefined);

/** A currency code as it is compared and grouped: "inr " and "INR" are one currency; a missing one is never assumed to be another. */
export function currencyOf(value?: string | null): string {
  return value?.trim().toUpperCase() || 'UNKNOWN';
}

export function isCreditNote(doc: Pick<BalanceInput, 'documentKind'>): boolean {
  return doc.documentKind === 'credit_note';
}

export function balanceOf(doc: BalanceInput): Balance {
  const total = round2(Math.max(0, doc.paymentAmount ?? 0));
  const credited = round2(Math.max(0, doc.amountCredited ?? 0));
  const recorded = doc.amountPaid === undefined || doc.amountPaid === null ? undefined : round2(Math.max(0, doc.amountPaid));
  const settled = doc.paymentStatus === 'paid';
  const paid = recorded ?? (settled ? round2(Math.max(0, total - credited)) : 0);
  // A credit note is money owed to us, and a cancelled document is owed by nobody.
  const nothingOwed = settled || doc.paymentStatus === 'cancelled' || isCreditNote(doc);
  return {
    total,
    paid,
    credited,
    outstanding: nothingOwed ? 0 : round2(Math.max(0, total - paid - credited)),
    paidAmountUnknown: doc.paymentStatus === 'partially_paid' && recorded === undefined,
  };
}

/**
 * The document's status on `today` (the organization's own calendar day,
 * "YYYY-MM-DD"). Due today is not overdue. effectiveStatusExpr() below is the
 * same rule as a Mongo expression; finance-calculations.spec.ts holds them together.
 */
export function effectiveStatus(doc: BalanceInput, today: string): PaymentState {
  if (doc.paymentStatus === 'cancelled') return 'cancelled';
  if (doc.paymentStatus === 'paid' || isCreditNote(doc)) return 'paid';
  const { total, paid, credited, outstanding } = balanceOf(doc);
  if (total > 0 && outstanding <= 0) return 'paid';
  if (outstanding > 0) {
    const due = isoDay(doc.dueDate);
    // With no due date to compute from, "overdue" as written on the document is all there is.
    if (due ? due < today : doc.paymentStatus === 'overdue') return 'overdue';
  }
  if (paid > 0 || credited > 0 || doc.paymentStatus === 'partially_paid') return 'partially_paid';
  return 'pending';
}

const num = (field: string) => ({ $max: [0, { $ifNull: [field, 0] }] });
const totalExpr = { $round: [num('$paymentAmount'), 2] };
const outstandingExpr = {
  $round: [{ $subtract: [{ $subtract: [totalExpr, num('$amountPaid')] }, num('$amountCredited')] }, 2],
};

/** effectiveStatus() as an aggregation expression, for filters (use inside $expr). */
export function effectiveStatusExpr(today: string): Record<string, unknown> {
  const due = { $ifNull: ['$dueDate', ''] };
  return {
    $switch: {
      branches: [
        { case: { $eq: ['$paymentStatus', 'cancelled'] }, then: 'cancelled' },
        { case: { $or: [{ $eq: ['$paymentStatus', 'paid'] }, { $eq: ['$documentKind', 'credit_note'] }] }, then: 'paid' },
        { case: { $and: [{ $gt: [totalExpr, 0] }, { $lte: [outstandingExpr, 0] }] }, then: 'paid' },
        {
          case: {
            $and: [
              { $gt: [outstandingExpr, 0] },
              {
                $cond: [{ $regexMatch: { input: due, regex: ISO_DAY.source } }, { $lt: [due, today] }, { $eq: ['$paymentStatus', 'overdue'] }],
              },
            ],
          },
          then: 'overdue',
        },
        {
          case: { $or: [{ $gt: [num('$amountPaid'), 0] }, { $gt: [num('$amountCredited'), 0] }, { $eq: ['$paymentStatus', 'partially_paid'] }] },
          then: 'partially_paid',
        },
      ],
      default: 'pending',
    },
  };
}

// ---------------------------------------------------------------- duplicates

export interface DuplicateInput {
  id: string;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  originalFilename: string;
  paymentAmount?: number | null;
  documentKind?: string | null;
  duplicateDismissed?: boolean | null;
  createdAt?: Date;
}

const norm = (s?: string | null) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The same bill uploaded twice must never be paid for, or counted, twice. Same
 * vendor + same invoice number is the same bill. When the vendor couldn't be
 * read, the amount has to match too (two vendors both have an invoice "001");
 * without an invoice number, the same file name with the same amount is.
 */
export function duplicateKey(doc: DuplicateInput): string {
  const kind = isCreditNote(doc) ? 'credit' : 'bill';
  const invoice = norm(doc.invoiceNumber);
  const amount = round2(doc.paymentAmount ?? 0);
  if (invoice) {
    const vendor = norm(doc.vendorName);
    return vendor ? `${kind}:invoice:${vendor}:${invoice}` : `${kind}:invoice:?:${invoice}:${amount}`;
  }
  return `${kind}:file:${doc.originalFilename.trim().toLowerCase()}:${amount}`;
}

const uploadedFirst = (a: DuplicateInput, b: DuplicateInput) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1);

/** Each repeated document's id → the id of the earliest upload of the same bill, which is the one that counts. */
export function findDuplicates(docs: DuplicateInput[]): Map<string, string> {
  const first = new Map<string, string>();
  const duplicates = new Map<string, string>();
  for (const doc of [...docs].sort(uploadedFirst)) {
    const key = duplicateKey(doc);
    const original = first.get(key);
    if (!original) first.set(key, doc.id);
    // Someone looked at it and said it is a different bill.
    else if (!doc.duplicateDismissed) duplicates.set(doc.id, original);
  }
  return duplicates;
}

// ---------------------------------------------------------------- currencies

export interface CurrencyAmount {
  currency: string;
  count: number;
  value: number;
}

/** Adds amounts up per currency. There is deliberately no way to get one number out of two currencies. */
export class CurrencyTotals {
  private readonly rows = new Map<string, { count: number; value: number }>();

  add(currency: string | null | undefined, value: number, count = 1): void {
    const code = currencyOf(currency);
    const row = this.rows.get(code) ?? { count: 0, value: 0 };
    row.count += count;
    row.value += value;
    this.rows.set(code, row);
  }

  /** Every currency, `primary` first, then by number of documents. */
  list(primary: string): CurrencyAmount[] {
    return [...this.rows.entries()]
      .map(([currency, r]) => ({ currency, count: r.count, value: round2(r.value) }))
      .sort((a, b) => Number(b.currency === primary) - Number(a.currency === primary) || b.count - a.count || a.currency.localeCompare(b.currency));
  }
}

/**
 * The currency single-number fields are given in: the organization's reporting
 * currency when any document is in it, otherwise the one most documents use.
 */
export function primaryCurrency(currencies: (string | null | undefined)[], reportingCurrency: string): string {
  const reporting = currencyOf(reportingCurrency);
  const counts = new Map<string, number>();
  for (const c of currencies) counts.set(currencyOf(c), (counts.get(currencyOf(c)) ?? 0) + 1);
  if (counts.size === 0 || counts.has(reporting)) return reporting;
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/** "YYYY-MM-DD" + n days. */
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
