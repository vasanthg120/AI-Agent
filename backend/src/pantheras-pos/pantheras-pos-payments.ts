import { emailKey, phoneKey } from '../customer-intelligence/customer-matching';

/** integration_credentials.provider, the payments' `provider`, and the Customers page source id. Never 'pantheras': that is Pantheras CRM. */
export const PANTHERAS_POS = 'pantheras_pos';
export const PANTHERAS_POS_LABEL = 'Pantheras POS';
export const PANTHERAS_POS_PAYMENTS = 'pantheras_pos_payments';
export const PANTHERAS_POS_SYNC_STATE = 'pantheras_pos_sync_state';

/** One row of GET /quotations (POS Integration API v1) — only the fields HaiVE reads. Amounts are in major units. */
export interface PosQuotation {
  id?: unknown;
  number?: unknown;
  status?: { payment?: unknown };
  customer?: { name?: unknown; company?: unknown; email?: unknown; phone?: unknown };
  amounts?: { currency?: unknown; total?: unknown; paid?: unknown; balanceDue?: unknown };
  payment?: { method?: unknown; paidAt?: unknown };
  dates?: { createdAt?: unknown; updatedAt?: unknown };
}

/** The POS has no payment records of its own yet: it states the money received per quotation, so that is what is kept, one row each. */
export interface PosPaymentFields {
  quotationNumber: string;
  customerName?: string;
  matchedEmailKey?: string;
  matchedPhoneKey?: string;
  /** Minor units, like every other gateway payment in HaiVE. */
  amount: number;
  quotationTotal: number;
  refundedAmount: number;
  currency: string;
  paymentStatus: 'completed' | 'refunded';
  paymentMethodType?: string;
  paymentDate: Date;
}

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF']);

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const date = (v: unknown): Date | undefined => {
  const raw = text(v);
  const d = raw ? new Date(raw) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

export function toMinorUnits(major: number, currency: string): number {
  return Math.round(major * (ZERO_DECIMAL.has(currency.toUpperCase()) ? 1 : 100));
}

/**
 * What a quotation says was received. `null` = nothing received: "pending" and "failed" quotations carry no money, so
 * they are not payments. Throws when a row lacks what a payment needs, rather than storing a guessed amount or currency.
 */
export function posPaymentOf(q: PosQuotation): PosPaymentFields | null {
  const paid = q.amounts?.paid;
  if (typeof paid !== 'number' || !Number.isFinite(paid)) throw new Error('the quotation has no paid amount');
  if (paid <= 0) return null;
  const currency = text(q.amounts?.currency)?.toUpperCase();
  const number = text(q.number);
  // A part payment has no paidAt in the POS; the quotation's own last change is the closest date it states.
  const paymentDate = date(q.payment?.paidAt) ?? date(q.dates?.updatedAt) ?? date(q.dates?.createdAt);
  if (!currency || !number || !paymentDate) throw new Error('the quotation has no currency, number or date');
  const amount = toMinorUnits(paid, currency);
  const refunded = text(q.status?.payment)?.toLowerCase() === 'refunded';
  const total = q.amounts?.total;
  return {
    quotationNumber: number,
    customerName: text(q.customer?.company) ?? text(q.customer?.name),
    matchedEmailKey: emailKey(text(q.customer?.email)) || undefined,
    matchedPhoneKey: phoneKey(text(q.customer?.phone)) || undefined,
    amount,
    quotationTotal: typeof total === 'number' && Number.isFinite(total) ? toMinorUnits(total, currency) : amount,
    refundedAmount: refunded ? amount : 0,
    currency,
    paymentStatus: refunded ? 'refunded' : 'completed',
    paymentMethodType: text(q.payment?.method),
    paymentDate,
  };
}
