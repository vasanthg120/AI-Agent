// Accounting ledgers (Xero, Zoho Books, MYOB AccountRight) → the same normalized payment every other source becomes
// (payment-sources.ts). Pure: no I/O. The sync service (accounting-payments.service.ts) fetches, these functions
// translate, and the shared payment calculation (quote-payment-status.ts) never sees a provider-specific shape.
//
// Only fields the providers' public APIs document are read. A field a provider does not send stays undefined; nothing
// is guessed. A payment applied to several invoices becomes one record per invoice allocation, so each allocation links
// to its own document by its own invoice number (exact identifiers only, as linkGatewayPayment requires).

import { emailKey } from './customer-matching';

type Doc = Record<string, unknown>;

export const ACCOUNTING_PROVIDERS = ['xero', 'zohobooks', 'myob'] as const;
export type AccountingProvider = (typeof ACCOUNTING_PROVIDERS)[number];
export const ACCOUNTING_PROVIDER_LABEL: Record<AccountingProvider, string> = { xero: 'Xero', zohobooks: 'Zoho Books', myob: 'MYOB' };
export const isAccountingProvider = (p: unknown): p is AccountingProvider => typeof p === 'string' && (ACCOUNTING_PROVIDERS as readonly string[]).includes(p);

/** One stored ledger payment allocation (collection `accounting_payment_transactions`). Amounts in minor units. */
export interface AccountingPaymentRecord {
  organizationId: string;
  provider: AccountingProvider;
  /** Unique per organization+provider: the provider's payment id, plus the invoice it was applied to when it was split. */
  providerPaymentId: string;
  paymentId: string;
  invoiceNumber?: string;
  providerInvoiceId?: string;
  amount: number;
  /** Empty when the provider did not say and the organization has no currency set: stored, never counted. */
  currency: string;
  /** completed | cancelled (deleted/reversed in the ledger). */
  paymentStatus: 'completed' | 'cancelled';
  paymentDate: Date;
  reference?: string;
  paymentMethod?: string;
  contactId?: string;
  contactName?: string;
  contactEmail?: string;
  matchedEmailKey?: string;
  /** Xero only: the payment is reconciled against a bank statement line — the ledger confirms settlement. */
  bankReconciled?: boolean;
  providerUpdatedAt?: Date;
}

/** One stored ledger invoice (collection `accounting_invoices`). Major units, as the ledgers report them. */
export interface AccountingInvoiceRecord {
  organizationId: string;
  provider: AccountingProvider;
  providerInvoiceId: string;
  invoiceNumber?: string;
  status?: string;
  total: number;
  amountPaid?: number;
  amountDue?: number;
  currency: string;
  invoiceDate?: Date;
  dueDate?: Date;
  reference?: string;
  contactId?: string;
  contactName?: string;
  contactEmail?: string;
  matchedEmailKey?: string;
  providerUpdatedAt?: Date;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const obj = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {});
const arr = (v: unknown): Doc[] => (Array.isArray(v) ? v.filter((x): x is Doc => !!x && typeof x === 'object') : []);
const cents = (major: number) => Math.round(major * 100);

/** Xero's dates come as "/Date(1455667200000+0000)/" (JSON) or ISO strings; MYOB/Zoho send ISO or YYYY-MM-DD. */
export function ledgerDate(v: unknown): Date | undefined {
  const s = text(v);
  if (!s) return undefined;
  const ms = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
  const d = ms ? new Date(Number(ms[1])) : new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function withEmail(r: AccountingPaymentRecord, email: string | undefined): AccountingPaymentRecord;
function withEmail(r: AccountingInvoiceRecord, email: string | undefined): AccountingInvoiceRecord;
function withEmail(r: AccountingPaymentRecord | AccountingInvoiceRecord, email: string | undefined) {
  const key = emailKey(email);
  return key ? { ...r, contactEmail: email, matchedEmailKey: key } : r;
}

// ---- Xero (api.xro/2.0) -------------------------------------------------------------------------------------------

/** Receivable payment types only (money in from customers); supplier payments (ACCPAY…) are never customer payments. */
const XERO_RECEIVABLE = new Set(['ACCRECPAYMENT', 'ARPREPAYMENTPAYMENT', 'AROVERPAYMENTPAYMENT']);

/** GET /Payments → records. `emails` maps Xero ContactID → email (from GET /Contacts). */
export function normalizeXeroPayments(organizationId: string, payments: unknown[], emails: Map<string, string> = new Map()): AccountingPaymentRecord[] {
  const out: AccountingPaymentRecord[] = [];
  for (const p of arr(payments)) {
    const type = text(p.PaymentType).toUpperCase();
    const invoice = obj(p.Invoice);
    if (type ? !XERO_RECEIVABLE.has(type) : text(invoice.Type).toUpperCase() !== 'ACCREC') continue;
    const id = text(p.PaymentID);
    const amount = num(p.Amount);
    const date = ledgerDate(p.Date);
    if (!id || amount === undefined || !date) continue;
    const contact = obj(invoice.Contact);
    const contactId = text(contact.ContactID) || undefined;
    out.push(
      withEmail(
        {
          organizationId,
          provider: 'xero',
          providerPaymentId: id,
          paymentId: id,
          invoiceNumber: text(invoice.InvoiceNumber) || undefined,
          providerInvoiceId: text(invoice.InvoiceID) || undefined,
          amount: cents(amount),
          currency: text(invoice.CurrencyCode).toUpperCase(),
          paymentStatus: text(p.Status).toUpperCase() === 'DELETED' ? 'cancelled' : 'completed',
          paymentDate: date,
          reference: text(p.Reference) || undefined,
          contactId,
          contactName: text(contact.Name) || undefined,
          bankReconciled: p.IsReconciled === true,
          providerUpdatedAt: ledgerDate(p.UpdatedDateUTC),
        },
        contactId ? emails.get(contactId) : undefined,
      ),
    );
  }
  return out;
}

/** GET /Invoices?where=Type=="ACCREC" → records. */
export function normalizeXeroInvoices(organizationId: string, invoices: unknown[], emails: Map<string, string> = new Map()): AccountingInvoiceRecord[] {
  return arr(invoices).flatMap((i): AccountingInvoiceRecord[] => {
    if (text(i.Type).toUpperCase() !== 'ACCREC') return [];
    const id = text(i.InvoiceID);
    const total = num(i.Total);
    if (!id || total === undefined) return [];
    const contact = obj(i.Contact);
    const contactId = text(contact.ContactID) || undefined;
    return [
      withEmail(
        {
          organizationId,
          provider: 'xero',
          providerInvoiceId: id,
          invoiceNumber: text(i.InvoiceNumber) || undefined,
          status: text(i.Status) || undefined,
          total,
          amountPaid: num(i.AmountPaid),
          amountDue: num(i.AmountDue),
          currency: text(i.CurrencyCode).toUpperCase(),
          invoiceDate: ledgerDate(i.Date),
          dueDate: ledgerDate(i.DueDate),
          reference: text(i.Reference) || undefined,
          contactId,
          contactName: text(contact.Name) || undefined,
          providerUpdatedAt: ledgerDate(i.UpdatedDateUTC),
        },
        contactId ? emails.get(contactId) : undefined,
      ),
    ];
  });
}

/** GET /Contacts → ContactID → EmailAddress. */
export function xeroContactEmails(contacts: unknown[]): Map<string, string> {
  return new Map(arr(contacts).flatMap((c) => (text(c.ContactID) && text(c.EmailAddress) ? [[text(c.ContactID), text(c.EmailAddress)] as [string, string]] : [])));
}

// ---- Zoho Books (books/v3) ----------------------------------------------------------------------------------------

/**
 * GET /customerpayments (list) — and, for a payment applied to several invoices, its detail (GET /customerpayments/{id},
 * whose `invoices` carry each invoice's `amount_applied`). Amounts are taken in the organization's base currency
 * (`bcy_amount`, documented on the list) unless the payment names its own currency.
 */
export function normalizeZohoBooksPayments(
  organizationId: string,
  payments: unknown[],
  opts: { baseCurrency?: string; emails?: Map<string, string>; details?: Map<string, Doc> } = {},
): AccountingPaymentRecord[] {
  const out: AccountingPaymentRecord[] = [];
  for (const p of arr(payments)) {
    const id = text(p.payment_id);
    const date = ledgerDate(p.date);
    if (!id || !date) continue;
    const ownCurrency = text(p.currency_code).toUpperCase();
    const currency = ownCurrency || (opts.baseCurrency ?? '').toUpperCase();
    const total = ownCurrency ? num(p.amount) : (num(p.bcy_amount) ?? num(p.amount));
    if (total === undefined) continue;
    const customerId = text(p.customer_id) || undefined;
    const base = {
      organizationId,
      provider: 'zohobooks' as const,
      paymentId: id,
      currency,
      paymentStatus: 'completed' as const,
      paymentDate: date,
      reference: text(p.reference_number) || undefined,
      paymentMethod: text(p.payment_mode) || undefined,
      contactId: customerId,
      contactName: text(p.customer_name) || undefined,
      providerUpdatedAt: ledgerDate(p.last_modified_time),
    };
    const email = text(p.email) || (customerId ? opts.emails?.get(customerId) : undefined);
    const allocations = arr(obj(opts.details?.get(id)).invoices);
    const numbers = text(p.invoice_numbers).split(',').map((s) => s.trim()).filter(Boolean);
    if (allocations.length > 0) {
      for (const a of allocations) {
        const applied = num(a.amount_applied);
        const invoiceNumber = text(a.invoice_number) || undefined;
        if (applied === undefined || applied <= 0) continue;
        out.push(withEmail({ ...base, providerPaymentId: `${id}:${text(a.invoice_id) || invoiceNumber}`, invoiceNumber, providerInvoiceId: text(a.invoice_id) || undefined, amount: cents(applied) }, email));
      }
    } else {
      // One invoice (or none): the whole payment belongs to it. Several without a detail: kept whole, with no invoice
      // number, so it is never credited to the wrong one (it waits in the unmatched queue instead).
      const single = numbers.length === 1 ? numbers[0] : undefined;
      out.push(withEmail({ ...base, providerPaymentId: id, invoiceNumber: single, amount: cents(total) }, email));
    }
  }
  return out;
}

/** GET /invoices → records. */
export function normalizeZohoBooksInvoices(organizationId: string, invoices: unknown[], baseCurrency?: string): AccountingInvoiceRecord[] {
  return arr(invoices).flatMap((i): AccountingInvoiceRecord[] => {
    const id = text(i.invoice_id);
    const total = num(i.total);
    if (!id || total === undefined) return [];
    const balance = num(i.balance);
    return [
      withEmail(
        {
          organizationId,
          provider: 'zohobooks',
          providerInvoiceId: id,
          invoiceNumber: text(i.invoice_number) || undefined,
          status: text(i.status) || undefined,
          total,
          amountDue: balance,
          amountPaid: balance !== undefined ? Math.round((total - balance) * 100) / 100 : undefined,
          currency: (text(i.currency_code) || baseCurrency || '').toUpperCase(),
          invoiceDate: ledgerDate(i.date),
          dueDate: ledgerDate(i.due_date),
          reference: text(i.reference_number) || undefined,
          contactId: text(i.customer_id) || undefined,
          contactName: text(i.customer_name) || undefined,
          providerUpdatedAt: ledgerDate(i.last_modified_time),
        },
        text(i.email) || undefined,
      ),
    ];
  });
}

/** GET /contacts → contact_id → email. */
export function zohoBooksContactEmails(contacts: unknown[]): Map<string, string> {
  return new Map(arr(contacts).flatMap((c) => (text(c.contact_id) && text(c.email) ? [[text(c.contact_id), text(c.email)] as [string, string]] : [])));
}

// ---- MYOB AccountRight (/{companyFile}) ---------------------------------------------------------------------------

/** GET /Sale/CustomerPayment → one record per invoice the payment was applied to. */
export function normalizeMyobPayments(organizationId: string, payments: unknown[], opts: { baseCurrency?: string; emails?: Map<string, string> } = {}): AccountingPaymentRecord[] {
  const out: AccountingPaymentRecord[] = [];
  for (const p of arr(payments)) {
    const id = text(p.UID);
    const date = ledgerDate(p.Date);
    if (!id || !date) continue;
    const customer = obj(p.Customer);
    const contactId = text(customer.UID) || undefined;
    const currency = (text(obj(p.ForeignCurrency).Code) || opts.baseCurrency || '').toUpperCase();
    const base = {
      organizationId,
      provider: 'myob' as const,
      paymentId: id,
      currency,
      paymentStatus: 'completed' as const,
      paymentDate: date,
      reference: text(p.ReceiptNumber) || text(p.Memo) || undefined,
      paymentMethod: text(p.PaymentMethod) || undefined,
      contactId,
      contactName: text(customer.Name) || undefined,
      providerUpdatedAt: ledgerDate(p.LastModified),
    };
    const email = contactId ? opts.emails?.get(contactId) : undefined;
    const invoices = arr(p.Invoices);
    if (invoices.length === 0) {
      const amount = num(p.AmountReceived);
      if (amount !== undefined) out.push(withEmail({ ...base, providerPaymentId: id, amount: cents(amount) }, email));
      continue;
    }
    for (const inv of invoices) {
      const applied = num(inv.AmountApplied);
      if (applied === undefined || applied <= 0) continue;
      const invoiceNumber = text(inv.Number) || undefined;
      out.push(withEmail({ ...base, providerPaymentId: `${id}:${text(inv.UID) || invoiceNumber}`, invoiceNumber, providerInvoiceId: text(inv.UID) || undefined, amount: cents(applied) }, email));
    }
  }
  return out;
}

/** GET /Sale/Invoice → records. */
export function normalizeMyobInvoices(organizationId: string, invoices: unknown[], opts: { baseCurrency?: string; emails?: Map<string, string> } = {}): AccountingInvoiceRecord[] {
  return arr(invoices).flatMap((i): AccountingInvoiceRecord[] => {
    const id = text(i.UID);
    const total = num(i.TotalAmount);
    if (!id || total === undefined) return [];
    const customer = obj(i.Customer);
    const contactId = text(customer.UID) || undefined;
    const due = num(i.BalanceDueAmount);
    return [
      withEmail(
        {
          organizationId,
          provider: 'myob',
          providerInvoiceId: id,
          invoiceNumber: text(i.Number) || undefined,
          status: text(i.Status) || undefined,
          total,
          amountDue: due,
          amountPaid: due !== undefined ? Math.round((total - due) * 100) / 100 : undefined,
          currency: (text(obj(i.ForeignCurrency).Code) || opts.baseCurrency || '').toUpperCase(),
          invoiceDate: ledgerDate(i.Date),
          dueDate: ledgerDate(obj(i.Terms).DueDate),
          reference: text(i.CustomerPurchaseOrderNumber) || undefined,
          contactId,
          contactName: text(customer.Name) || undefined,
          providerUpdatedAt: ledgerDate(i.LastModified),
        },
        contactId ? opts.emails?.get(contactId) : undefined,
      ),
    ];
  });
}

/** GET /Contact/Customer → UID → first address email. */
export function myobContactEmails(customers: unknown[]): Map<string, string> {
  return new Map(
    arr(customers).flatMap((c) => {
      const email = arr(c.Addresses).map((a) => text(a.Email)).find(Boolean);
      return text(c.UID) && email ? [[text(c.UID), email] as [string, string]] : [];
    }),
  );
}

// ---- cross-provider duplicates ------------------------------------------------------------------------------------

const DAY = 86_400_000;

interface DedupablePayment {
  id: string;
  provider: string;
  amount: number;
  refundedAmount: number;
  currency: string;
  status: string;
  date: Date;
  transactionReference?: string;
  orderReference?: string;
  details?: { referenceId?: string; receiptNumber?: string; orderId?: string };
}

const SETTLED = new Set(['completed', 'partially_refunded', 'refunded']);

/**
 * A ledger (Xero/Zoho Books/MYOB) usually RECORDS the very money a gateway (Square) took: the bookkeeper marks the
 * invoice paid when the card payment lands. Both are real records of ONE payment, so the ledger copy is dropped from
 * the calculation (and reported, so it can be shown as a duplicate, never hidden).
 *
 * A ledger payment is the same money as a gateway payment when they share an exact identifier (the ledger reference
 * names the gateway payment/receipt/order id), or — for the same customer — the same currency and amount within two
 * days. Gateway payments are never dropped, and two ledger payments are never compared to each other here (each
 * ledger's own ids already make its records unique).
 */
export function dropLedgerDuplicates<T extends DedupablePayment>(payments: T[]): { kept: T[]; duplicates: { payment: T; duplicateOf: T }[] } {
  const ledger = payments.filter((p) => isAccountingProvider(p.provider));
  if (ledger.length === 0) return { kept: payments, duplicates: [] };
  const gateway = payments.filter((p) => !isAccountingProvider(p.provider) && SETTLED.has(p.status));
  const keys = (p: DedupablePayment) => [p.id, p.transactionReference, p.orderReference, p.details?.referenceId, p.details?.receiptNumber, p.details?.orderId].map((v) => (v ?? '').trim().toLowerCase()).filter((v) => v.length >= 4);
  const used = new Set<string>();
  const duplicates: { payment: T; duplicateOf: T }[] = [];
  for (const l of ledger) {
    if (!SETTLED.has(l.status)) continue;
    const lk = new Set(keys(l));
    const net = (p: DedupablePayment) => Math.max(p.amount - p.refundedAmount, 0);
    const twin =
      gateway.find((g) => !used.has(g.id) && keys(g).some((k) => lk.has(k))) ??
      gateway.find((g) => !used.has(g.id) && g.currency.toUpperCase() === l.currency.toUpperCase() && (net(g) === l.amount || g.amount === l.amount) && Math.abs(g.date.getTime() - l.date.getTime()) <= 2 * DAY);
    if (twin) {
      used.add(twin.id);
      duplicates.push({ payment: l, duplicateOf: twin });
    }
  }
  const dropped = new Set(duplicates.map((d) => d.payment));
  // The ledger copy often says WHICH invoice the money paid (the bookkeeper applied it), while the gateway payment
  // carries no document reference. The gateway payment then takes the ledger's invoice reference, so the one counted
  // payment still links to its document — otherwise dropping the copy would drop the link too.
  const adopted = new Map(duplicates.filter((d) => !d.duplicateOf.transactionReference && d.payment.transactionReference).map((d) => [d.duplicateOf, d.payment.transactionReference!]));
  return { kept: payments.filter((p) => !dropped.has(p)).map((p) => (adopted.has(p) ? { ...p, transactionReference: adopted.get(p) } : p)), duplicates };
}
