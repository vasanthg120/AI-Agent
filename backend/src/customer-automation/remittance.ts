// Remittance verification rules. Pure: no I/O, so every rule is unit-tested on its own.
//
// A remittance advice (a customer's "we've paid" note, a screenshot or PDF, a Hoops / Sales Board / Job Board status
// saying "Remittance Received") is a CLAIM, not money in the bank. It only reaches the payment calculation when:
//   - an authorised employee verifies it against its evidence (it is then recorded as a quote payment, method
//     "Remittance", through the existing QuotePaymentsService — the same path a person recording a payment uses), or
//   - an authoritative connected source (Square, or a Xero / Zoho Books / MYOB ledger payment) already shows the money
//     on that quotation — then that provider payment is what counts, and the remittance is simply confirmed by it.
// "Paid" means settlement is confirmed: by such a provider payment, or by an authorised person confirming it
// (e.g. after checking the bank statement). A verified-but-unsettled remittance counts toward the paid amount (the
// business has accepted the evidence) but is shown as not yet settled.

import type { QuotePaymentSummary } from '../customer-intelligence/quote-payment-status';

export const REMITTANCE_STATUSES = ['received', 'awaiting_verification', 'verified', 'rejected', 'paid'] as const;
export type RemittanceStatus = (typeof REMITTANCE_STATUSES)[number];
export const REMITTANCE_LABEL: Record<RemittanceStatus, string> = {
  received: 'Remittance Received',
  awaiting_verification: 'Awaiting Verification',
  verified: 'Verified',
  rejected: 'Rejected',
  paid: 'Paid',
};

export type RemittanceSource = 'hoops' | 'sales_board' | 'job_board' | 'manual';
export const REMITTANCE_SOURCE_LABEL: Record<RemittanceSource, string> = { hoops: 'Hoops', sales_board: 'Sales Board', job_board: 'Job Board', manual: 'Added in Haive' };

export interface RemittanceEvidence {
  kind: 'customer_file' | 'job_file' | 'provider_reference';
  fileId?: string;
  jobId?: string;
  name?: string;
  /** A provider attachment id / URL / document reference, as text. Never fetched by Haive. */
  reference?: string;
  addedBy: string;
  addedAt: Date;
}

export interface RemittanceLike {
  status: RemittanceStatus;
  quoteId?: string;
  amount?: number;
  paymentDate?: Date;
  reference?: string;
  currency?: string;
  evidence: RemittanceEvidence[];
  quotePaymentId?: string;
}

export type RemittanceAction = 'submit' | 'verify' | 'reject' | 'confirm_settlement' | 'reopen';

/** Which statuses an action may start from. */
const FROM: Record<RemittanceAction, RemittanceStatus[]> = {
  submit: ['received', 'awaiting_verification'],
  verify: ['received', 'awaiting_verification'],
  reject: ['received', 'awaiting_verification', 'verified', 'paid'],
  confirm_settlement: ['verified'],
  reopen: ['rejected'],
};

export function canTransition(from: RemittanceStatus, action: RemittanceAction): boolean {
  return FROM[action].includes(from);
}

/** What still stops a remittance from being verified (empty when it can be). */
export function verificationGaps(r: RemittanceLike, quoteCurrency?: string): string[] {
  const gaps: string[] = [];
  if (!r.quoteId) gaps.push('Link it to the customer’s quotation or invoice first.');
  if (!(typeof r.amount === 'number' && r.amount > 0)) gaps.push('Enter the amount on the remittance.');
  if (!r.paymentDate) gaps.push('Enter the payment date.');
  if (!r.reference?.trim()) gaps.push('Enter the remittance or bank reference.');
  if (r.evidence.length === 0) gaps.push('Attach the remittance advice (screenshot/PDF) or the provider’s attachment reference.');
  if (r.currency && quoteCurrency && r.currency.toUpperCase() !== quoteCurrency.toUpperCase())
    gaps.push(`The remittance is in ${r.currency.toUpperCase()} but the quotation is in ${quoteCurrency.toUpperCase()}; currencies are never combined.`);
  return gaps;
}

/** Status after details are saved: details + evidence complete → awaiting verification; otherwise still received. */
export function statusAfterDetails(r: RemittanceLike): RemittanceStatus {
  if (r.status !== 'received' && r.status !== 'awaiting_verification') return r.status;
  return verificationGaps({ ...r, quoteId: r.quoteId ?? 'x' }).length === 0 ? 'awaiting_verification' : 'received';
}

const norm = (v?: string) => (v ?? '').trim().toLowerCase();
const DAY = 86_400_000;

export interface ProviderConfirmation {
  /** Provider display name of the payment that confirms it ("Square", "Xero"). */
  provider: string;
  paymentId: string;
  amount: number;
  date: Date;
}

/**
 * Whether an authoritative provider payment on the remittance's quotation confirms it.
 * - Verified: its own recorded payment was found to be the same money as a provider payment (`duplicateOf`).
 * - Not yet verified: a counted provider payment on the quotation carries the remittance reference, or has the same
 *   amount within two days of the remittance date. Never across quotations and never by amount alone without a date.
 */
export function providerConfirmation(r: RemittanceLike, summary: QuotePaymentSummary | undefined): ProviderConfirmation | undefined {
  if (!summary) return undefined;
  const gateway = summary.transactions.filter((t) => t.kind === 'gateway' && t.counted);
  const pick = (id: string) => gateway.find((t) => t.id === id);
  if (r.quotePaymentId) {
    const own = summary.transactions.find((t) => t.kind === 'recorded' && t.id === r.quotePaymentId);
    const twin = own?.duplicateOf ? pick(own.duplicateOf) : undefined;
    return twin ? { provider: twin.source, paymentId: twin.id, amount: twin.net, date: twin.date } : undefined;
  }
  const ref = norm(r.reference);
  const byRef = ref.length >= 4 ? gateway.find((t) => [t.id, t.reference].map(norm).includes(ref)) : undefined;
  const byAmount =
    byRef || !(typeof r.amount === 'number' && r.amount > 0) || !r.paymentDate
      ? undefined
      : gateway.find((t) => Math.abs(t.net - r.amount!) <= 0.01 && Math.abs(t.date.getTime() - r.paymentDate!.getTime()) <= 2 * DAY);
  const twin = byRef ?? byAmount;
  return twin ? { provider: twin.source, paymentId: twin.id, amount: twin.net, date: twin.date } : undefined;
}

/** Words that say a remittance is EXPECTED, not received ("Waiting for Remittance"). */
const NOT_YET = /\b(wait(ing)?|await(ing)?|pending|expect(ed|ing)?|request(ed)?|chase|tbc?\s*remittance\s*requested)\b/i;
const REMIT = /\bremit+ance\b/i;

/** Does a status text say a remittance has been RECEIVED? ("Remittance Received", "TBC Remittance Received", "Remittance"). */
export function saysRemittanceReceived(value: unknown): boolean {
  const s = typeof value === 'string' ? value.replace(/[_-]+/g, ' ').trim() : '';
  if (!s || !REMIT.test(s)) return false;
  return !NOT_YET.test(s) || /\breceived\b/i.test(s.replace(NOT_YET, ''));
}
