// Payment source adapters: each connected provider that holds payment TRANSACTIONS normalizes them into one common
// record, so the reconciliation never contains provider-specific calculations. The calculation
// (quote-payment-status.ts) only ever sees the normalized shape; which providers exist is decided here, by this
// registry, not by the calculation.
//
// A provider is added by registering one adapter (its collection → NormalizedPayment). Square stores gateway payments;
// Xero / Zoho Books / MYOB ledger payments are stored by accounting-payments.service.ts.

import type { Connection } from 'mongoose';
import { PANTHERAS_POS, PANTHERAS_POS_PAYMENTS } from '../pantheras-pos/pantheras-pos-payments';
import type { SquarePaymentDetails } from '../square/square-payment-details';

type Doc = Record<string, unknown>;

/** The normalized provider payment. Minor currency units, like every gateway reports them. */
export interface NormalizedPayment {
  id: string;
  /** Provider key ("square"); labelled for display by providerLabel(). */
  provider: string;
  amount: number;
  currency: string;
  /** completed | partially_refunded | refunded | pending | authorized | failed | cancelled | … */
  status: string;
  date: Date;
  refundedAmount: number;
  paymentMethodType?: string;
  orderReference?: string;
  transactionReference?: string;
  details?: SquarePaymentDetails;
  /** Normalized customer identity keys the provider resolved (same keys customer-matching.ts produces). */
  matchedEmailKey?: string;
  matchedPhoneKey?: string;
  /** Provider-side invoice id, when the payment was billed through one (used to count invoice-linked payments). */
  invoiceId?: string;
  /** When the provider record was last refreshed in Haive. */
  lastSyncedAt?: Date;
}

export interface PaymentSourceAdapter {
  /** Provider key, matching the integration registry / credentials provider. */
  readonly provider: string;
  /** This organization's normalized payments from this provider. Always scoped to the organization. */
  load(connection: Connection, organizationId: string): Promise<NormalizedPayment[]>;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const asDate = (v: unknown): Date | undefined => {
  const d = v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

/** Square: `square_payment_transactions`, written by the webhook and the reconciliation services. */
export const squarePaymentAdapter: PaymentSourceAdapter = {
  provider: 'square',
  async load(connection, organizationId) {
    const docs = (await connection
      .collection('square_payment_transactions')
      .find(
        { organizationId },
        {
          projection: {
            providerPaymentId: 1, matchedEmailKey: 1, matchedPhoneKey: 1, amount: 1, currency: 1, paymentStatus: 1, paymentDate: 1,
            refundedAmount: 1, provider: 1, paymentMethodType: 1, orderReference: 1, transactionReference: 1, details: 1, lastSyncedAt: 1,
          },
        },
      )
      .toArray()) as Doc[];
    return docs.flatMap((doc): NormalizedPayment[] => {
      const date = asDate(doc.paymentDate);
      if (!date) return [];
      const details = doc.details && typeof doc.details === 'object' ? (doc.details as SquarePaymentDetails) : undefined;
      return [
        {
          id: text(doc.providerPaymentId),
          provider: text(doc.provider) || 'square',
          amount: num(doc.amount),
          currency: text(doc.currency) || 'USD',
          status: text(doc.paymentStatus),
          date,
          refundedAmount: num(doc.refundedAmount),
          paymentMethodType: text(doc.paymentMethodType) || undefined,
          orderReference: text(doc.orderReference) || undefined,
          transactionReference: text(doc.transactionReference) || undefined,
          details,
          matchedEmailKey: text(doc.matchedEmailKey) || undefined,
          matchedPhoneKey: text(doc.matchedPhoneKey) || undefined,
          invoiceId: details?.squareInvoiceId,
          lastSyncedAt: asDate(doc.lastSyncedAt),
        },
      ];
    });
  },
};

/** Pantheras POS: `pantheras_pos_payments`, written by pantheras-pos-sync.service.ts — the money received per POS quotation.
 * Its quotation number is the exact reference that ties it to the quote. */
export const pantherasPosPaymentAdapter: PaymentSourceAdapter = {
  provider: PANTHERAS_POS,
  async load(connection, organizationId) {
    const docs = (await connection
      .collection(PANTHERAS_POS_PAYMENTS)
      .find(
        { organizationId },
        {
          projection: {
            providerPaymentId: 1, quotationNumber: 1, matchedEmailKey: 1, matchedPhoneKey: 1, amount: 1, currency: 1, paymentStatus: 1,
            paymentDate: 1, refundedAmount: 1, paymentMethodType: 1, lastSyncedAt: 1,
          },
        },
      )
      .toArray()) as Doc[];
    return docs.flatMap((doc): NormalizedPayment[] => {
      const date = asDate(doc.paymentDate);
      if (!date || !text(doc.currency)) return [];
      return [
        {
          id: text(doc.providerPaymentId),
          provider: PANTHERAS_POS,
          amount: num(doc.amount),
          currency: text(doc.currency),
          status: text(doc.paymentStatus),
          date,
          refundedAmount: num(doc.refundedAmount),
          paymentMethodType: text(doc.paymentMethodType) || undefined,
          transactionReference: text(doc.quotationNumber) || undefined,
          matchedEmailKey: text(doc.matchedEmailKey) || undefined,
          matchedPhoneKey: text(doc.matchedPhoneKey) || undefined,
          lastSyncedAt: asDate(doc.lastSyncedAt),
        },
      ];
    });
  },
};

/** Xero / Zoho Books / MYOB: `accounting_payment_transactions`, written by accounting-payments.service.ts (one record per
 * invoice allocation). The invoice number it was applied to is its exact reference, so it links to the quote/invoice/job
 * with that number through the same linkGatewayPayment as any gateway payment; the ledger's own payment reference is
 * kept as a second exact identifier. A copy of a gateway payment is dropped later (dropLedgerDuplicates). */
export const accountingPaymentAdapter: PaymentSourceAdapter = {
  provider: 'accounting',
  async load(connection, organizationId) {
    const docs = (await connection
      .collection('accounting_payment_transactions')
      .find(
        { organizationId },
        {
          projection: {
            provider: 1, providerPaymentId: 1, invoiceNumber: 1, providerInvoiceId: 1, amount: 1, currency: 1, paymentStatus: 1, paymentDate: 1,
            reference: 1, paymentMethod: 1, matchedEmailKey: 1, lastSyncedAt: 1,
          },
        },
      )
      .limit(20_000)
      .toArray()) as Doc[];
    return docs.flatMap((doc): NormalizedPayment[] => {
      const date = asDate(doc.paymentDate);
      // No currency known: never counted against any balance (currencies are never combined or assumed).
      if (!date || !text(doc.currency)) return [];
      const reference = text(doc.reference) || undefined;
      return [
        {
          id: `${text(doc.provider)}:${text(doc.providerPaymentId)}`,
          provider: text(doc.provider),
          amount: num(doc.amount),
          currency: text(doc.currency),
          status: text(doc.paymentStatus) || 'completed',
          date,
          refundedAmount: 0,
          paymentMethodType: text(doc.paymentMethod) || undefined,
          transactionReference: text(doc.invoiceNumber) || reference,
          ...(reference ? { details: { referenceId: reference } as SquarePaymentDetails } : {}),
          matchedEmailKey: text(doc.matchedEmailKey) || undefined,
          invoiceId: text(doc.providerInvoiceId) || undefined,
          lastSyncedAt: asDate(doc.lastSyncedAt),
        },
      ];
    });
  },
};

/** Every adapter the reconciliation reads. Add a provider here; nothing else changes. */
export const PAYMENT_SOURCE_ADAPTERS: PaymentSourceAdapter[] = [squarePaymentAdapter, pantherasPosPaymentAdapter, accountingPaymentAdapter];

/** All of an organization's payments from every registered source. A failing adapter never hides the others; its
 * failure is reported to the caller, never swallowed silently. */
export async function loadNormalizedPayments(
  connection: Connection,
  organizationId: string,
  adapters: PaymentSourceAdapter[] = PAYMENT_SOURCE_ADAPTERS,
): Promise<{ payments: NormalizedPayment[]; failures: { provider: string; error: string }[] }> {
  const results = await Promise.all(
    adapters.map(async (adapter) => {
      try {
        return { payments: await adapter.load(connection, organizationId), failure: undefined };
      } catch (err) {
        return { payments: [] as NormalizedPayment[], failure: { provider: adapter.provider, error: (err as Error).message } };
      }
    }),
  );
  return { payments: results.flatMap((r) => r.payments), failures: results.flatMap((r) => (r.failure ? [r.failure] : [])) };
}
