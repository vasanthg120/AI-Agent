import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectConnection } from '@nestjs/mongoose';
import { createHash, randomUUID } from 'crypto';
import { Parser } from 'json2csv';
import { Connection } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ReservationService } from '../billing/reservation.service';
import { heuristicBusinessName } from '../crm/customer-grouping.util';
import { DataSourcesService, currencyOf } from '../data-sources/data-sources.service';
import { CRM_PROVIDERS } from '../data-sources/provider-catalog';
import { SyncWindow, windowOpensLabel, windowSchedule } from '../data-sources/sync-window';
import { PANTHERAS_POS, PANTHERAS_POS_LABEL, PANTHERAS_POS_SYNC_STATE } from '../pantheras-pos/pantheras-pos-payments';
import { PantherasPosSyncService } from '../pantheras-pos/pantheras-pos-sync.service';
import { SquareReconciliationService } from '../square/square-reconciliation.service';
import { UsersService } from '../users/users.service';
import {
  AddCustomerContactDto,
  type AddressType,
  CreateCustomerAddressDto,
  CreateCustomerDto,
  type CustomerType,
  UpdateCustomerDto,
} from './dto/customer-profile.dto';
import { buildCustomerDocuments, CustomerDocument, DocumentCharge, DocumentParty, Journey } from './customer-documents';
import { CustomerMailService, EmailSummary } from './customer-mail.service';
import { emailReplySpeeds, emailTimelineEvents, followUpTimelineEvents, TimelineEvent } from './customer-timeline';
import { ENQUIRY_PROVIDERS, NamedValue, normalizeEnquiry } from './enquiry-normalizers';
import { SquarePaymentDetails } from '../square/square-payment-details';
import { PaymentEvents } from '../common/payments/payment-events';
import { QuotePaymentSource, QuotePaymentSummary, RecordedPaymentInput, summarizeQuotePayment } from './quote-payment-status';
import { readCrmPaymentReport } from './crm-payment-report';
import { loadNormalizedPayments } from './payment-sources';
import { dropLedgerDuplicates, isAccountingProvider } from './accounting-payments';
import { clusterCustomers, companyKey, emailKey, MatchIdentity, phoneKey } from './customer-matching';
import {
  buildCustomerProfile,
  CustomerProfile,
  CustomerSummary,
  InvoiceLine,
  OrderComparison,
  OrderRecord,
  ProfileContact,
  ProfileDeal,
  ProfileEnquiry,
  ProfileFollowUp,
  ProfileInvoice,
  ProfilePayment,
  ProfileQuotation,
  QuoteLine,
  STAGE_OPTIONS,
  STAGE_TITLE,
  StageKey,
  StageOverride,
  StageTone,
} from './customer-profile.builder';

const CACHE_TTL_MS = 60_000;
const MAX_RECORDS = 20_000;
const MESSAGE_PREVIEW = 180;
const TIMELINE_LIMIT = 80;
// HaiVE's own workspace is a data source too, but not a connected CRM — it is offered only when it holds customers.
const BUILT_IN_PROVIDER = 'haive_native';
// What the team attaches to a customer — comments, tasks, files (customer-workspace.service.ts writes them).
// Each is stored against the customer's identity keys, never against one CRM record.
export const NOTES_COLLECTION = 'customer_notes';
export const TASKS_COLLECTION = 'customer_tasks';
export const FILES_BUCKET = 'customer_files';
/** Statuses the team set by hand: one record per customer, a status per step, and who changed what. */
export const STATUSES_COLLECTION = 'customer_statuses';
/** Phase 3 — the team's own edits on top of the computed view: archived,
 * the assigned rep, name/email/phone corrections, and contacts added by
 * hand. Same one-record-per-customer, customerKeys-consolidated shape as
 * STATUSES_COLLECTION (see setStatus's own comment) — "customer" has no
 * other persisted document to write these onto. */
export const PROFILES_COLLECTION = 'customer_profiles';
/** Jobs: quotations the team decided to produce (customer-jobs.service.ts writes them). */
export const JOBS_COLLECTION = 'customer_jobs';
const WORKSPACE_EVENT_LIMIT = 100;
const EMAIL_LIST_LIMIT = 60;
const PEOPLE_LIMIT = 10;

type Doc = Record<string, any>;

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
const lower = (value: unknown): string => text(value).toLowerCase();
const amount = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0);
// Unlike amount() above, a missing or non-numeric value stays undefined here
// rather than becoming 0 — 0% markup/discount is a real, meaningful value
// distinct from "not set" (minimumMarkupPct/salesDiscountPct).
const numberOrUndefined = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const asDate = (value: unknown): Date | undefined => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
};
const time = (date?: Date) => date?.getTime() ?? 0;

export interface CustomerSource {
  id: string;
  label: string;
  /** Customers with at least one record from this source. */
  customers: number;
  connected: boolean;
  /** Whether "Sync now" can pull from it. */
  canSync: boolean;
  lastSyncAt?: Date;
  /** Why the last sync failed, when it did — the table then shows the last successful one. */
  lastError?: string;
  /** Set only for a source with a provider-enforced read window (Hoops: once
   * a night, after 7:00pm AEST/AEDT) — lets "Sync now" explain itself (or
   * disable) proactively instead of only after a click, same as the
   * Settings -> Data Sources page's own CrmManageModal already does. */
  schedule?: { windowLabel: string; nextRunAt: Date; canSyncNow: boolean; reason?: string };
}

/** A customer the Dialer can call: who they are, their numbers as written, and the deal a call is for. */
export interface CallableCustomer {
  id: string;
  name: string;
  company?: string;
  // Each number once, as the CRM has it ("+61 402 779 906"), with whose it is.
  phones: { number: string; label?: string }[];
  // Their most recent open deal (else most recent deal), so the call's report gets that context.
  deal?: { id: string; name?: string };
}

/** One quotation of a customer, as Customer Growth reads it (growthBasis). */
export interface GrowthQuoteRecord {
  id: string;
  number?: string;
  name?: string;
  date?: Date;
  amount: number;
  state: 'draft' | 'sent' | 'accepted' | 'rejected';
  expiresAt?: Date;
  /** The CRM's tax lines (synced) — the same figures the Sales reports split tax by. */
  taxLines: number[];
  /** A native quotation's own tax figure. */
  taxAmount: number;
  ownerUserId?: string;
  /** Native quotations only; synced quotations carry none. */
  items: { productId?: string; description: string; quantity: number; unitPrice: number; discount: number; taxRate: number; lineSubtotal: number; lineTotal: number }[];
}

/** One customer with what Customer Growth works from (growthBasis). */
export interface GrowthCustomerBasis {
  id: string;
  name: string;
  company?: string;
  keys: string[];
  archived: boolean;
  repUserId?: string;
  repName?: string;
  currency: string;
  minimumMarkupPct?: number;
  salesDiscountPct?: number;
  orders: OrderRecord[];
  payment: CustomerSummary['payment'];
  quotes: GrowthQuoteRecord[];
  invoices: { id: string; number?: string; date?: Date; value: number; cost?: number; quotationId?: string }[];
}

export interface CustomerRow extends CustomerSummary {
  id: string;
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  /** The connected systems this customer's records came from. */
  sources: string[];
  /** The jobs made from their quotations, newest first. */
  jobs: { id: string; number: string }[];
  /** The saved AI summary, when one was written and nothing has changed since. */
  aiSummary?: string;
  /** Everyone their records name, newest first, including manual ones — the detail's own `people.length` (Phase 3's "Contacts" column needs the count on every row, not just the detail). */
  contactsCount: number;
  /** Set by hand (Phase 3) — archived customers are left out of the default list. */
  archived: boolean;
  /** Set by hand; falls back to the derived quote/deal owner (profile.owner) when unset. */
  repUserId?: string;
  repName?: string;
  /** Hoops-parity Add/Edit Customer fields — set by hand, saved in HaiVE only (customer_profiles), same as repUserId/contacts above. */
  customerType: CustomerType;
  website?: string;
  industryType?: string;
  minimumMarkupPct?: number;
  salesDiscountPct?: number;
  profileNote?: string;
  /** Multiple, typed addresses (billing/shipping/other) — distinct from the single legacy `address` string an enquiry system may have recorded (CustomerDetail.address, unaffected). */
  addresses: CustomerAddress[];
  /** Real payment-gateway transactions (Square today) — deliberately separate from the unrelated existing `payment`/`outstanding` quote-receivables stats above. See GatewayPaymentSummary's own comment. */
  gatewayPaymentSummary: GatewayPaymentSummary;
  /** Every provider/record/CRM report that contributed to this customer's payments (verified ones first) — the Gateway Payment column. */
  paymentSources: QuotePaymentSource[];
}

export interface CustomerAddress {
  id: string;
  type: AddressType;
  address: string;
  addressLine2?: string;
  city?: string;
  state?: string;
}

export interface CustomerAnalysis {
  statusLabel: string;
  summary: string;
  nextAction: string;
  recommendations: string[];
  issues: string[];
  pricingAdvice: string;
  suggestedMessage: string;
  generatedAt: Date;
  // The facts changed since this was written (a new email, a quotation, a payment…).
  stale: boolean;
}

/** Somebody the customer's records name, with how to reach them. */
export interface CustomerPerson {
  name?: string;
  email?: string;
  phone?: string;
  /** Set only for a contact added by hand (Phase 3) — never for one derived from a CRM record. */
  role?: string;
  manual?: boolean;
  /** The id to remove it by (customer-profile.dto.ts's AddCustomerContactDto) — manual contacts only. */
  id?: string;
}

/** One email exchanged with the customer, for the panel's list. */
export interface CustomerEmail {
  id: string;
  direction: 'received' | 'sent';
  at: Date;
  subject: string;
  /** A received email nobody has answered yet. */
  needsReply: boolean;
  /** The mailbox's own thread id, when it recorded one (follow-ups are counted per thread — customer-lifecycle.ts). */
  conversationId?: string;
  preview?: string;
  /** Received: the AI's reading of it. */
  aiSummary?: string;
  intent?: string;
  sentiment?: string;
  mailbox?: string;
}

export interface CustomerFollowUp {
  title: string;
  dueDate: Date;
  status: 'pending' | 'done' | 'dismissed';
  /** Still to do, and its day has come or passed. */
  due: boolean;
}

/**
 * A follow-up step as Hoops itself records it. Hoops' Extended API exposes
 * only the transaction's current `status` word (e.g. "FOLLOW UP 2") — no
 * per-follow-up dates, notes or history — so that is all this carries; nothing
 * else is invented. One entry per open Hoops quote, derived fresh from the last
 * sync (so a repeated sync can never duplicate it, and a change in Hoops
 * replaces it).
 */
export interface CrmFollowUp {
  source: 'hoops';
  /** Hoops' own wording, e.g. "FOLLOW UP 2". */
  step: string;
  /** The N of "Follow up N", when the step is numbered. */
  number?: number;
  dealId: string;
  dealName?: string;
  quoteNumber?: string;
  /** When Hoops' record last changed, as last synced — not a follow-up date. */
  lastActivityAt?: Date;
}

export interface CustomerDetail extends CustomerRow {
  /** Follow-up steps recorded in Hoops CRM (separate from `followUps`, which are Haive's own email/task reminders). */
  crmFollowUps: CrmFollowUp[];
  /** Payment status of each quotation (keyed by quotation id) — the single source every screen reads. */
  quotePayments: Record<string, QuotePaymentSummary>;
  /** Everyone their records name, newest first. */
  people: CustomerPerson[];
  /** Their address, when the enquiry system recorded one. */
  address?: string;
  /** What each of the six statuses can be set to by hand. */
  statusOptions: StatusOptions;
  /** What they asked for most recently, in their words. */
  inquiry: { receivedAt?: Date; fields: NamedValue[]; form?: string; channel?: string; location?: string; source: string } | null;
  quotations: QuoteLine[];
  invoiceList: InvoiceLine[];
  /** Inquiry → deal → quotation → invoice → payment, one chain per piece of business, newest first. */
  journeys: Journey[];
  /** Every quotation and invoice in full, each with what it is connected to. */
  documents: CustomerDocument[];
  emails: CustomerEmail[];
  followUps: CustomerFollowUp[];
  comparison: OrderComparison | null;
  gaps: string[];
  timeline: TimelineEvent[];
  customerRepliesInDays: number | null;
  weReplyInHours: number | null;
  analysis: CustomerAnalysis | null;
  /** Every Gateway Payment transaction matched to this customer, newest first — the detail view's own transaction history (spec's own requirement), distinct from gatewayPaymentSummary's totals. */
  gatewayPayments: GatewayPaymentRecord[];
}

export interface CustomerStats {
  total: number;
  /** Customers with an inquiry no order has closed yet. */
  openInquiries: number;
  existing: number;
  quotePending: number;
  quotePendingValue: number;
  paymentPending: number;
  outstanding: number;
  needsFollowUp: number;
  /** An open inquiry or a quotation awaiting a decision, not lost. */
  open: number;
  /** An open inquiry nobody has emailed or quoted since. */
  notActioned: number;
  /** We wrote; they haven't answered. */
  noReply: number;
  /** Nothing planned to follow up (the Follow-up chip's "No follow-up"). */
  noFollowUp: number;
  /** The Order or Inquiry chip says "Converted". */
  converted: number;
  lost: number;
}

export interface CustomerQuery {
  source?: string;
  /** Only customers with something happening from this moment… */
  from?: string;
  /** …to this one. A plain date ("2026-10-06") means the whole of that day. */
  to?: string;
  view?: string;
  search?: string;
  // The board's filters: each a comma-separated list of the values to keep ("none" = has no such thing).
  owner?: string;
  type?: string;
  quote?: string;
  payment?: string;
  mail?: string;
  channel?: string;
  sort?: string;
  direction?: string;
  page?: number;
  pageSize?: number;
  /** 'true' shows archived customers too — same opt-in convention as every other "show the hidden ones" flag in this app (e.g. Product.isActive). */
  includeArchived?: string;
}

interface Entry {
  id: string;
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  /** Every address this customer has used, for matching mail. */
  emails: string[];
  /**
   * What identifies them whatever row they end up on (their addresses and phone numbers, else the row id):
   * the team's comments, tasks and files are stored against these, so they stay with the customer when a
   * sync changes or merges the row.
   */
  keys: string[];
  /** Their records, newest first — for the panel's documents and connections. */
  records: Piece[];
  enquiries: ProfileEnquiry[];
  deals: ProfileDeal[];
  payments: ProfilePayment[];
  people: CustomerPerson[];
  address?: string;
  /** The jobs made from their quotations, newest first. */
  jobs: { id: string; number: string; quotationId: string; done: boolean }[];
  sourceIds: string[];
  profile: CustomerProfile;
  /** When anything happened with them: every inquiry, deal, quotation, invoice, payment and email (epoch ms). */
  activityAt: number[];
  inquiry: CustomerDetail['inquiry'];
  haystack: string;
  factsHash: string;
  aiSummary?: string;
  archived: boolean;
  repUserId?: string;
  repName?: string;
  customerType: CustomerType;
  website?: string;
  industryType?: string;
  minimumMarkupPct?: number;
  salesDiscountPct?: number;
  profileNote?: string;
  addresses: CustomerAddress[];
  gatewayPayments: GatewayPaymentRecord[];
  gatewayPaymentSummary: GatewayPaymentSummary;
  crmFollowUps: CrmFollowUp[];
  quotePayments: Record<string, QuotePaymentSummary>;
  paymentSources: QuotePaymentSource[];
}

// A real payment-gateway transaction (Square today) matched to this
// customer — deliberately separate from ProfilePayment above (quote
// receivables, an unrelated concept — see square-payment-transaction.
// schema.ts's own comment on the naming collision this avoids). Surfaced
// to the frontend as "Gateway Payments" everywhere, never bare "Payments".
export interface GatewayPaymentRecord {
  id: string;
  provider: string;
  amount: number;
  currency: string;
  status: 'pending' | 'processing' | 'authorized' | 'completed' | 'failed' | 'cancelled' | 'partially_refunded' | 'refunded' | 'disputed';
  date: Date;
  refundedAmount: number;
  /** How the payment was taken (Square's source_type — e.g. "CARD", "CASH", "WALLET"), when the provider reports one. */
  paymentMethodType?: string;
  /** The provider's order id for this payment, when there is one. */
  orderReference?: string;
  /** The caller-supplied reference_id for this payment (e.g. an invoice/quote number), when there is one. */
  transactionReference?: string;
  /** Sanitized Square detail block (card brand/last4, fees, receipt…) — only what Square actually sent; absent on rows synced before details were stored. */
  details?: SquarePaymentDetails;
  /** Exact-reference links to this customer's own CRM documents; set only on a customer's detail view, never on unmatched payments. */
  links?: GatewayPaymentLinks;
}

/** How a payment connects to the customer's documents. Only ever an exact match of Square's reference_id to a quote/invoice/job number — never inferred from an amount. */
export interface GatewayPaymentLinks {
  customerName?: string;
  /** CRM sources (e.g. Hoops) this customer is known to. */
  crmSources: string[];
  quote?: { id: string; number?: string };
  invoice?: { id: string; number?: string };
  job?: { id: string; number: string };
}

/** The business identifier a Square Invoice names: its number/title, up to a " - suffix" ("4546 - Surry Hills" → "4546", "INV-0056" → "INV-0056"). Whole-token only; a hyphen with no space around it stays part of the token. */
export function invoiceIdentifier(value: string | undefined): string | undefined {
  // A leading "Quote" label ("Quote 4536", "Quote - 4530 - SURRYHILLS", "Quote #4512") is not part of the identifier.
  const title = (value ?? '').replace(/^\s*quote\s*(?:[#:–—-]\s*|\s)/i, '');
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._/#-]*?)\s*(?:[-–—:|]\s.*)?$/.exec(title);
  return match ? match[1].toLowerCase() : undefined;
}

/** Every identifier a payment itself carries that could name a document: Square's reference_id (stored as transactionReference, or in the details block) and the number/title of the Square Invoice that billed it — exact matches only. */
function paymentReferences(r: Pick<GatewayPaymentRecord, 'transactionReference' | 'details'>): string[] {
  const direct = [r.transactionReference, r.details?.referenceId].map((v) => (v ?? '').trim().toLowerCase());
  const viaInvoice = [r.details?.squareInvoiceNumber, r.details?.squareInvoiceTitle].map(invoiceIdentifier).map((v) => v ?? '');
  return [...new Set([...direct, ...viaInvoice].filter(Boolean))];
}

/** True when `note` names the document number as a whole token (e.g. "Payment for INV-0056"). Only for numbers with a letter in them — a bare "4546" in free text is never trusted. */
function noteNames(note: string | undefined, number: string | undefined): boolean {
  const n = (number ?? '').trim();
  if (!note || n.length < 4 || !/[a-z]/i.test(n)) return false;
  const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(note);
}

/** Links a payment to the customer's quote, invoice and job — only by an identifier the payment itself carries (reference_id, the Square Invoice's number, or a document number written in its note). Never by amount. The quote is resolved from whichever document matched: the quote's own number, an invoice raised from it, or a job converted from it. A number shared by two documents is ambiguous and links to neither. */
export function linkGatewayPayment(
  payment: (Pick<GatewayPaymentRecord, 'transactionReference' | 'details'> & { provider?: string }) | string | undefined,
  docs: { quotes: { id: string; number?: string }[]; invoices: { id: string; number?: string; quotationId?: string }[]; jobs: { id: string; number: string; quotationId: string }[] },
): Pick<GatewayPaymentLinks, 'quote' | 'invoice' | 'job'> {
  const refs = typeof payment === 'string' || payment === undefined ? [(payment ?? '').trim().toLowerCase()].filter(Boolean) : paymentReferences(payment);
  const note = typeof payment === 'object' ? payment.details?.note : undefined;
  if (refs.length === 0 && !note) return {};
  const byRef = (n?: string) => !!n && refs.includes(n.trim().toLowerCase());
  // The POS's reference is always a QUOTATION number (often a bare "102"), so it never names a job or an invoice that
  // happens to carry the same digits; those are reached through the quote instead.
  const quoteOnly = typeof payment === 'object' && payment.provider === PANTHERAS_POS;
  const byDocRef = (n?: string) => !quoteOnly && byRef(n);
  const only = <T,>(rows: T[]): T | undefined => (rows.length === 1 ? rows[0] : undefined);
  const direct = only(docs.quotes.filter((q) => byRef(q.number)));
  const invoice = only(docs.invoices.filter((i) => byDocRef(i.number) || noteNames(note, i.number))) ?? (direct ? docs.invoices.find((i) => i.quotationId === direct.id) : undefined);
  const job = only(docs.jobs.filter((j) => byDocRef(j.number) || noteNames(note, j.number))) ?? (direct ? docs.jobs.find((j) => j.quotationId === direct.id) : undefined);
  const quoteOf = (id?: string) => (id ? docs.quotes.find((q) => q.id === id) : undefined);
  const quote = direct ?? quoteOf(invoice?.quotationId) ?? quoteOf(job?.quotationId);
  // An invoice raised from the resolved quote belongs to it too, even when the payment only named the quote's job.
  const invoiceOut = invoice ?? (quote ? docs.invoices.find((i) => i.quotationId === quote.id) : undefined);
  return { ...(quote ? { quote: { id: quote.id, number: quote.number } } : {}), ...(invoiceOut ? { invoice: { id: invoiceOut.id, number: invoiceOut.number } } : {}), ...(job ? { job: { id: job.id, number: job.number } } : {}) };
}

/** Payment systems (Square, Pantheras POS): they settle customers' payments, but aren't where customers come from — the
 * Customers page lists only CRMs as a customer's sources (its dropdown, a row's source tags, the customer panel). Their
 * payments still show, in the Gateway Payment column, and they keep syncing. */
const PAYMENT_ONLY_PROVIDERS = new Set(['square', PANTHERAS_POS]);
const isCustomerSource = (s: { provider?: string }) => !PAYMENT_ONLY_PROVIDERS.has(s.provider ?? '');

/** Display names for known providers; an unknown provider keeps its recorded name. */
export const GATEWAY_PROVIDER_LABEL: Record<string, string> = { square: 'Square', stripe: 'Stripe', [PANTHERAS_POS]: PANTHERAS_POS_LABEL, xero: 'Xero', zohobooks: 'Zoho Books', myob: 'MYOB' };

/** The money a customer's gateway payments settle against ONE invoice: only transactions whose reference is exactly that invoice's number, in the invoice's currency, net of refunds. Never inferred from an amount. Minor units in, major units out. */
export function gatewayPaidOnInvoice(invoiceNumber: string | undefined, invoiceCurrency: string, payments: GatewayPaymentRecord[]): number {
  const key = (invoiceNumber ?? '').trim().toLowerCase();
  if (!key) return 0;
  const cents = payments
    .filter((r) => r.currency.toUpperCase() === invoiceCurrency.toUpperCase())
    .filter((r) => r.status === 'completed' || r.status === 'partially_refunded' || r.status === 'refunded')
    .filter((r) => paymentReferences(r).includes(key))
    .reduce((sum, r) => sum + Math.max(r.amount - r.refundedAmount, 0), 0);
  return cents / 100;
}

/** The money a customer's gateway payments settle against ONE invoice: only transactions linked to that invoice (see linkGatewayPayment — an identifier the payment carries, never an amount), in the invoice's currency, net of refunds. Multiple payments add up; each payment id counts once. Minor units in, major units out. */
export function gatewayPaidOnLinkedInvoice(invoiceId: string, invoiceCurrency: string, payments: GatewayPaymentRecord[]): number {
  const seen = new Set<string>();
  const cents = payments
    .filter((r) => r.links?.invoice?.id === invoiceId)
    .filter((r) => r.currency.toUpperCase() === invoiceCurrency.toUpperCase())
    .filter((r) => r.status === 'completed' || r.status === 'partially_refunded' || r.status === 'refunded')
    .filter((r) => (seen.has(r.id) ? false : !!seen.add(r.id)))
    .reduce((sum, r) => sum + Math.max(r.amount - r.refundedAmount, 0), 0);
  return cents / 100;
}

const FOLLOW_UP_STEP = /^\s*follow[\s_-]*up(?:\s*#?\s*(\d+))?\s*$/i;

/** Reads a Hoops transaction status as a follow-up step; null when it isn't one. */
export function crmFollowUpStep(status: unknown): { step: string; number?: number } | null {
  const step = typeof status === 'string' ? status.trim() : '';
  const match = FOLLOW_UP_STEP.exec(step);
  return match ? { step, number: match[1] ? Number(match[1]) : undefined } : null;
}

/** What a CRM's own invoice says has been paid on this sale: Hoops keeps the transaction's latest invoice with its
 * `totalAmount` and outstanding `balance` (python-agent hoops.py transaction_detail → deal.sourceData.invoice). Paid =
 * total − balance. A report only (never proof); undefined when the CRM holds no invoice with both figures. */
export function crmInvoiceStatedPaid(deal: Record<string, any> | undefined): number | undefined {
  const invoice = deal?.sourceData?.invoice;
  if (!invoice || typeof invoice !== 'object') return undefined;
  const total = Number(invoice.totalAmount);
  const balance = Number(invoice.balance);
  if (invoice.totalAmount == null || invoice.balance == null || !Number.isFinite(total) || !Number.isFinite(balance) || total <= 0) return undefined;
  return Math.round(Math.min(Math.max(total - balance, 0), total) * 100) / 100;
}

/** Every CRM text that talks about this quote's payment: the quote's own payment/status labels, the deal's Hoops status
 * word, and any payment-looking string field the CRM synced (found by name, never by a hardcoded provider field). A report only. */
export function crmPaymentTexts(quote: Record<string, any> | undefined, deal: Record<string, any> | undefined): string[] {
  const out: unknown[] = [quote?.paymentStatus, quote?.paymentInvoiceStatus, quote?.quoteStatus, deal?.sourceData?.status];
  for (const bag of [deal?.sourceData, deal?.sourceData?.summary]) {
    if (!bag || typeof bag !== 'object') continue;
    for (const [key, value] of Object.entries(bag as Record<string, unknown>)) if (typeof value === 'string' && /pay|paid|remit|gateway/i.test(key)) out.push(value);
  }
  return out.filter((v): v is string => typeof v === 'string');
}

/** Where a customer's money came from, for the Gateway Payment column: every provider/record/CRM report that contributed
 * to any quote, plus providers whose payments are on file but not yet tied to a quote. Verified sources first. */
export function customerPaymentSources(quotePayments: Record<string, QuotePaymentSummary>, providers: string[]): QuotePaymentSource[] {
  const out: QuotePaymentSource[] = [];
  const add = (name: string, verified: boolean) => {
    const found = out.find((s) => s.name === name);
    if (found) found.verified = found.verified || verified;
    else out.push({ name, verified });
  };
  for (const summary of Object.values(quotePayments)) for (const src of summary.sources) add(src.name, src.verified);
  for (const name of providers) add(name, true);
  return out.sort((a, b) => Number(b.verified) - Number(a.verified));
}

export interface GatewayPaymentSummary {
  /** Distinct provider display names behind the payments, e.g. ["Square"] — the source, never a status. */
  providers: string[];
  totalPaid: number;
  totalRefunded: number;
  netPaid: number;
  currency: string;
  transactionCount: number;
  lastPaymentAt?: Date;
  /** Paid/refunded/net per currency — currencies are never added together. totalPaid/netPaid above cover only the newest payment's currency. */
  currencyTotals: { currency: string; totalPaid: number; totalRefunded: number; netPaid: number; count: number }[];
  // Counted separately from `status` below — never folded into "paid",
  // since a dispute can be open against an otherwise-completed payment.
  disputedCount: number;
  // 'unpaid' when there are no completed/refunded transactions at all and no
  // transaction is still in flight either — distinct from 'pending' (there's
  // an authorized/processing/pending attempt that hasn't resolved yet, so
  // this customer must never read as a dead end) and from 'failed_only'
  // (every transaction that DID resolve failed or was cancelled, and none
  // are still in flight).
  status: 'unpaid' | 'pending' | 'partially_paid' | 'paid' | 'refunded' | 'failed_only';
}

function emptyGatewayPaymentSummary(currency: string): GatewayPaymentSummary {
  return { providers: [], currencyTotals: [], totalPaid: 0, totalRefunded: 0, netPaid: 0, currency, transactionCount: 0, disputedCount: 0, status: 'unpaid' };
}

// Always recomputed fresh from the source rows — never incremented — the
// same "duplicate events must not increase totals twice" rule quote-
// payments.service.ts's recomputePaidAmount already follows for quote
// payments. A pending/authorized/failed/cancelled transaction never counts
// as paid revenue; a refund (full or partial) reduces net paid; disputed
// transactions are counted separately, never folded into "paid".
export function computeGatewayPaymentSummary(records: GatewayPaymentRecord[]): GatewayPaymentSummary {
  if (records.length === 0) return emptyGatewayPaymentSummary('USD');
  // One merchant account normally means one currency, but never assumed:
  // if this customer's payments actually span more than one (a changed
  // Square location/currency, a sandbox/production mix), the summary's
  // money totals cover only the NEWEST payment's currency — two different
  // currencies must never be added together as though they were one.
  // transactionCount/disputedCount still cover every record (never
  // hidden); only the monetary fields and status are currency-scoped.
  const newest = records.reduce((latest, r) => (r.date > latest.date ? r : latest), records[0]);
  const currency = newest.currency;
  const inCurrency = (r: GatewayPaymentRecord) => r.currency === currency;
  const countsAsRevenue = (r: GatewayPaymentRecord) => inCurrency(r) && (r.status === 'completed' || r.status === 'partially_refunded' || r.status === 'refunded');
  const revenueRecords = records.filter(countsAsRevenue);
  const totalPaid = revenueRecords.reduce((sum, r) => sum + r.amount, 0);
  const totalRefunded = revenueRecords.reduce((sum, r) => sum + r.refundedAmount, 0);
  const netPaid = totalPaid - totalRefunded;
  const lastPaymentAt = revenueRecords.length ? revenueRecords.reduce((latest, r) => (r.date > latest ? r.date : latest), revenueRecords[0].date) : undefined;
  const disputedCount = records.filter((r) => r.status === 'disputed').length;
  // A payment still working its way through Square (pending/authorized/
  // processing) must never read as "failed" just because nothing has
  // settled yet — only when every non-revenue transaction has actually
  // resolved (failed/cancelled) does 'failed_only' apply.
  const stillInFlight = records.some((r) => inCurrency(r) && (r.status === 'pending' || r.status === 'authorized' || r.status === 'processing'));
  const status: GatewayPaymentSummary['status'] =
    revenueRecords.length === 0
      ? stillInFlight
        ? 'pending'
        : 'failed_only'
      : netPaid <= 0
        ? 'refunded'
        : totalRefunded > 0
          ? 'partially_paid'
          : 'paid';
  const providers = [...new Set(records.map((r) => GATEWAY_PROVIDER_LABEL[r.provider.toLowerCase()] ?? r.provider))];
  const byCurrency = new Map<string, { currency: string; totalPaid: number; totalRefunded: number; netPaid: number; count: number }>();
  for (const r of records) {
    const row = byCurrency.get(r.currency) ?? { currency: r.currency, totalPaid: 0, totalRefunded: 0, netPaid: 0, count: 0 };
    row.count += 1;
    if (r.status === 'completed' || r.status === 'partially_refunded' || r.status === 'refunded') {
      row.totalPaid += r.amount;
      row.totalRefunded += r.refundedAmount;
      row.netPaid = row.totalPaid - row.totalRefunded;
    }
    byCurrency.set(r.currency, row);
  }
  return { providers, currencyTotals: [...byCurrency.values()], totalPaid, totalRefunded, netPaid, currency, transactionCount: records.length, lastPaymentAt, disputedCount, status };
}

interface Directory {
  /** Payments read from every registered source, and how many carry a provider invoice — for the reconciliation report. */
  paymentsScanned: number;
  paymentsWithInvoice: number;
  currency: string;
  sources: {
    id: string;
    label: string;
    provider: string;
    active: boolean;
    canSync: boolean;
    lastSyncAt?: Date;
    lastError?: string;
    schedule?: { windowLabel: string; nextRunAt: Date; canSyncNow: boolean; reason?: string };
  }[];
  entries: Entry[];
  /** Square (etc.) transactions stored but matched to nobody — see the loop that builds this list for why. */
  unmatchedGatewayPayments: GatewayPaymentRecord[];
}

// One record of one system, with whatever it says about who the customer is.
interface Piece {
  kind: 'enquiry' | 'deal' | 'quote' | 'invoice' | 'contact';
  identity: MatchIdentity;
  links: number[];
  sourceId?: string;
  date?: Date;
  doc: Doc;
}

/** Who the CRM sync records as the author of an invoice it drafted itself (python-agent crm_mongo_sync.py). */
export const CRM_SYNC_AUTHOR = 'system:crm-sync';

/**
 * The orders as Customer Growth dates them (read only by growthBasis()). The CRM sync drafts an invoice for
 * every approved quotation it imports and dates it the moment it drafted it, so a whole history imported at
 * once would read as all bought that week. Such an order is dated by its quotation's own date — when the
 * CRM says it was raised — instead. An invoice made in HaiVE keeps its own date; nothing is changed when
 * the quotation has no date. The Customers page's own orders are left as they are.
 */
export function datedForGrowth(orders: OrderRecord[], records: Pick<Piece, 'kind' | 'date' | 'doc'>[]): OrderRecord[] {
  const syncDrafted = new Set(records.filter((r) => r.kind === 'invoice' && text(r.doc.createdBy) === CRM_SYNC_AUTHOR).map((r) => r.doc._id.toString()));
  if (syncDrafted.size === 0) return orders;
  const quoteDates = new Map(records.filter((r) => r.kind === 'quote' && r.date).map((r) => [r.doc._id.toString(), r.date!]));
  return orders.map((o) => {
    if (!o.invoiceId || !syncDrafted.has(o.invoiceId) || !o.quotationId) return o;
    const raised = quoteDates.get(o.quotationId);
    return raised ? { ...o, date: raised } : o;
  });
}

const VIEWS: Record<string, (p: CustomerProfile) => boolean> = {
  all: () => true,
  open_inquiry: (p) => p.inquiries.open,
  new: (p) => p.type === 'new',
  // Everyone who has ordered — returning customers included; "returning" is the ones who came back.
  existing: (p) => p.type !== 'new',
  returning: (p) => p.type === 'returning',
  quote_pending: (p) => p.flags.includes('quote_pending'),
  payment_pending: (p) => p.flags.includes('payment_pending') || p.flags.includes('payment_overdue'),
  payment_overdue: (p) => p.flags.includes('payment_overdue'),
  follow_up: (p) => p.flags.includes('reply_needed') || p.flags.includes('follow_up_required'),
  // What the board's chips say "Converted": the Order chip (ordered, nothing open since) or the Inquiry chip (it became an order).
  converted: (p) => stageStatus(p, 'order') === 'converted' || stageStatus(p, 'inquiry') === 'converted',
  not_converted: (p) => p.orders.count === 0,
  // Something still under way: an open inquiry, or a quotation awaiting a decision — and not lost.
  open: (p) => (p.inquiries.open || p.flags.includes('quote_pending')) && !isLost(p),
  // An open inquiry nobody has done anything about: no email, no quotation, no status set by hand.
  not_actioned: (p) => p.inquiries.open && !p.inquiries.actioned,
  // We wrote and they haven't answered (the Email chip's "No reply yet").
  no_reply: (p) => stageStatus(p, 'email') === 'follow_up',
  // The Follow-up chip says "No follow-up": nothing planned (no follow-up, no email reminder) and not marked "not needed".
  no_follow_up: (p) => stageStatus(p, 'followUp') === 'none',
  lost: (p) => isLost(p),
  active: (p) => p.active,
  inactive: (p) => !p.active,
};

// The board's filters: what each one reads off a customer. "none" stands for having no such thing.
const NONE = 'none';
const stageStatus = (p: CustomerProfile, key: StageKey) => p.stages.find((s) => s.key === key)?.status ?? NONE;
/**
 * No order, and the CRM says lost (every deal lost, every decided quotation rejected, nothing asked since) — or the
 * team said so by hand: the inquiry "Not interested", or the quotation "Rejected" with no inquiry still open.
 */
const isLost = (p: CustomerProfile) =>
  p.orders.count === 0 &&
  (p.crm.status === 'lost' || stageStatus(p, 'inquiry') === 'not_interested' || (stageStatus(p, 'quote') === 'rejected' && !p.inquiries.open));

/** What each status can be set to by hand, as the panel's dropdowns offer it. */
export type StatusOptions = Record<StageKey, { status: string; label: string; tone: StageTone }[]>;
const STATUS_OPTIONS = Object.fromEntries(
  Object.entries(STAGE_OPTIONS).map(([key, options]) => [key, options.map(({ status, label, tone }) => ({ status, label, tone }))]),
) as StatusOptions;
const FILTERS: Record<'owner' | 'type' | 'quote' | 'payment' | 'mail' | 'channel', (p: CustomerProfile) => string> = {
  owner: (p) => p.owner ?? NONE,
  type: (p) => p.type,
  // The three steps the team can also set by hand are read as the board shows them.
  quote: (p) => stageStatus(p, 'quote'),
  payment: (p) => stageStatus(p, 'payment'),
  mail: (p) => stageStatus(p, 'email'),
  channel: (p) => p.inquiries.channel ?? NONE,
};
const listOf = (value?: string) =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

const URGENCY_RANK = { overdue: 0, today: 1, soon: 2, none: 3 };
const FOLLOW_UP_RANK = { overdue: 0, today: 1, upcoming: 2, none: 3 };
// A column's value for sorting; undefined sorts last whichever way the column is ordered.
const SORTS: Record<string, (e: Entry) => number | string | undefined> = {
  activity: (e) => e.profile.lastActivity?.at.getTime(),
  name: (e) => e.name.toLowerCase(),
  owner: (e) => e.profile.owner?.toLowerCase(),
  followUp: (e) => (e.profile.followUp.status === 'none' ? undefined : -FOLLOW_UP_RANK[e.profile.followUp.status]),
  type: (e) => e.profile.typeLabel,
  quotes: (e) => e.profile.quotes.latest?.amount,
  invoices: (e) => (e.profile.invoices.count ? e.profile.invoices.total : undefined),
  payment: (e) => (e.profile.payment.status === 'nothing_due' ? undefined : (e.profile.payment.outstanding ?? e.profile.payment.billed)),
  orders: (e) => (e.profile.orders.count ? e.profile.orders.totalValue : undefined),
  urgency: (e) => -URGENCY_RANK[e.profile.nextAction.urgency],
};

// The Customers view: every customer the organization's connected systems
// know about, each one seen whole. Enquiries (Gorilla Dash), deals, quotations
// and invoices (Pantheras CRM or any other connected CRM) and email are read
// from HaiVE's own canonical collections — filled by the data-source layer and
// the mailbox sync — matched into customers (customer-matching.ts) and summed
// up by the pure builder (customer-profile.builder.ts). Nothing here calls a
// CRM, and nothing raw from one reaches the page.
//
// Everything is read with the caller's organizationId.
@Injectable()
export class CustomerDirectoryService {
  private readonly logger = new Logger(CustomerDirectoryService.name);
  private readonly pythonAgentUrl: string;
  private readonly cache = new Map<string, { at: number; directory: Directory }>();

  constructor(
    @InjectConnection() private connection: Connection,
    private mail: CustomerMailService,
    private dataSources: DataSourcesService,
    private reservations: ReservationService,
    private http: HttpService,
    private jwt: JwtService,
    private users: UsersService,
    config: ConfigService,
    private squareReconciliation: SquareReconciliationService,
    // Signals the payment reconciliation after a CRM sync (optional: absent in unit tests that build this by hand).
    @Optional() private paymentEvents?: PaymentEvents,
    @Optional() private pantherasPos?: PantherasPosSyncService,
  ) {
    this.pythonAgentUrl = config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  private async compute(organizationId: string): Promise<Directory> {
    const hit = this.cache.get(organizationId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.directory;

    const find = (collection: string, filter: Doc = {}, projection?: Doc) =>
      this.connection
        .collection(collection)
        .find({ organizationId, ...filter }, projection ? { projection } : undefined)
        .limit(MAX_RECORDS)
        .toArray();
    const [sourceDocs, deals, quotes, invoices, contacts, payments, analyses, openTasks, statusDocs, jobDocs, profileDocs, gatewayPaymentDocs, gatewayCredentialDocs, posStateDocs] = await Promise.all([
      find('crm_data_sources', {}, { label: 1, provider: 1, status: 1, sync: 1, metadata: 1, isDefault: 1 }),
      find(
        'crm_deals',
        {},
        {
          name: 1,
          dataSourceId: 1,
          dealStatus: 1,
          monetaryValue: 1,
          createdAt: 1,
          expectedClosingDate: 1,
          lastActivityAt: 1,
          sourceData: 1,
          leadSource: 1,
          region: 1,
          externalOwnerLabel: 1,
          externalId: 1,
          // What is being sold on the deal — the items of the quotations raised from it.
          products: 1,
          // For Customer 360°'s deal history.
          closedAt: 1,
          lostReason: 1,
          ownerId: 1,
        },
      ),
      find(
        'crm_quotes',
        {},
        {
          dataSourceId: 1,
          dealId: 1,
          quoteName: 1,
          quoteNumber: 1,
          quoteAmount: 1,
          paidAmount: 1,
          currency: 1,
          quoteStatus: 1,
          // What the CRM / the team reported about payment (e.g. Hoops "Not Paid", "50% Paid", "Remittance") — a report, not proof.
          paymentStatus: 1,
          paymentInvoiceStatus: 1,
          clientApprovalStatus: 1,
          clientDetails: 1,
          createdAt: 1,
          dueDate: 1,
          expirationDate: 1,
          quoteOwnerLabel: 1,
          items: 1,
          taxes: 1,
          fees: 1,
          externalId: 1,
          // Read only by growthBasis() (Customer Growth): a native quotation's own tax figure and HaiVE owner.
          taxAmount: 1,
          ownerUserId: 1,
        },
      ),
      find(
        'royalty_invoices',
        { voidStatus: { $ne: true } },
        {
          // Read only by growthBasis(): tells an invoice the CRM sync drafted (dated when it was drafted) apart.
          createdBy: 1,
          quoteId: 1,
          dealId: 1,
          invoiceNumber: 1,
          invoiceDate: 1,
          invoiceStatus: 1,
          currentValue: 1,
          costAmount: 1,
          currency: 1,
          clientDetails: 1,
          dueDate: 1,
          createdAt: 1,
        },
      ),
      // The people the CRMs hold, whether or not anything has been quoted to them yet.
      find('crm_contacts', {}, { dataSourceId: 1, name: 1, email: 1, phone: 1, company: 1, sourceCreatedAt: 1 }),
      find('crm_quote_payments',{ voided: { $ne: true } }, { quoteId: 1, amount: 1, paymentDate: 1, paymentMethod: 1, reference: 1 }),
      find('customer_analyses', {}, { customerId: 1, factsHash: 1, 'result.summary': 1 }),
      // The team's own tasks that are still open: they show on the board as follow-ups.
      find(TASKS_COLLECTION, { status: 'open' }, { customerKeys: 1, title: 1, dueDate: 1 }),
      // What the team set by hand, step by step.
      find(STATUSES_COLLECTION, {}, { customerKeys: 1, stages: 1 }),
      // The jobs made from quotations.
      find(JOBS_COLLECTION, {}, { customerKeys: 1, number: 1, seq: 1, quotationId: 1, 'statuses.progress': 1 }),
      // What the team set by hand on the customer itself (Phase 3): archived, the assigned rep, corrections, manual contacts.
      find(PROFILES_COLLECTION, {}),
      // Gateway Payments — real payment-gateway transactions (Square today;
      // see square-payment-transaction.schema.ts), joined by the SAME
      // normalized email/phone keys clusterCustomers() already groups
      // everything else by, never a second matching algorithm. Deliberately
      // distinct from `payments` above (quote receivables, an unrelated
      // concept — see this collection's own schema comment on the naming
      // collision this avoids).
      // Every registered payment source (payment-sources.ts) normalized into one shape — the reconciliation never
      // reads a provider's own collection directly, so a provider is added by registering an adapter.
      loadNormalizedPayments(this.connection, organizationId).then(({ payments: normalized, failures }) => {
        for (const f of failures) this.logger.warn(`Payment source ${f.provider} could not be read for org ${organizationId}: ${f.error}`);
        return normalized;
      }),
      // Whether Square is connected for this org right now — read directly,
      // same "shared collection, not the live provider" pattern as every
      // other read in this Promise.all. Square has no crm_data_sources row
      // of its own (it connects via integration_credentials), so this is
      // what gives it a real connected/disconnected state for the
      // synthesized source entry below, instead of only ever "connected".
      // Pantheras POS connects the same way.
      find('integration_credentials', { provider: { $in: ['square', PANTHERAS_POS] } }, { provider: 1 }),
      find(PANTHERAS_POS_SYNC_STATE, {}, { lastSuccessAt: 1, lastStatus: 1, lastError: 1 }),
    ]);

    const sources = sourceDocs.map((s) => {
      const sync = (s.sync ?? {}) as Doc;
      const active = text(s.status) === 'active';
      const label = text(s.label) || 'CRM';
      const failing = sync.lastStatus === 'error';
      // A failed attempt still stamps sync.lastSyncAt (see crm_mongo_sync.py) —
      // showing that raw value here made a genuinely-failed sync read as
      // "synced just now" right next to an error banner saying it failed.
      // Mirrors crm-integrations.service.ts's own lastSuccessAt fallback.
      const lastSyncAt = asDate(sync.lastSuccessAt) ?? (failing ? undefined : asDate(sync.lastSyncAt));
      // A windowed source's (Hoops) OWN stored window — not the catalog
      // default — so this reflects exactly what's enforced for THIS
      // already-connected source, including after the DST backfill
      // migration (data-sources.service.ts's addHoopsWindowTimezone).
      const window = sync.window as SyncWindow | undefined;
      const schedule = window ? windowSchedule(window, label, asDate(sync.lastSuccessAt)) : undefined;
      return {
        id: s._id.toString(),
        label,
        provider: text(s.provider),
        active,
        canSync: active && !!CRM_PROVIDERS[text(s.provider) as keyof typeof CRM_PROVIDERS]?.syncSupported,
        lastSyncAt,
        lastError: failing ? text(sync.lastError) || 'The last sync failed.' : undefined,
        schedule: schedule
          ? { windowLabel: windowOpensLabel(schedule.window), nextRunAt: schedule.nextRunAt, canSyncNow: schedule.canSyncNow, reason: schedule.reason }
          : undefined,
      };
    });
    // Square — a real entry in the same sources list a CRM gets, so the
    // Customers page's source dropdown, "Sync now", and connection status
    // work for it the same way, without a single provider-specific branch
    // anywhere in the frontend. Synthesized here (never written to
    // crm_data_sources, which is a CRM-shaped collection — modules,
    // fieldMappings, terminology — none of which fit a payment gateway)
    // rather than given a real document of its own, since everything it
    // needs (connected state, last sync time) is already readable directly
    // from integration_credentials/square_payment_transactions above.
    // Kept even if currently disconnected but still holding history — same
    // "disconnecting never deletes data" rule list()'s own source filter
    // already applies to every CRM.
    const squareConnected = gatewayCredentialDocs.some((c) => c.provider === 'square');
    // Only Square's own payments say anything about Square (Pantheras POS and ledger payments share the list).
    const squarePaymentDocs = gatewayPaymentDocs.filter((doc) => !isAccountingProvider(doc.provider) && doc.provider !== PANTHERAS_POS);
    if (squareConnected || squarePaymentDocs.length > 0) {
      const squareLastSyncedAt = squarePaymentDocs.reduce<Date | undefined>((latest, doc) => {
        const at = doc.lastSyncedAt;
        return at && (!latest || at > latest) ? at : latest;
      }, undefined);
      sources.push({
        id: 'square',
        label: 'Square',
        provider: 'square',
        active: squareConnected,
        canSync: squareConnected,
        lastSyncAt: squareLastSyncedAt,
        lastError: undefined,
        schedule: undefined,
      });
    }
    // Pantheras POS — synthesized the same way, and kept for its history after a disconnect.
    const posConnected = gatewayCredentialDocs.some((c) => c.provider === PANTHERAS_POS);
    if (posConnected || gatewayPaymentDocs.some((doc) => doc.provider === PANTHERAS_POS)) {
      const state = posStateDocs[0];
      sources.push({
        id: PANTHERAS_POS,
        label: PANTHERAS_POS_LABEL,
        provider: PANTHERAS_POS,
        active: posConnected,
        canSync: posConnected,
        lastSyncAt: asDate(state?.lastSuccessAt),
        lastError: state?.lastStatus === 'error' ? text(state.lastError) || 'The last sync failed.' : undefined,
        schedule: undefined,
      });
    }
    const providerOf = new Map(sources.map((s) => [s.id, s.provider]));
    // Each CRM's amounts are in its own currency (Pantheras INR, Hoops AUD): a customer is shown in theirs.
    const currencyOfSource = new Map(sourceDocs.map((s) => [s._id.toString(), currencyOf(s as { provider?: string; metadata?: Record<string, unknown> })]));

    // ---- every record, with what it says about who the customer is
    const pieces: Piece[] = [];
    const dealIndex = new Map<string, number>();
    const quoteIndex = new Map<string, number>();
    for (const deal of deals) {
      const sourceId = text(deal.dataSourceId) || undefined;
      const provider = sourceId ? (providerOf.get(sourceId) ?? '') : '';
      dealIndex.set(deal._id.toString(), pieces.length);
      if (ENQUIRY_PROVIDERS.includes(provider)) {
        const { person } = normalizeEnquiry(provider, deal);
        pieces.push({
          kind: 'enquiry',
          identity: { name: person.name, company: person.company, email: person.email, phone: person.phone },
          links: [],
          sourceId,
          date: asDate(deal.createdAt),
          doc: deal,
        });
      } else {
        // A pipeline deal names the business only in its title; its quotation says who the customer really is.
        pieces.push({
          kind: 'deal',
          identity: { company: heuristicBusinessName(text(deal.name)) || undefined },
          links: [],
          sourceId,
          date: asDate(deal.createdAt),
          doc: deal,
        });
      }
    }
    const identityOf = (details: unknown): MatchIdentity => {
      const d = (details ?? {}) as Doc;
      return {
        name: text(d.contactName) || undefined,
        company: text(d.companyName) || undefined,
        email: text(d.email) || undefined,
        phone: text(d.phone) || undefined,
      };
    };
    for (const quote of quotes) {
      const deal = dealIndex.get(text(quote.dealId));
      quoteIndex.set(quote._id.toString(), pieces.length);
      pieces.push({
        kind: 'quote',
        identity: identityOf(quote.clientDetails),
        links: deal === undefined ? [] : [deal],
        sourceId: text(quote.dataSourceId) || undefined,
        date: asDate(quote.createdAt),
        doc: quote,
      });
    }
    for (const invoice of invoices) {
      const links = [quoteIndex.get(text(invoice.quoteId)), dealIndex.get(text(invoice.dealId))].filter((i): i is number => i !== undefined);
      pieces.push({
        kind: 'invoice',
        identity: identityOf(invoice.clientDetails),
        links,
        date: asDate(invoice.invoiceDate) ?? asDate(invoice.createdAt),
        doc: invoice,
      });
    }
    for (const contact of contacts) {
      // The sync names a contact that has no name after its email, or "Unnamed contact": neither is a name.
      const name = text(contact.name);
      const named = name && name !== 'Unnamed contact' && lower(name) !== lower(contact.email);
      pieces.push({
        kind: 'contact',
        identity: {
          name: named ? name : undefined,
          company: text(contact.company) || undefined,
          email: text(contact.email) || undefined,
          phone: text(contact.phone) || undefined,
        },
        links: [],
        sourceId: text(contact.dataSourceId) || undefined,
        // Only the CRM's own date: a contact stored before that was kept has none.
        date: asDate(contact.sourceCreatedAt),
        doc: contact,
      });
    }

    const groups = clusterCustomers(pieces);
    const paymentsByQuote = new Map<string, ProfilePayment[]>();
    // The same records, itemized for the shared payment calculation (method/reference let it tell a remittance from a duplicate).
    const recordedByQuote = new Map<string, RecordedPaymentInput[]>();
    for (const p of payments) {
      const date = asDate(p.paymentDate);
      if (!date || amount(p.amount) <= 0) continue;
      const quotationId = text(p.quoteId);
      if (!paymentsByQuote.has(quotationId)) paymentsByQuote.set(quotationId, []);
      paymentsByQuote.get(quotationId)!.push({ quotationId, amount: amount(p.amount), date });
      if (!recordedByQuote.has(quotationId)) recordedByQuote.set(quotationId, []);
      recordedByQuote.get(quotationId)!.push({ id: p._id.toString(), amount: amount(p.amount), date, method: text(p.paymentMethod) || undefined, reference: text(p.reference) || undefined });
    }
    const paymentsTracked = paymentsByQuote.size > 0 || quotes.some((q) => amount(q.paidAmount) > 0) || invoices.some((i) => lower(i.invoiceStatus) === 'paid');
    const defaultSource = sourceDocs.find((s) => s.isDefault);
    const currency = defaultSource ? currencyOfSource.get(defaultSource._id.toString())! : text(quotes[0]?.currency) || text(invoices[0]?.currency) || 'INR';

    // ---- the mail exchanged with every address any of them has used
    const addressesOf = (members: number[]) => [...new Set(members.map((i) => emailKey(pieces[i].identity.email)).filter(Boolean))];
    const mailByAddress = await this.mail.emailSummaries(organizationId, groups.flatMap(addressesOf));

    // ---- Gateway Payments (Square etc.) matched to this organization's customers by the same email/phone keys
    const phonesOf = (members: number[]) => [...new Set(members.map((i) => phoneKey(pieces[i].identity.phone)).filter(Boolean))];
    const gatewayPaymentsByEmailKey = new Map<string, GatewayPaymentRecord[]>();
    const gatewayPaymentsByPhoneKey = new Map<string, GatewayPaymentRecord[]>();
    // Stored but matched to nobody (no email/phone on the Square side, or no
    // existing customer shares either key) — never silently dropped, per the
    // spec: surfaced separately below so it can go in front of a human
    // rather than vanishing from view entirely.
    const unmatchedGatewayPayments: GatewayPaymentRecord[] = [];
    for (const doc of gatewayPaymentDocs) {
      const record: GatewayPaymentRecord = {
        id: doc.id,
        provider: doc.provider || 'square',
        amount: doc.amount,
        currency: doc.currency || 'USD',
        status: doc.status as GatewayPaymentRecord['status'],
        date: doc.date,
        refundedAmount: doc.refundedAmount,
        paymentMethodType: doc.paymentMethodType,
        orderReference: doc.orderReference,
        transactionReference: doc.transactionReference,
        details: doc.details,
      };
      const email = doc.matchedEmailKey ?? '';
      const phone = doc.matchedPhoneKey ?? '';
      if (email) {
        if (!gatewayPaymentsByEmailKey.has(email)) gatewayPaymentsByEmailKey.set(email, []);
        gatewayPaymentsByEmailKey.get(email)!.push(record);
      }
      if (phone) {
        if (!gatewayPaymentsByPhoneKey.has(phone)) gatewayPaymentsByPhoneKey.set(phone, []);
        gatewayPaymentsByPhoneKey.get(phone)!.push(record);
      }
      if (!email && !phone) unmatchedGatewayPayments.push(record);
    }
    // A payment with no customer identity of its own (no email/phone on the provider side) is still tied to its quote when
    // an exact identifier it carries (reference_id, the Square Invoice number, an invoice/job number) names exactly one
    // quote in this organization. Never by amount, and never when the identifier is ambiguous. Payments that DO carry
    // identity keep matching through them only, so a payment is never moved to a different customer.
    const referenceOnlyByQuote = new Map<string, GatewayPaymentRecord[]>();
    {
      const orgDocs = {
        quotes: quotes.map((q) => ({ id: q._id.toString(), number: text(q.quoteNumber) || undefined })),
        invoices: invoices.map((i) => ({ id: i._id.toString(), number: text(i.invoiceNumber) || undefined, quotationId: text(i.quoteId) || undefined })),
        jobs: jobDocs.map((j) => ({ id: j._id.toString(), number: text(j.number), quotationId: text(j.quotationId) })),
      };
      const remaining: GatewayPaymentRecord[] = [];
      for (const r of unmatchedGatewayPayments) {
        const quoteId = linkGatewayPayment(r, orgDocs).quote?.id;
        if (!quoteId) remaining.push(r);
        else referenceOnlyByQuote.set(quoteId, [...(referenceOnlyByQuote.get(quoteId) ?? []), r]);
      }
      unmatchedGatewayPayments.splice(0, unmatchedGatewayPayments.length, ...remaining);
    }
    unmatchedGatewayPayments.sort((a, b) => b.date.getTime() - a.date.getTime());

    const saved = new Map(analyses.map((a) => [text(a.customerId), a]));
    const tasksByKey = new Map<string, ProfileFollowUp[]>();
    for (const task of openTasks) {
      const followUp: ProfileFollowUp = { title: text(task.title) || 'Task', dueDate: asDate(task.dueDate), source: 'task' };
      for (const key of Array.isArray(task.customerKeys) ? task.customerKeys.map(text) : []) {
        if (!tasksByKey.has(key)) tasksByKey.set(key, []);
        tasksByKey.get(key)!.push(followUp);
      }
    }
    const statusesByKey = new Map<string, Doc[]>();
    for (const doc of statusDocs) {
      for (const key of Array.isArray(doc.customerKeys) ? doc.customerKeys.map(text) : []) {
        if (!statusesByKey.has(key)) statusesByKey.set(key, []);
        statusesByKey.get(key)!.push(doc);
      }
    }
    const jobsByKey = new Map<string, Doc[]>();
    for (const job of jobDocs) {
      for (const key of Array.isArray(job.customerKeys) ? job.customerKeys.map(text) : []) {
        if (!jobsByKey.has(key)) jobsByKey.set(key, []);
        jobsByKey.get(key)!.push(job);
      }
    }
    const profilesByKey = new Map<string, Doc[]>();
    for (const doc of profileDocs) {
      for (const key of Array.isArray(doc.customerKeys) ? doc.customerKeys.map(text) : []) {
        if (!profilesByKey.has(key)) profilesByKey.set(key, []);
        profilesByKey.get(key)!.push(doc);
      }
    }
    const now = new Date();
    const entries: Entry[] = [];
    for (const members of groups) {
      const mine = members.map((i) => pieces[i]).sort((a, b) => time(b.date) - time(a.date));
      // Their quotations' currency first, else that of the CRM their records came from.
      const ownSource = mine.find((p) => p.kind === 'quote' && p.sourceId)?.sourceId ?? mine.find((p) => p.sourceId)?.sourceId;
      const customerCurrency = text(mine.find((p) => p.kind === 'quote')?.doc.currency).toUpperCase() || (ownSource && currencyOfSource.get(ownSource)) || currency;
      // The newest record that names something wins; a deal's title is only a fallback for the company.
      const named = [...mine.filter((p) => p.kind !== 'deal'), ...mine.filter((p) => p.kind === 'deal')];
      const pick = (field: keyof MatchIdentity) => named.map((p) => text(p.identity[field])).find(Boolean) || undefined;
      const emails = addressesOf(members);
      const company = pick('company');
      const email = emails.length ? emailKey(pick('email')) || emails[0] : undefined;
      const name = pick('name') ?? company ?? email ?? 'Unknown customer';
      const phone = pick('phone');
      // Gateway Payments matched by the same email/phone keys as everything
      // else — a payment can match on either, so de-dup by transaction id
      // in case a customer's email AND phone both happen to be on file for
      // the same payment.
      const matchedGatewayPayments = [...new Map([...emails.flatMap((e) => gatewayPaymentsByEmailKey.get(e) ?? []), ...phonesOf(members).flatMap((p) => gatewayPaymentsByPhoneKey.get(p) ?? []), ...mine.filter((p) => p.kind === 'quote').flatMap((p) => referenceOnlyByQuote.get(p.doc._id.toString()) ?? [])].map((r) => [r.id, r])).values()];
      // A ledger's (Xero/Zoho Books/MYOB) record of the very money a gateway took counts once: the gateway's.
      const gatewayPayments = dropLedgerDuplicates(matchedGatewayPayments).kept;
      const gatewayPaymentSummary = computeGatewayPaymentSummary(gatewayPayments);
      // The same person is on several records: one entry each, filled in from whichever record has the detail.
      const people: CustomerPerson[] = [];
      for (const { identity } of named) {
        const [personName, address, number] = [text(identity.name), emailKey(identity.email), phoneKey(identity.phone) ? text(identity.phone) : ''];
        if (!personName && !address && !number) continue;
        const known = people.find(
          (p) => (address && p.email === address) || (number && phoneKey(p.phone) === phoneKey(number)) || (personName && lower(p.name) === lower(personName)),
        );
        if (known) {
          known.name ??= personName || undefined;
          known.email ??= address || undefined;
          known.phone ??= number || undefined;
        } else {
          people.push({ name: personName || undefined, email: address || undefined, phone: number || undefined });
        }
      }

      const enquiryPieces = mine.filter((p) => p.kind === 'enquiry');
      const normalized = enquiryPieces.map((p) => ({ piece: p, enquiry: normalizeEnquiry(providerOf.get(p.sourceId ?? '') ?? '', p.doc) }));
      const enquiries: ProfileEnquiry[] = normalized.map(({ piece, enquiry }) => {
        // The customer's own words: the longest answer on the form is the message.
        const words = [...enquiry.message].sort((a, b) => b.value.length - a.value.length)[0]?.value;
        return {
          id: piece.doc._id.toString(),
          date: piece.date,
          summary: words ? (words.length > MESSAGE_PREVIEW ? `${words.slice(0, MESSAGE_PREVIEW).trimEnd()}…` : words) : undefined,
          channel: enquiry.channel,
          location: enquiry.location,
        };
      });
      const dealRecords: ProfileDeal[] = mine
        .filter((p) => p.kind === 'deal')
        .map((p) => ({
          id: p.doc._id.toString(),
          name: text(p.doc.name) || undefined,
          date: asDate(p.doc.expectedClosingDate) ?? asDate(p.doc.lastActivityAt) ?? p.date,
          value: amount(p.doc.monetaryValue),
          status: (['won', 'lost'].includes(lower(p.doc.dealStatus)) ? lower(p.doc.dealStatus) : 'open') as ProfileDeal['status'],
        }));
      const quotations: ProfileQuotation[] = mine
        .filter((p) => p.kind === 'quote')
        .map(({ doc: q, date }) => ({
          id: q._id.toString(),
          number: text(q.quoteNumber) || undefined,
          name: text(q.quoteName) || undefined,
          date,
          amount: amount(q.quoteAmount),
          paidAmount: amount(q.paidAmount),
          state:
            lower(q.clientApprovalStatus) === 'approved'
              ? 'accepted'
              : lower(q.clientApprovalStatus) === 'rejected'
                ? 'rejected'
                : lower(q.quoteStatus) === 'draft'
                  ? 'draft'
                  : 'sent',
          dueDate: asDate(q.dueDate),
          expiresAt: asDate(q.expirationDate),
          owner: text(q.quoteOwnerLabel) || undefined,
          dealId: text(q.dealId) || undefined,
        }));
      // Link each matched payment to this customer's own documents (identifier-based only), once, so the invoice
      // paid amounts and the payment views are computed from the very same links.
      const crmSources = [...new Set(mine.map((p) => sources.find((src) => src.id === p.sourceId)?.label).filter((l): l is string => !!l))];
      // Payments only ever match through an email/phone key, so those are the job keys that matter here.
      const jobKeys = [...emails.map((e) => `e:${e}`), ...phonesOf(members).map((ph) => `p:${ph}`)];
      const jobList = [...new Set(jobKeys.flatMap((key) => jobsByKey.get(key) ?? []))].map((job) => ({ id: job._id.toString(), number: text(job.number), quotationId: text(job.quotationId) }));
      const invoiceRefs = mine
        .filter((p) => p.kind === 'invoice')
        .map(({ doc: i }) => ({ id: i._id.toString(), number: text(i.invoiceNumber) || undefined, quotationId: text(i.quoteId) || undefined }));
      const linkedGatewayPayments: GatewayPaymentRecord[] = gatewayPayments.map((r) => ({
        ...r,
        links: { customerName: name, crmSources, ...linkGatewayPayment(r, { quotes: quotations, invoices: invoiceRefs, jobs: jobList }) },
      }));
      // One payment status per quote, from the single shared calculation — what every screen then displays.
      const quotePayments: Record<string, QuotePaymentSummary> = {};
      for (const q of quotations) {
        const record = mine.find((p) => p.kind === 'quote' && p.doc._id.toString() === q.id);
        const deal = mine.find((p) => p.kind === 'deal' && p.doc._id.toString() === q.dealId);
        const crmSource = sources.find((src) => src.id === record?.sourceId)?.label;
        const summary = summarizeQuotePayment({
          quoteId: q.id,
          quoteNumber: q.number,
          quoteTotal: q.amount,
          currency: text(record?.doc.currency) || customerCurrency,
          gatewayPayments: linkedGatewayPayments,
          recordedPaid: q.paidAmount,
          recordedPayments: recordedByQuote.get(q.id) ?? [],
          crmReport: readCrmPaymentReport(crmPaymentTexts(record?.doc, deal?.doc)),
          crmSource,
          crmChangedAt: asDate(deal?.doc.lastActivityAt),
          crmStatedPaid: crmInvoiceStatedPaid(deal?.doc),
        });
        quotePayments[q.id] = summary;
        q.gatewayPaid = summary.basis !== 'none' ? summary.paidAmount : undefined;
        q.overpaid = summary.status === 'overpaid';
      }
      const invoiceRecords: ProfileInvoice[] = mine
        .filter((p) => p.kind === 'invoice')
        .map(({ doc: invoice, date }) => ({
          id: invoice._id.toString(),
          number: text(invoice.invoiceNumber) || undefined,
          date,
          value: amount(invoice.currentValue),
          cost: typeof invoice.costAmount === 'number' ? invoice.costAmount : undefined,
          status: (['paid', 'invoiced'].includes(lower(invoice.invoiceStatus)) ? lower(invoice.invoiceStatus) : 'draft') as ProfileInvoice['status'],
          dueDate: asDate(invoice.dueDate),
          quotationId: text(invoice.quoteId) || undefined,
          dealId: text(invoice.dealId) || undefined,
          gatewayPaid: gatewayPaidOnLinkedInvoice(invoice._id.toString(), customerCurrency, linkedGatewayPayments) || undefined,
        }));
      const contactRecords: ProfileContact[] = mine
        .filter((p) => p.kind === 'contact')
        .map((p) => ({ id: p.doc._id.toString(), date: p.date, source: sources.find((s) => s.id === p.sourceId)?.label }));

      const summary: EmailSummary = { received: 0, sent: 0, unanswered: 0, activityAt: [], followUps: [] };
      const later = (a?: Date, b?: Date) => (time(a) >= time(b) ? a : b);
      for (const address of emails) {
        const one = mailByAddress.get(address);
        if (!one) continue;
        summary.received += one.received;
        summary.sent += one.sent;
        summary.unanswered += one.unanswered;
        summary.lastReceivedAt = later(summary.lastReceivedAt, one.lastReceivedAt);
        summary.lastSentAt = later(summary.lastSentAt, one.lastSentAt);
        summary.activityAt.push(...one.activityAt);
        summary.followUps.push(...one.followUps);
        if (one.oldestUnansweredAt && (!summary.oldestUnansweredAt || one.oldestUnansweredAt < summary.oldestUnansweredAt))
          summary.oldestUnansweredAt = one.oldestUnansweredAt;
      }

      // An id that survives a re-sync: it comes from who the customer is, not from any one record.
      const identityKey = emails.length
        ? `e:${[...emails].sort()[0]}`
        : phoneKey(phone)
          ? `p:${phoneKey(phone)}`
          : companyKey(company)
            ? `c:${companyKey(company)}`
            : `n:${lower(name)}|${mine[mine.length - 1].doc._id.toString()}`;
      const id = createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
      const phones = [...new Set(mine.map((p) => phoneKey(p.identity.phone)).filter(Boolean))];
      const keys = emails.length + phones.length > 0 ? [...emails.map((address) => `e:${address}`), ...phones.map((number) => `p:${number}`)] : [`id:${id}`];
      // A task found under two of their keys is still one task.
      const followUps: ProfileFollowUp[] = [
        ...summary.followUps.map((f) => ({ ...f, source: 'email' as const })),
        ...new Set(keys.flatMap((key) => tasksByKey.get(key) ?? [])),
      ];
      // Two rows that became one customer may each have had a status set: the later choice stands.
      const overrides: Partial<Record<StageKey, StageOverride>> = {};
      for (const doc of new Set(keys.flatMap((key) => statusesByKey.get(key) ?? []))) {
        for (const [stage, value] of Object.entries((doc.stages ?? {}) as Record<string, Doc>)) {
          if (!(stage in STAGE_OPTIONS) || !value) continue;
          const at = asDate(value.at);
          const known = overrides[stage as StageKey];
          if (!known || time(at) > time(known.at))
            overrides[stage as StageKey] = { status: text(value.status), by: text(value.byName) || undefined, at, systemsSaid: text(value.systemsSaid) || undefined };
        }
      }
      const ownerOn = (kind: Piece['kind'], field: string) =>
        mine
          .filter((p) => p.kind === kind)
          .map((p) => text(p.doc[field]))
          .find(Boolean);

      const customerPayments = quotations.flatMap((q) => paymentsByQuote.get(q.id) ?? []);

      const profile = buildCustomerProfile({
        now,
        currency: customerCurrency,
        paymentsTracked,
        enquiries,
        deals: dealRecords,
        quotations,
        invoices: invoiceRecords,
        payments: customerPayments,
        contacts: contactRecords,
        email: { hasAddress: emails.length > 0, ...summary },
        owner: ownerOn('quote', 'quoteOwnerLabel') ?? ownerOn('deal', 'externalOwnerLabel'),
        followUps,
        overrides,
      });
      const byHand = profile.stages.filter((s) => s.manual).map((s) => [s.key, s.status]);

      const latest = normalized[0];
      const sourceIds = [
        ...new Set(mine.map((p) => p.sourceId).filter((sourceId): sourceId is string => !!sourceId)),
        // So selecting "Square" in the source dropdown narrows to exactly
        // the customers who have a matched Gateway Payment — same generic
        // sourceIds-based filtering select()/list() already do for a CRM.
        ...(gatewayPayments.some((r) => r.provider !== PANTHERAS_POS) ? ['square'] : []),
        ...(gatewayPayments.some((r) => r.provider === PANTHERAS_POS) ? [PANTHERAS_POS] : []),
      ];
      // Whatever only moves with the clock is left out, so a day passing doesn't make a saved analysis stale.
      const factsHash = createHash('sha256')
        .update(
          JSON.stringify({
            inquiries: enquiries.map((e) => [e.id, e.summary]),
            quotations: profile.quotations.map((q) => [q.id, q.state, q.amount]),
            invoices: profile.invoiceList.map((i) => [i.id, i.status, i.amount, i.paid, i.cost]),
            deals: dealRecords.map((d) => [d.id, d.status, d.value]),
            email: [summary.received, summary.sent, summary.unanswered],
            // Only when something is set by hand, so that analyses saved before this existed stay current.
            ...(byHand.length > 0 ? { byHand } : {}),
          }),
        )
        .digest('hex');
      const analysis = saved.get(id);

      // Phase 3 — what the team set by hand on the customer itself (never
      // touches `id`/`keys` above, both already fixed: an edit corrects how
      // a customer displays, it must never change which records are theirs).
      const profileOverride = [...new Set(keys.flatMap((key) => profilesByKey.get(key) ?? []))].sort(
        (a, b) => time(asDate(b.updatedAt)) - time(asDate(a.updatedAt)),
      )[0];
      const archived = profileOverride?.archived === true;
      const repUserId = text(profileOverride?.repUserId) || undefined;
      const repName = text(profileOverride?.repName) || undefined;
      const displayName = text(profileOverride?.nameOverride) || name;
      const displayCompany = text(profileOverride?.companyOverride) || company;
      const displayEmail = emailKey(profileOverride?.emailOverride) || email;
      const displayPhone = (phoneKey(profileOverride?.phoneOverride) && text(profileOverride?.phoneOverride)) || phone;
      const manualContacts: CustomerPerson[] = (Array.isArray(profileOverride?.contacts) ? profileOverride.contacts : []).map((c: Doc) => ({
        id: text(c.id) || undefined,
        name: text(c.name) || undefined,
        email: text(c.email) || undefined,
        phone: text(c.phone) || undefined,
        role: text(c.role) || undefined,
        manual: true,
      }));
      // Hoops-parity Add/Edit Customer fields — all set by hand, all optional, all saved in HaiVE only.
      const customerTypeOverride = text(profileOverride?.customerType);
      const customerType: CustomerType =
        customerTypeOverride === 'business' || customerTypeOverride === 'individual'
          ? customerTypeOverride
          : displayCompany
            ? 'business'
            : 'individual';
      const website = text(profileOverride?.website) || undefined;
      const industryType = text(profileOverride?.industryType) || undefined;
      const minimumMarkupPct = numberOrUndefined(profileOverride?.minimumMarkupPct);
      const salesDiscountPct = numberOrUndefined(profileOverride?.salesDiscountPct);
      const profileNote = text(profileOverride?.profileNote) || undefined;
      const addresses: CustomerAddress[] = (Array.isArray(profileOverride?.addresses) ? profileOverride.addresses : []).map((a: Doc) => ({
        id: text(a.id),
        type: (['billing', 'shipping', 'other'].includes(text(a.type)) ? text(a.type) : 'other') as AddressType,
        address: text(a.address),
        addressLine2: text(a.addressLine2) || undefined,
        city: text(a.city) || undefined,
        state: text(a.state) || undefined,
      }));

      entries.push({
        id,
        name: displayName,
        company: displayCompany && displayCompany !== displayName ? displayCompany : undefined,
        email: displayEmail,
        phone: displayPhone,
        emails,
        keys,
        records: mine,
        enquiries,
        deals: dealRecords,
        payments: customerPayments,
        people: [...manualContacts, ...people.slice(0, PEOPLE_LIMIT)],
        address: normalized.map((n) => n.enquiry.person.address).find(Boolean),
        archived,
        repUserId,
        repName,
        customerType,
        website,
        industryType,
        minimumMarkupPct,
        salesDiscountPct,
        profileNote,
        addresses,
        gatewayPayments: linkedGatewayPayments,
        gatewayPaymentSummary,
        quotePayments,
        paymentSources: customerPaymentSources(quotePayments, gatewayPaymentSummary.providers),
        crmFollowUps: mine
          .filter((p) => p.kind === 'deal' && lower(p.doc.dealStatus) === 'open')
          .flatMap((p): CrmFollowUp[] => {
            const found = crmFollowUpStep((p.doc.sourceData as Doc | undefined)?.status);
            if (!found) return [];
            const quote = quotations.find((q) => q.dealId === p.doc._id.toString() || q.id === p.doc._id.toString());
            return [{ source: 'hoops', ...found, dealId: p.doc._id.toString(), dealName: text(p.doc.name) || undefined, quoteNumber: quote?.number, lastActivityAt: asDate(p.doc.lastActivityAt) }];
          })
          .sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || time(a.lastActivityAt) - time(b.lastActivityAt)),
        // A job found under two of their keys is still one job.
        jobs: [...new Set(keys.flatMap((key) => jobsByKey.get(key) ?? []))]
          .sort((a, b) => amount(b.seq) - amount(a.seq))
          .map((job) => ({ id: job._id.toString(), number: text(job.number), quotationId: text(job.quotationId), done: job.statuses?.progress === 'done' })),
        sourceIds,
        profile,
        activityAt: [...profile.events.map((e) => e.at.getTime()), ...summary.activityAt].filter((at) => at <= now.getTime()),
        inquiry: latest
          ? {
              receivedAt: latest.piece.date,
              fields: latest.enquiry.message,
              form: latest.enquiry.form,
              channel: latest.enquiry.channel,
              location: latest.enquiry.location,
              source: sources.find((s) => s.id === latest.piece.sourceId)?.label ?? 'CRM',
            }
          : null,
        haystack: [displayName, displayCompany, displayPhone, repName, ...emails, ...profile.quotations.map((q) => q.number), ...profile.invoiceList.map((i) => i.number)]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
        factsHash,
        aiSummary: analysis && analysis.factsHash === factsHash ? text(analysis.result?.summary) || undefined : undefined,
      });
    }

    const directory = {
      paymentsScanned: gatewayPaymentDocs.length,
      paymentsWithInvoice: gatewayPaymentDocs.filter((p) => !!p.invoiceId).length,
      currency,
      sources,
      entries,
      unmatchedGatewayPayments,
    };
    this.cache.set(organizationId, { at: Date.now(), directory });
    return directory;
  }

  private row(entry: Entry, directory: Directory): CustomerRow {
    // The lists, comparison and timeline belong to the detail, not to a table row.
    const { quotations: _q, invoiceList: _i, comparison: _c, gaps: _g, events: _e, orderList: _o, ...summary } = entry.profile;
    return {
      id: entry.id,
      name: entry.name,
      company: entry.company,
      email: entry.email,
      phone: entry.phone,
      sources: directory.sources.filter((s) => isCustomerSource(s) && entry.sourceIds.includes(s.id)).map((s) => s.label),
      jobs: entry.jobs.map(({ id, number }) => ({ id, number })),
      aiSummary: entry.aiSummary,
      contactsCount: entry.people.length,
      archived: entry.archived,
      repUserId: entry.repUserId,
      repName: entry.repName,
      customerType: entry.customerType,
      website: entry.website,
      industryType: entry.industryType,
      minimumMarkupPct: entry.minimumMarkupPct,
      salesDiscountPct: entry.salesDiscountPct,
      profileNote: entry.profileNote,
      addresses: entry.addresses,
      gatewayPaymentSummary: entry.gatewayPaymentSummary,
      paymentSources: entry.paymentSources,
      ...summary,
    };
  }

  /** What the payment reconciliation persists and reports: every quote's reconciled payment (the same summaries the
   * Customers page shows — one calculation), with the customer it belongs to. `fresh` rebuilds from the sources. */
  async paymentReconciliationView(organizationId: string, fresh = false) {
    if (fresh) this.cache.delete(organizationId);
    const directory = await this.compute(organizationId);
    const linkedPaymentIds = new Set<string>();
    const quotes: { quoteId: string; customerId: string; customerName: string; summary: QuotePaymentSummary }[] = [];
    for (const entry of directory.entries) {
      for (const p of entry.gatewayPayments) if (p.links?.quote) linkedPaymentIds.add(`${p.provider}:${p.id}`);
      for (const [quoteId, summary] of Object.entries(entry.quotePayments)) quotes.push({ quoteId, customerId: entry.id, customerName: entry.name, summary });
    }
    return {
      quotes,
      paymentsScanned: directory.paymentsScanned,
      paymentsWithInvoice: directory.paymentsWithInvoice,
      paymentsLinkedToQuote: linkedPaymentIds.size,
      paymentsNotMatchedToCustomer: directory.unmatchedGatewayPayments.length,
    };
  }

  /** The team's comments, tasks and files change what the board shows: the next read starts afresh. */
  invalidate(organizationId: string) {
    this.cache.delete(organizationId);
  }

  // ---- Phase 3: the first real writes "customer" itself can receive ----
  // No document named "customer" exists to CRUD (see this file's own
  // header comment) — these all write through the exact same mechanism
  // setStatus() above already proved correct: a small side collection, one
  // record per customer, consolidated by customerKeys so a re-sync or
  // re-cluster never loses the edit (see STATUSES_COLLECTION's comment).

  private async repDisplay(organizationId: string, repUserId: string): Promise<string> {
    const users = await this.users.findAll(organizationId);
    const match = users.find((u) => u._id.toString() === repUserId && u.active !== false);
    if (!match) throw new BadRequestException('That user isn’t eligible to be a customer rep in this organization.');
    return match.name;
  }

  /** Just enough to populate the "Customer Rep" picker — GET /users itself is admin-only
   * (users.controller.ts), stricter than this page's own owner/admin/manager tier. */
  async listReps(organizationId: string): Promise<{ id: string; name: string }[]> {
    const users = await this.users.findAll(organizationId);
    return users.filter((u) => u.active !== false).map((u) => ({ id: u._id.toString(), name: u.name }));
  }

  /** The Tasks tab's one cross-customer lookup: a customer's display name by id, for the
   * handful of ids a page of tasks actually names — never the whole directory. */
  async namesByIds(organizationId: string, ids: string[]): Promise<Map<string, string>> {
    const directory = await this.compute(organizationId);
    const wanted = new Set(ids);
    const map = new Map<string, string>();
    for (const entry of directory.entries) if (wanted.has(entry.id)) map.set(entry.id, entry.name);
    return map;
  }

  /** Reuses the exact matching rules clusterCustomers() itself uses (customer-matching.ts) — the
   * same email/phone/company identity that decides two records are one customer decides whether a
   * new one being added is really a duplicate. Company alone only matches when the candidate has
   * neither email nor phone, same restraint as the clusterer's own rule 4. */
  async findDuplicate(organizationId: string, candidate: { email?: string; phone?: string; company?: string }): Promise<CustomerRow | undefined> {
    const directory = await this.compute(organizationId);
    const email = candidate.email ? emailKey(candidate.email) : '';
    const phone = candidate.phone ? phoneKey(candidate.phone) : '';
    const company = candidate.company ? companyKey(candidate.company) : '';
    let entry: Entry | undefined;
    if (email) entry = directory.entries.find((e) => e.keys.includes(`e:${email}`));
    if (!entry && phone) entry = directory.entries.find((e) => e.keys.includes(`p:${phone}`));
    if (!entry && company && !email && !phone) entry = directory.entries.find((e) => companyKey(e.company) === company);
    return entry ? this.row(entry, directory) : undefined;
  }

  /** "Add customer" creates a real crm_contacts record — the same collection a CRM sync already
   * writes to, so this new customer is indistinguishable from a synced one everywhere else in the
   * app (search, filters, the Job board's "convert to job", quote linking). Nothing new to maintain. */
  async createCustomer(user: JwtPayload, dto: CreateCustomerDto): Promise<{ created?: CustomerRow; duplicate?: CustomerRow }> {
    const organizationId = user.organizationId;
    if (!dto.confirmDuplicate) {
      const duplicate = await this.findDuplicate(organizationId, { email: dto.email, phone: dto.phone, company: dto.company });
      if (duplicate) return { duplicate };
    }

    const repName = dto.repUserId ? await this.repDisplay(organizationId, dto.repUserId) : undefined;
    const now = new Date();
    const inserted = await this.connection.collection('crm_contacts').insertOne({
      organizationId,
      name: dto.name,
      company: dto.company,
      email: dto.email,
      phone: dto.phone,
      sourceCreatedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // The exact identityKey formula compute() derives for this one new record (see the entries loop
    // above) — so the new customer's id is known immediately, not just after the next read discovers it.
    const emailK = dto.email ? emailKey(dto.email) : '';
    const phoneK = dto.phone ? phoneKey(dto.phone) : '';
    const companyK = companyKey(dto.company);
    const identityKey = emailK ? `e:${emailK}` : phoneK ? `p:${phoneK}` : companyK ? `c:${companyK}` : `n:${dto.name.toLowerCase()}|${inserted.insertedId.toString()}`;
    const id = createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
    const keys = emailK || phoneK ? [...(emailK ? [`e:${emailK}`] : []), ...(phoneK ? [`p:${phoneK}`] : [])] : [`id:${id}`];

    const profileSet: Doc = {};
    if (dto.repUserId) {
      profileSet.repUserId = dto.repUserId;
      profileSet.repName = repName;
    }
    // Defaults to 'business' when a company name was given, 'individual' otherwise — same inference compute()
    // falls back to for a row with no override at all — so an explicit choice is only stored when it actually
    // differs from what would have been inferred anyway.
    const inferredType: CustomerType = dto.company ? 'business' : 'individual';
    if (dto.customerType && dto.customerType !== inferredType) profileSet.customerType = dto.customerType;
    if (dto.website) profileSet.website = dto.website;
    if (dto.industryType) profileSet.industryType = dto.industryType;
    if (dto.minimumMarkupPct !== undefined) profileSet.minimumMarkupPct = dto.minimumMarkupPct;
    if (dto.salesDiscountPct !== undefined) profileSet.salesDiscountPct = dto.salesDiscountPct;
    if (dto.profileNote) profileSet.profileNote = dto.profileNote;
    if (dto.addresses?.length) profileSet.addresses = dto.addresses.map((a) => ({ ...a, id: randomUUID() }));
    if (dto.contacts?.length) profileSet.contacts = dto.contacts.map((c) => ({ ...c, id: randomUUID(), addedAt: now }));
    if (Object.keys(profileSet).length > 0) await this.upsertProfile(organizationId, id, keys, profileSet);
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return { created: this.row(entry, directory) };
  }

  async updateCustomer(organizationId: string, id: string, dto: UpdateCustomerDto): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    const set: Doc = {};
    if (dto.name !== undefined) set.nameOverride = dto.name;
    if (dto.company !== undefined) set.companyOverride = dto.company;
    if (dto.email !== undefined) set.emailOverride = dto.email;
    if (dto.phone !== undefined) set.phoneOverride = dto.phone;
    if (dto.repUserId !== undefined) {
      set.repUserId = dto.repUserId || null;
      set.repName = dto.repUserId ? await this.repDisplay(organizationId, dto.repUserId) : null;
    }
    if (dto.customerType !== undefined) set.customerType = dto.customerType;
    // '' clears the field back to "not recorded" (null, not the empty string — row() reads text(undefined/null) as undefined either way).
    if (dto.website !== undefined) set.website = dto.website || null;
    if (dto.industryType !== undefined) set.industryType = dto.industryType || null;
    if (dto.minimumMarkupPct !== undefined) set.minimumMarkupPct = dto.minimumMarkupPct;
    if (dto.salesDiscountPct !== undefined) set.salesDiscountPct = dto.salesDiscountPct;
    if (dto.profileNote !== undefined) set.profileNote = dto.profileNote || null;
    await this.upsertProfile(organizationId, id, customer.keys, set);
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  async setArchived(organizationId: string, id: string, archived: boolean): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    await this.upsertProfile(organizationId, id, customer.keys, { archived });
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  async addContact(organizationId: string, id: string, dto: AddCustomerContactDto): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    const contact = { id: randomUUID(), name: dto.name, email: dto.email, phone: dto.phone, role: dto.role, addedAt: new Date() };
    await this.upsertProfile(organizationId, id, customer.keys, {}, { $push: { contacts: contact } });
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  async removeContact(organizationId: string, id: string, contactId: string): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    await this.upsertProfile(organizationId, id, customer.keys, {}, { $pull: { contacts: { id: contactId } } });
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  async addAddress(organizationId: string, id: string, dto: CreateCustomerAddressDto): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    const address = { id: randomUUID(), type: dto.type, address: dto.address, addressLine2: dto.addressLine2, city: dto.city, state: dto.state };
    await this.upsertProfile(organizationId, id, customer.keys, {}, { $push: { addresses: address } });
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  async removeAddress(organizationId: string, id: string, addressId: string): Promise<CustomerRow> {
    const customer = await this.identity(organizationId, id);
    await this.upsertProfile(organizationId, id, customer.keys, {}, { $pull: { addresses: { id: addressId } } });
    this.invalidate(organizationId);
    const { entry, directory } = await this.found(organizationId, id);
    return this.row(entry, directory);
  }

  /** Same "newest kept current, older let go" consolidation as setStatus() above — a customer that
   * was two rows before a re-sync merged them may have an override doc under each; the latest stays
   * authoritative and the others stop being read (customerKeys cleared), instead of one at random. */
  private async upsertProfile(organizationId: string, customerId: string, keys: string[], set: Doc, extra: Doc = {}): Promise<void> {
    const profiles = this.connection.collection(PROFILES_COLLECTION);
    const records = await profiles
      .find({ organizationId, customerKeys: { $in: keys } }, { projection: { customerKeys: 1 } })
      .sort({ updatedAt: -1 })
      .toArray();
    const at = new Date();
    const [record, ...older] = records;
    if (!record) {
      // $push has nothing to push onto yet on a brand-new doc — seed each of
      // its fields as a one-item array instead. Generic over whichever
      // field(s) extra.$push names (contacts, addresses, ...), not
      // hardcoded to one — a second $push-using caller (addAddress) after
      // addContact surfaced this the first time it wasn't.
      const pushed = Object.fromEntries(Object.entries(extra.$push ?? {}).map(([field, value]) => [field, [value]]));
      await profiles.insertOne({
        organizationId,
        customerId,
        customerKeys: keys,
        archived: false,
        contacts: [],
        addresses: [],
        ...set,
        ...pushed,
        createdAt: at,
        updatedAt: at,
      });
      return;
    }
    const mergedKeys = [...new Set([...(Array.isArray(record.customerKeys) ? record.customerKeys.map(text) : []), ...keys])];
    await profiles.updateOne(
      { _id: record._id, organizationId },
      { $set: { customerId, customerKeys: mergedKeys, updatedAt: at, ...set }, ...extra } as Doc,
    );
    if (older.length > 0) await profiles.updateMany({ _id: { $in: older.map((r) => r._id) }, organizationId }, { $set: { customerKeys: [] } });
  }

  /**
   * The customers a query asks for. First the source and the period — what the tiles count — then the
   * view, the search and the board's filters, in the order asked for.
   */
  private async select(organizationId: string, query: CustomerQuery) {
    const directory = await this.compute(organizationId);
    const source = query.source && query.source !== 'all' ? query.source : null;
    if (source && !directory.sources.some((s) => s.id === source)) throw new BadRequestException('That data source isn’t connected.');
    const view = query.view && query.view !== 'all' ? query.view : null;
    if (view && !VIEWS[view]) throw new BadRequestException('Unknown filter.');
    const sortBy = SORTS[query.sort ?? ''] ? (query.sort as string) : 'activity';
    const descending = query.direction ? query.direction !== 'asc' : sortBy !== 'name' && sortBy !== 'type';

    // The period: a customer is in it when anything at all happened with them between the two moments.
    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(query.to) ? `${query.to}T23:59:59.999Z` : query.to) : null;
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime())) || (from && to && from > to))
      throw new BadRequestException('Invalid date range.');
    const inPeriod = (e: Entry) => (!from && !to) || e.activityAt.some((at) => (!from || at >= from.getTime()) && (!to || at <= to.getTime()));
    const includeArchived = query.includeArchived === 'true';
    const inSource = directory.entries.filter((e) => (!source || e.sourceIds.includes(source)) && inPeriod(e) && (includeArchived || !e.archived));
    const search = (query.search ?? '').trim().toLowerCase();
    const wanted = (Object.keys(FILTERS) as (keyof typeof FILTERS)[])
      .map((key) => [key, listOf(query[key])] as const)
      .filter(([, values]) => values.length > 0);
    const filtered = inSource.filter(
      (e) =>
        (!view || VIEWS[view](e.profile)) &&
        (!search || e.haystack.includes(search)) &&
        wanted.every(([key, values]) => values.includes(FILTERS[key](e.profile))),
    );
    const value = SORTS[sortBy];
    const sorted = [...filtered].sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
      const order = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
      return (descending ? -order : order) || a.name.localeCompare(b.name);
    });
    return { directory, inSource, sorted, sortBy, descending };
  }

  /**
   * The Dialer's Contacts search: customers matching by name, company, email or
   * number (digits anywhere in any of their numbers), those with a number first.
   * `onlyRepUserId` keeps it to the customers that person is the Customer Rep of.
   */
  async searchCallable(organizationId: string, search: string, onlyRepUserId?: string, limit = 20): Promise<CallableCustomer[]> {
    const directory = await this.compute(organizationId);
    const words = search.trim().toLowerCase();
    const digits = search.replace(/\D/g, '');
    const digitsOf = (phone?: string) => (phone ?? '').replace(/\D/g, '');
    const phonesOf = (e: Entry) => {
      const seen = new Set<string>();
      const phones: CallableCustomer['phones'] = [];
      for (const [number, label] of [[e.phone, undefined], ...e.people.map((p) => [p.phone, p.name] as const)] as const) {
        const tidy = (number ?? '').replace(/\s+/g, ' ').trim();
        const key = digitsOf(tidy);
        if (key.length < 6 || seen.has(key)) continue;
        seen.add(key);
        phones.push({ number: tidy, ...(label && label !== e.name ? { label } : {}) });
      }
      return phones;
    };
    const matches = directory.entries.filter(
      (e) =>
        !e.archived &&
        (!onlyRepUserId || e.repUserId === onlyRepUserId) &&
        ((!!words && e.haystack.includes(words)) || (digits.length >= 4 && [e.phone, ...e.people.map((p) => p.phone)].some((p) => digitsOf(p).includes(digits)))),
    );
    const latest = (e: Entry) => Math.max(0, ...e.activityAt);
    return matches
      .map((e) => ({ entry: e, phones: phonesOf(e) }))
      .sort((a, b) => Number(b.phones.length > 0) - Number(a.phones.length > 0) || latest(b.entry) - latest(a.entry))
      .slice(0, limit)
      .map(({ entry, phones }) => {
        const byDate = [...entry.deals].sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0));
        const deal = byDate.find((d) => d.status === 'open') ?? byDate[0];
        return {
          id: entry.id,
          name: entry.name,
          ...(entry.company ? { company: entry.company } : {}),
          phones,
          ...(deal ? { deal: { id: deal.id, ...(deal.name ? { name: deal.name } : {}) } } : {}),
        };
      });
  }

  async list(organizationId: string, query: CustomerQuery) {
    const { directory, inSource, sorted, sortBy, descending } = await this.select(organizationId, query);
    const sources: CustomerSource[] = directory.sources
      .filter(isCustomerSource)
      .map((s) => ({ ...s, customers: directory.entries.filter((e) => e.sourceIds.includes(s.id)).length }))
      // What is connected, plus anything disconnected that still holds customers.
      .filter((s) => s.customers > 0 || (s.active && s.provider !== BUILT_IN_PROVIDER))
      .sort((a, b) => b.customers - a.customers)
      .map(({ id, label, customers, active, canSync, lastSyncAt, lastError, schedule }) => ({
        id,
        label,
        customers,
        connected: active,
        canSync,
        lastSyncAt,
        lastError,
        schedule,
      }));

    const distinct = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));
    const count = (name: string) => inSource.filter((e) => VIEWS[name](e.profile)).length;
    const stats: CustomerStats = {
      total: inSource.length,
      openInquiries: count('open_inquiry'),
      existing: count('existing'),
      quotePending: count('quote_pending'),
      quotePendingValue: inSource.reduce((sum, e) => sum + e.profile.quotes.openValue, 0),
      paymentPending: count('payment_pending'),
      outstanding: inSource.reduce((sum, e) => sum + (e.profile.payment.outstanding ?? 0), 0),
      needsFollowUp: count('follow_up'),
      open: count('open'),
      notActioned: count('not_actioned'),
      noReply: count('no_reply'),
      noFollowUp: count('no_follow_up'),
      converted: count('converted'),
      lost: count('lost'),
    };
    const pageSize = Math.min(Math.max(Number(query.pageSize) || 25, 1), 100);
    const page = Math.max(Number(query.page) || 1, 1);
    return {
      sources,
      currency: directory.currency,
      // Over the selected source and period, before the other filters — the tiles are filters themselves.
      stats,
      // What the Owner and Inquiry-channel filters can offer: the values these customers really have.
      filterOptions: { owners: distinct(inSource.map((e) => e.profile.owner)), channels: distinct(inSource.map((e) => e.profile.inquiries.channel)) },
      total: sorted.length,
      page,
      pageSize,
      sort: sortBy,
      direction: descending ? 'desc' : 'asc',
      items: sorted.slice((page - 1) * pageSize, page * pageSize).map((e) => this.row(e, directory)),
      // A Gateway Payment (Square etc.) that matched nobody — stored, never
      // dropped, but needs a human to look at it (per the spec: never
      // auto-assigned to a guess). Newest first, capped: a review queue, not
      // an export.
      unmatchedGatewayPayments: directory.unmatchedGatewayPayments.slice(0, 50),
    };
  }

//   export pagseSize = async =>{
//     try{
// const Pagesizes = await create()
//     }
//     catch(err){    
//     }
//    }




  /** The board as a spreadsheet: every customer the query asks for (all pages), one line each, in the board's words. */
  async export(organizationId: string, query: CustomerQuery): Promise<string> {
    const { directory, sorted } = await this.select(organizationId, query);
    // A name or a company is typed by the customer: one that starts like a formula must not run when the file is opened.
    // A phone number ("+91 98400 12345") only looks like one: digits and separators can't run anything, so it stays as written.
    const safe = (value: unknown) => {
      const cell = text(value);
      if (/^[+\d][\d\s().-]*$/.test(cell)) return cell;
      return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
    };
    const day = (date?: Date) => (date ? date.toISOString().slice(0, 10) : '');
    const rows = sorted.map((e) => {
      const p = e.profile;
      const stage = (key: string) => p.stages.find((s) => s.key === key)?.label ?? '';
      return {
        Customer: safe(e.name),
        Company: safe(e.company),
        Email: safe(e.email),
        Phone: safe(e.phone),
        'Known to': directory.sources
          .filter((s) => e.sourceIds.includes(s.id))
          .map((s) => s.label)
          .join(' + '),
        Owner: safe(p.owner),
        Type: p.typeLabel,
        'Last activity': p.lastActivity?.label ?? '',
        'Last activity date': day(p.lastActivity?.at),
        Inquiry: stage('inquiry'),
        'Inquiry channel': safe(p.inquiries.channel),
        Quote: stage('quote'),
        'Quote number': safe(p.quotes.latest?.number),
        'Quote amount': p.quotes.latest ? p.quotes.latest.amount : '',
        Order: stage('order'),
        Orders: p.orders.count,
        'Order value': p.orders.totalValue,
        Payment: stage('payment'),
        Outstanding: p.payment.outstanding ?? '',
        Email_status: stage('email'),
        'Follow-up': stage('followUp'),
        'Follow-up date': day(p.followUp.nextAt),
        'Next step': p.nextAction.urgency === 'none' ? '' : p.nextAction.title,
        // Which of the statuses above the team chose itself, rather than the connected systems.
        'Set by hand': p.stages
          .filter((s) => s.manual)
          .map((s) => s.title)
          .join(', '),
        Currency: p.currency,
      };
    });
    const fields = [
      ...['Customer', 'Company', 'Email', 'Phone', 'Known to', 'Owner', 'Type', 'Last activity', 'Last activity date', 'Inquiry', 'Inquiry channel'],
      ...['Quote', 'Quote number', 'Quote amount', 'Order', 'Orders', 'Order value', 'Payment', 'Outstanding'],
      { label: 'Email status', value: 'Email_status' },
      ...['Follow-up', 'Follow-up date', 'Next step', 'Set by hand', 'Currency'],
    ];
    return new Parser({ fields }).parse(rows);
  }

  /**
   * Pulls the latest from the connected CRMs now (otherwise each syncs on its own schedule): the one
   * asked for, or every one that can be synced. One CRM failing doesn't stop the others.
   */
  async sync(organizationId: string, sourceId?: string) {
    const directory = await this.compute(organizationId);
    const wanted = directory.sources.filter((s) => s.canSync && (!sourceId || sourceId === 'all' || s.id === sourceId));
    if (wanted.length === 0)
      throw new BadRequestException(
        sourceId && sourceId !== 'all'
          ? 'That source can’t be synced. Check it on the Integrations page.'
          : 'No connected CRM can be synced. Connect one on the Integrations page first.',
      );
    const results = await Promise.all(
      wanted.map(async (source) => {
        try {
          // Square isn't a crm_data_sources row (see the synthesized entry
          // in compute()) — syncNow() wouldn't find it, so this one source
          // routes to the same reconciliation pass the Integrations page's
          // own 30-minute cron already uses, not a second sync mechanism.
          let result: Record<string, unknown> | undefined;
          if (source.provider === 'square') {
            await this.squareReconciliation.reconcileOrganization(organizationId);
            result = { status: 'ok' };
          } else if (source.provider === PANTHERAS_POS && this.pantherasPos) {
            await this.pantherasPos.sync(organizationId);
            result = { status: 'ok' };
          } else {
            result = (await this.dataSources.syncNow(organizationId, source.id)) as Record<string, unknown> | undefined;
          }
          const failed = result?.status === 'error';
          // A CRM read once a night (Hoops) says when it will be read instead: not a failure.
          const note = result?.status === 'deferred' ? text(result?.message) || undefined : undefined;
          return { source: source.label, ok: !failed, error: failed ? text(result?.error) || 'The sync failed.' : undefined, ...(note ? { note } : {}) };
        } catch (err) {
          this.logger.warn(`Sync of ${source.label} failed: ${(err as Error).message}`);
          return {
            source: source.label,
            ok: false,
            error: err instanceof BadRequestException ? err.message : 'The sync couldn’t be completed. Please try again in a minute.',
          };
        }
      }),
    );
    this.cache.delete(organizationId);
    this.paymentEvents?.notify(organizationId, 'crm-sync');
    return { results };
  }

  private async found(organizationId: string, id: string): Promise<{ entry: Entry; directory: Directory }> {
    const directory = await this.compute(organizationId);
    const entry = directory.entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundException('Customer not found.');
    return { entry, directory };
  }

  /** Who a customer id stands for — for what the team attaches to them (customer-workspace.service.ts). */
  async identity(organizationId: string, id: string) {
    const { entry } = await this.found(organizationId, id);
    // A To-Do task may name a record by HaiVE's id or by the CRM's own.
    const idsOf = (...kinds: Piece['kind'][]) =>
      entry.records
        .filter((p) => kinds.includes(p.kind))
        .flatMap((p) => [p.doc._id.toString(), text(p.doc.externalId)])
        .filter(Boolean);
    return { id: entry.id, name: entry.name, keys: entry.keys, emails: entry.emails, dealIds: idsOf('deal', 'enquiry'), quoteIds: idsOf('quote') };
  }

  /** What the connected systems say for one step of one customer now, ignoring any status the team set by hand. */
  async automaticStatus(organizationId: string, id: string, stage: StageKey): Promise<string | undefined> {
    const { entry } = await this.found(organizationId, id);
    const step = entry.profile.stages.find((s) => s.key === stage);
    return step ? (step.manual?.automaticStatus ?? (step.manual ? undefined : step.status)) : undefined;
  }

  /**
   * One quotation of one customer, in full — what a job is made from. Not found when the quotation
   * isn't that customer's (or is beyond what the panel lists).
   */
  async quotation(organizationId: string, customerId: string, quotationId: string) {
    const { entry, directory } = await this.found(organizationId, customerId);
    const document = this.documents(entry, directory).documents.find((d) => d.kind === 'quotation' && d.id === quotationId);
    if (!document) throw new NotFoundException('Quotation not found.');
    const record = entry.records.find((p) => p.kind === 'quote' && p.doc._id.toString() === quotationId);
    return {
      customer: { id: entry.id, keys: entry.keys, name: entry.name, company: entry.company, email: entry.email, phone: entry.phone },
      document,
      dealId: text(record?.doc.dealId) || undefined,
      currency: entry.profile.currency,
    };
  }

  /** Whose row each identity key is on today: a job keeps a customer's keys, not a row id. */
  async customerIds(organizationId: string): Promise<Map<string, string>> {
    const { entries } = await this.compute(organizationId);
    return new Map(entries.flatMap((entry) => entry.keys.map((key) => [key, entry.id] as [string, string])));
  }

  /**
   * A compact, read-only index of the organization's customers for background automation (remittance matching,
   * Gmail sync, follow-up planning in customer-automation/): who each customer is, their quotations with the payment
   * summary the shared calculation produced, and which email addresses belong to a customer. Reads the same cached
   * directory every screen reads; changes nothing.
   */
  async automationIndex(organizationId: string) {
    const { entries } = await this.compute(organizationId);
    const customers = entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      emails: entry.emails,
      keys: entry.keys,
      repUserId: entry.repUserId,
      archived: entry.archived,
      quotations: entry.profile.quotations.map((q) => ({ id: q.id, number: q.number, state: q.state, amount: q.amount, payment: entry.quotePayments[q.id] })),
      invoices: entry.profile.invoiceList.map((i) => {
        const record = entry.records.find((p) => p.kind === 'invoice' && p.doc._id.toString() === i.id);
        return { id: i.id, number: i.number, quotationId: text(record?.doc.quoteId) || undefined, amount: i.amount, outstanding: i.outstanding, status: i.status, dueDate: i.dueDate };
      }),
      externalIds: entry.records.map((p) => text(p.doc.externalId)).filter(Boolean),
    }));
    const customerOfQuote = new Map(customers.flatMap((c) => c.quotations.map((q) => [q.id, c.id] as [string, string])));
    const emailKeys = new Set(customers.flatMap((c) => c.emails));
    return { customers, customerOfQuote, emailKeys };
  }

  /** The customer a call is with: by the deal the call was linked to, else by the number dialled. */
  async customerForCall(organizationId: string, ref: { dealId?: string; phone?: string }): Promise<{ id: string; repUserId?: string } | null> {
    const { entries } = await this.compute(organizationId);
    const live = [...entries].sort((a, b) => Number(a.archived) - Number(b.archived));
    const dealId = text(ref.dealId);
    if (dealId) {
      const byDeal = live.find((e) => e.records.some((p) => p.doc._id?.toString() === dealId || text(p.doc.externalId) === dealId));
      if (byDeal) return { id: byDeal.id, repUserId: byDeal.repUserId };
    }
    const key = phoneKey(ref.phone);
    const byPhone = key ? live.find((e) => e.keys.includes(`p:${key}`)) : undefined;
    return byPhone ? { id: byPhone.id, repUserId: byPhone.repUserId } : null;
  }

  /**
   * Customers matching what someone typed — a name, company, email, phone number,
   * quotation or invoice number, deal name or a CRM's own id — each with what
   * matched, strongest first. Identity comes from the directory's matching
   * (links, email, phone): two customers who merely share a name stay two results.
   */
  async searchIdentities(organizationId: string, query: string, limit = 20) {
    const q = query.trim();
    if (q.length < 2) return [];
    const { entries } = await this.compute(organizationId);
    const words = q.toLowerCase();
    const email = emailKey(q);
    const digits = q.replace(/\D/g, '');
    const phone = digits.length >= 6 ? (digits.length >= 10 ? digits.slice(-10) : digits) : '';
    const STRENGTH: Record<string, number> = { email: 0, phone: 0, quotation: 1, invoice: 1, 'CRM id': 1, name: 2, company: 2, deal: 3 };
    const hits: { entry: Entry; matchedOn: string[] }[] = [];
    for (const entry of entries) {
      const matchedOn: string[] = [];
      if (email && entry.emails.includes(email)) matchedOn.push('email');
      else if (!email && words.includes('@') && entry.emails.some((e) => e.includes(words))) matchedOn.push('email');
      if (phone && entry.keys.some((k) => k.startsWith('p:') && (k.slice(2).endsWith(phone) || phone.endsWith(k.slice(2))))) matchedOn.push('phone');
      if (entry.profile.quotations.some((x) => lower(x.number) === words)) matchedOn.push('quotation');
      if (entry.profile.invoiceList.some((x) => lower(x.number) === words)) matchedOn.push('invoice');
      if (entry.records.some((p) => lower(p.doc.externalId) === words || p.doc._id?.toString() === q)) matchedOn.push('CRM id');
      if (!email && !phone && words.length >= 2) {
        if (lower(entry.name).includes(words)) matchedOn.push('name');
        if (entry.company && lower(entry.company).includes(words)) matchedOn.push('company');
        if (!matchedOn.length && entry.records.some((p) => (p.kind === 'deal' || p.kind === 'enquiry') && lower(p.doc.name).includes(words))) matchedOn.push('deal');
      }
      if (matchedOn.length) hits.push({ entry, matchedOn });
    }
    const strength = (h: { matchedOn: string[] }) => Math.min(...h.matchedOn.map((m) => STRENGTH[m] ?? 9));
    const latest = (e: Entry) => (e.activityAt.length ? Math.max(...e.activityAt) : 0);
    return hits
      .sort((a, b) => strength(a) - strength(b) || Number(a.entry.archived) - Number(b.entry.archived) || latest(b.entry) - latest(a.entry))
      .slice(0, limit)
      .map(({ entry, matchedOn }) => ({
        id: entry.id,
        name: entry.name,
        company: entry.company,
        email: entry.email,
        phone: entry.phone,
        matchedOn,
        typeLabel: entry.profile.typeLabel,
        orders: entry.profile.orders.count,
        lastActivityAt: entry.activityAt.length ? new Date(latest(entry)) : undefined,
        archived: entry.archived,
      }));
  }

  /**
   * What Customer 360° builds on for one customer: the panel's own detail, plus
   * the facts the panel doesn't show — every phone number (to find their calls),
   * their deals in full, how each record was tied to them, possible duplicates
   * kept apart, and the revenue of the business's other paying customers.
   */
  async intelligenceBasis(organizationId: string, id: string) {
    const { entry, directory } = await this.found(organizationId, id);
    const detail = await this.detail(organizationId, id);
    const sourceLabel = (sourceId?: string) => directory.sources.find((src) => src.id === sourceId)?.label;
    const phones = [...new Set(entry.keys.filter((k) => k.startsWith('p:')).map((k) => k.slice(2)))];
    const deals = entry.records
      .filter((p) => p.kind === 'deal' || p.kind === 'enquiry')
      .map((p) => ({
        id: p.doc._id.toString(),
        externalId: text(p.doc.externalId) || undefined,
        kind: p.kind,
        name: text(p.doc.name) || undefined,
        status: (['won', 'lost'].includes(lower(p.doc.dealStatus)) ? lower(p.doc.dealStatus) : 'open') as 'open' | 'won' | 'lost',
        value: amount(p.doc.monetaryValue),
        createdAt: asDate(p.doc.createdAt),
        expectedClosingDate: asDate(p.doc.expectedClosingDate),
        closedAt: asDate(p.doc.closedAt),
        lastActivityAt: asDate(p.doc.lastActivityAt),
        owner: text(p.doc.externalOwnerLabel) || undefined,
        leadSource: text(p.doc.leadSource) || undefined,
        lostReason: text(p.doc.lostReason) || undefined,
        source: sourceLabel(p.sourceId),
      }))
      .sort((a, b) => time(b.createdAt) - time(a.createdAt));

    // How each record was tied to this customer — the identity's evidence. A tie by
    // name alone is weak and shown as such; nothing is merged across businesses.
    const phoneSet = new Set(phones);
    const companyOf = companyKey(entry.company);
    const evidence = entry.records.map((p) => {
      const how = emailKey(p.identity.email) && entry.emails.includes(emailKey(p.identity.email))
        ? 'email'
        : phoneKey(p.identity.phone) && phoneSet.has(phoneKey(p.identity.phone))
          ? 'phone'
          : p.links.length
            ? 'linked'
            : companyOf && companyKey(p.identity.company) === companyOf
              ? 'company'
              : 'name';
      return { kind: p.kind, how, source: sourceLabel(p.sourceId), label: text(p.doc.quoteNumber) || text(p.doc.invoiceNumber) || text(p.doc.name) || p.identity.name || p.kind };
    });
    const tally = (how: string) => evidence.filter((e) => e.how === how).length;

    // Others that look alike (same company or name) but share no email or phone: kept apart, shown for a person to judge.
    const nameOf = lower(entry.name);
    const possibleDuplicates = directory.entries
      .filter((other) => other.id !== entry.id && !other.keys.some((k) => entry.keys.includes(k)))
      .map((other) => {
        const sameCompany = !!companyOf && companyKey(other.company) === companyOf;
        const sameName = !!nameOf && nameOf.length >= 4 && lower(other.name) === nameOf;
        return { other, reason: sameCompany && sameName ? 'Same name and company' : sameCompany ? 'Same company' : sameName ? 'Same name' : '' };
      })
      .filter((d) => d.reason)
      .slice(0, 5)
      .map(({ other, reason }) => ({ id: other.id, name: other.name, company: other.company, email: other.email, phone: other.phone, reason }));

    const dated = entry.activityAt.filter((at) => at > 0);
    return {
      detail,
      keys: entry.keys,
      emails: entry.emails,
      phones,
      deals,
      firstSeenAt: dated.length ? new Date(Math.min(...dated)) : undefined,
      lastActivityAt: dated.length ? new Date(Math.max(...dated)) : undefined,
      peerRevenues: directory.entries.filter((e) => !e.archived && e.profile.orders.count > 0).map((e) => e.profile.orders.totalValue),
      identity: {
        records: evidence.length,
        byEmail: tally('email'),
        byPhone: tally('phone'),
        byLink: tally('linked'),
        byCompany: tally('company'),
        byNameOnly: tally('name'),
        weak: evidence.filter((e) => e.how === 'company' || e.how === 'name').slice(0, 10),
      },
      possibleDuplicates,
      factsHash: entry.factsHash,
      sources: directory.sources.filter((src) => isCustomerSource(src) && entry.sourceIds.includes(src.id)).map((src) => ({ label: src.label, lastSyncAt: src.lastSyncAt, lastError: src.lastError })),
    };
  }

  /**
   * Customer Growth (customer-growth/, additive): every customer of the organization with the records its
   * purchase history, reorder prediction and follow-ups are worked out from — the same cached directory, the
   * same matching and the same orders the Customers page shows, never a second derivation. Read-only.
   * `onlyId` narrows it to one customer (404 when that id is not a customer of this organization).
   */
  async growthBasis(organizationId: string, onlyId?: string): Promise<{ currency: string; customers: GrowthCustomerBasis[] }> {
    const directory = await this.compute(organizationId);
    const entries = onlyId ? [(await this.found(organizationId, onlyId)).entry] : directory.entries;
    const quoteState = (q: Doc): GrowthQuoteRecord['state'] =>
      lower(q.clientApprovalStatus) === 'approved'
        ? 'accepted'
        : lower(q.clientApprovalStatus) === 'rejected'
          ? 'rejected'
          : lower(q.quoteStatus) === 'draft'
            ? 'draft'
            : 'sent';
    return {
      currency: directory.currency,
      customers: entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        company: entry.company,
        keys: entry.keys,
        archived: entry.archived,
        repUserId: entry.repUserId,
        repName: entry.repName ?? entry.profile.owner,
        currency: entry.profile.currency,
        minimumMarkupPct: entry.minimumMarkupPct,
        salesDiscountPct: entry.salesDiscountPct,
        orders: datedForGrowth(entry.profile.orderList, entry.records),
        payment: entry.profile.payment,
        quotes: entry.records
          .filter((p) => p.kind === 'quote')
          .map(({ doc: q, date }) => ({
            id: q._id.toString(),
            number: text(q.quoteNumber) || undefined,
            name: text(q.quoteName) || undefined,
            date,
            amount: amount(q.quoteAmount),
            state: quoteState(q),
            expiresAt: asDate(q.expirationDate),
            taxLines: Array.isArray(q.taxes) ? (q.taxes as Doc[]).map((t) => amount(t?.amount)) : [],
            taxAmount: amount(q.taxAmount),
            ownerUserId: text(q.ownerUserId) || undefined,
            items: (Array.isArray(q.items) ? (q.items as Doc[]) : [])
              .map((i) => ({
                productId: text(i.productId) || undefined,
                description: text(i.description),
                quantity: amount(i.quantity),
                unitPrice: amount(i.unitPrice),
                discount: amount(i.discount),
                taxRate: amount(i.taxRate),
                lineSubtotal: amount(i.lineSubtotal),
                lineTotal: amount(i.lineTotal),
              }))
              .filter((i) => i.description || i.productId),
          })),
        invoices: entry.records
          .filter((p) => p.kind === 'invoice')
          .map(({ doc: i, date }) => ({
            id: i._id.toString(),
            number: text(i.invoiceNumber) || undefined,
            date,
            value: amount(i.currentValue),
            cost: typeof i.costAmount === 'number' ? i.costAmount : undefined,
            quotationId: text(i.quoteId) || undefined,
          })),
      })),
    };
  }

  /** What the team wrote, set itself to do and attached, as timeline entries. */
  private async workspaceEvents(organizationId: string, entry: Entry): Promise<TimelineEvent[]> {
    const theirs = { organizationId, customerKeys: { $in: entry.keys } };
    const newest = (collection: string, filter: Doc, projection: Doc, by: string) =>
      this.connection
        .collection(collection)
        .find(filter, { projection })
        .sort({ [by]: -1 })
        .limit(WORKSPACE_EVENT_LIMIT)
        .toArray();
    const [notes, tasks, files, statuses, jobs] = await Promise.all([
      newest(NOTES_COLLECTION, theirs, { body: 1, createdByName: 1, createdAt: 1 }, 'createdAt'),
      newest(TASKS_COLLECTION, theirs, { title: 1, status: 1, createdAt: 1, completedAt: 1, createdByName: 1 }, 'createdAt'),
      newest(
        `${FILES_BUCKET}.files`,
        { 'metadata.organizationId': organizationId, 'metadata.customerKeys': { $in: entry.keys } },
        { filename: 1, uploadDate: 1, 'metadata.uploadedByName': 1 },
        'uploadDate',
      ),
      newest(STATUSES_COLLECTION, theirs, { history: 1 }, 'updatedAt'),
      newest(JOBS_COLLECTION, theirs, { number: 1, quotationNumber: 1, createdAt: 1, createdByName: 1 }, 'createdAt'),
    ]);
    const by = (name: unknown) => (text(name) ? ` by ${text(name)}` : '');
    const short = (value: unknown) => (text(value).length > MESSAGE_PREVIEW ? `${text(value).slice(0, MESSAGE_PREVIEW).trimEnd()}…` : text(value));
    const events: TimelineEvent[] = [];
    for (const note of notes) {
      const at = asDate(note.createdAt);
      if (at) events.push({ at, kind: 'comment', title: `Comment${by(note.createdByName)}`, detail: short(note.body) });
    }
    for (const task of tasks) {
      const [added, done] = [asDate(task.createdAt), asDate(task.completedAt)];
      if (added)
        events.push({ at: added, kind: 'task', title: `Follow-up set${by(task.createdByName)}`, detail: short(task.title), attention: task.status === 'open' });
      if (done && task.status === 'done') events.push({ at: done, kind: 'task', title: 'Follow-up done', detail: short(task.title) });
    }
    for (const file of files) {
      const at = asDate(file.uploadDate);
      if (at) events.push({ at, kind: 'file', title: `File added${by(file.metadata?.uploadedByName)}`, detail: text(file.filename) });
    }
    // A quotation the team decided to produce.
    for (const job of jobs) {
      const at = asDate(job.createdAt);
      if (at)
        events.push({
          at,
          kind: 'job',
          title: `Job ${text(job.number)} created${by(job.createdByName)}`,
          ...(text(job.quotationNumber) ? { detail: `From quotation ${text(job.quotationNumber)}` } : {}),
        });
    }
    // Every status set by hand, and every return to automatic.
    for (const change of statuses.flatMap((doc) => (Array.isArray(doc.history) ? (doc.history as Doc[]) : []))) {
      const at = asDate(change.at);
      const stage = text(change.stage) as StageKey;
      if (!at || !(stage in STAGE_OPTIONS)) continue;
      const choice = STAGE_OPTIONS[stage].find((o) => o.status === text(change.status));
      events.push({
        at,
        kind: 'status',
        title: choice ? `${STAGE_TITLE[stage]} set to ${choice.label}${by(change.byName)}` : `${STAGE_TITLE[stage]} set back to automatic${by(change.byName)}`,
      });
    }
    return events;
  }

  /** Everything that happened with one customer: the timeline, the emails and follow-ups themselves, and how fast each side replies. */
  private async activity(organizationId: string, entry: Entry) {
    const [{ emails, followUps }, workspace] = await Promise.all([
      this.mail.loadEmails(organizationId, entry.emails),
      this.workspaceEvents(organizationId, entry),
    ]);
    const now = new Date();
    const timeline = [...entry.profile.events, ...emailTimelineEvents(emails), ...followUpTimelineEvents(followUps, now), ...workspace]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, TIMELINE_LIMIT)
      .map(({ at, kind, title, detail, amount: value, attention }) => ({
        at,
        kind,
        title,
        ...(detail ? { detail } : {}),
        ...(value ? { amount: value } : {}),
        ...(attention ? { attention: true } : {}),
      }));
    const speeds = emailReplySpeeds(emails);
    const rounded = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
    return {
      timeline,
      customerRepliesInDays: rounded(speeds.customerRepliesInDays),
      weReplyInHours: rounded(speeds.weReplyInHours),
      emails: [...emails]
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .slice(0, EMAIL_LIST_LIMIT)
        .map(({ id, direction, at, subject, needsReply, conversationId, preview, aiSummary, intent, sentiment, mailbox }): CustomerEmail => ({
          id,
          direction,
          at,
          subject,
          needsReply: !!needsReply,
          ...(conversationId ? { conversationId } : {}),
          ...(preview ? { preview } : {}),
          ...(aiSummary ? { aiSummary } : {}),
          ...(intent ? { intent } : {}),
          ...(sentiment ? { sentiment } : {}),
          ...(mailbox ? { mailbox } : {}),
        })),
      followUps: [...followUps]
        .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())
        .map((f): CustomerFollowUp => ({ ...f, due: f.status === 'pending' && f.dueDate.getTime() <= now.getTime() })),
    };
  }

  /** The customer's quotations and invoices in full, and the chains that connect their records. */
  private documents(entry: Entry, directory: Directory) {
    const sourceLabel = (id?: string) => directory.sources.find((s) => s.id === id)?.label;
    const party = (identity: MatchIdentity): DocumentParty => ({
      company: text(identity.company) || undefined,
      contact: text(identity.name) || undefined,
      email: emailKey(identity.email) || undefined,
      phone: text(identity.phone) || undefined,
    });
    const piece = (kind: Piece['kind'], id: string) => entry.records.find((p) => p.kind === kind && p.doc._id.toString() === id);
    return buildCustomerDocuments({
      currency: entry.profile.currency,
      // Only the latest inquiry can still be open; the profile says whether it is.
      inquiries: entry.enquiries.map((e, index) => ({ ...e, open: index === 0 && entry.profile.inquiries.open })),
      deals: entry.deals,
      quotations: entry.profile.quotations.map((line) => {
        const record = piece('quote', line.id);
        const dealId = text(record?.doc.dealId) || undefined;
        // A quotation made in HaiVE carries its own lines, on Quote.items (quote.schema.ts) — not
        // "lineItems"; that field name never existed on the schema, so this always read an empty
        // array until now, silently hiding every native quote's items from the Job panel/board's
        // own Product Information section. A CRM may keep them on the deal the quotation was
        // raised from instead (Pantheras does): those are then the quotation's items.
        const own: Doc[] = Array.isArray(record?.doc.items) ? record.doc.items : [];
        const onDeal: Doc[] = own.length === 0 && dealId ? ((piece('deal', dealId)?.doc.products as Doc[] | undefined) ?? []) : [];
        const charge = (kind: DocumentCharge['kind'], rows: unknown) =>
          (Array.isArray(rows) ? (rows as Doc[]) : []).map((row): DocumentCharge => ({
            kind,
            name: text(row?.name) || (kind === 'tax' ? 'Tax' : 'Fee'),
            amount: amount(row?.amount),
          }));
        return {
          line,
          dealId,
          source: sourceLabel(record?.sourceId),
          preparedFor: party(record?.identity ?? {}),
          lines:
            own.length > 0
              ? own
                  .filter((item) => text(item?.description))
                  .map((item) => ({
                    description: text(item.description),
                    quantity: amount(item.quantity),
                    unitPrice: amount(item.unitPrice),
                    total: amount(item.lineTotal),
                  }))
              : (Array.isArray(onDeal) ? onDeal : [])
                  .filter((item) => text(item?.name))
                  .map((item) => ({
                    description: text(item.name),
                    ...(text(item.description) ? { detail: text(item.description) } : {}),
                    quantity: amount(item.quantity),
                    unitPrice: amount(item.unitPrice),
                    total: amount(item.total),
                  })),
          linesFrom: own.length > 0 ? ('document' as const) : ('deal' as const),
          charges: [...charge('tax', record?.doc.taxes), ...charge('fee', record?.doc.fees)],
          payments: entry.payments.filter((p) => p.quotationId === line.id).map(({ date, amount: paid }) => ({ date, amount: paid })),
          payment: entry.quotePayments[line.id],
          job: entry.jobs.find((job) => job.quotationId === line.id),
        };
      }),
      invoices: entry.profile.invoiceList.map((line) => {
        const record = piece('invoice', line.id);
        return {
          line,
          quotationId: text(record?.doc.quoteId) || undefined,
          dealId: text(record?.doc.dealId) || undefined,
          source: sourceLabel(record?.sourceId),
          preparedFor: party(record?.identity ?? {}),
        };
      }),
    });
  }

  private async savedAnalysis(organizationId: string, entry: Entry): Promise<CustomerAnalysis | null> {
    const saved = await this.connection.collection('customer_analyses').findOne({ organizationId, customerId: entry.id });
    if (!saved) return null;
    return {
      ...(saved.result as Omit<CustomerAnalysis, 'generatedAt' | 'stale'>),
      generatedAt: saved.generatedAt as Date,
      stale: saved.factsHash !== entry.factsHash,
    };
  }

  async detail(organizationId: string, id: string): Promise<CustomerDetail> {
    const { entry, directory } = await this.found(organizationId, id);
    const [activity, analysis] = await Promise.all([this.activity(organizationId, entry), this.savedAnalysis(organizationId, entry)]);
    return {
      ...this.row(entry, directory),
      people: entry.people,
      address: entry.address,
      statusOptions: STATUS_OPTIONS,
      inquiry: entry.inquiry,
      quotations: entry.profile.quotations,
      invoiceList: entry.profile.invoiceList,
      ...this.documents(entry, directory),
      comparison: entry.profile.comparison,
      gaps: entry.profile.gaps,
      ...activity,
      analysis,
      gatewayPayments: [...entry.gatewayPayments].sort((a, b) => b.date.getTime() - a.date.getTime()),
      crmFollowUps: entry.crmFollowUps,
      quotePayments: entry.quotePayments,
    };
  }

  /** Everything the AI is told about one customer. No contact details: it needs the story, not the address book. */
  private facts(
    entry: Entry,
    directory: Directory,
    activity: { timeline: TimelineEvent[]; customerRepliesInDays: number | null; weReplyInHours: number | null },
  ) {
    const p = entry.profile;
    return {
      currency: p.currency,
      customer: {
        name: entry.name,
        company: entry.company ?? null,
        type: p.typeLabel,
        typeReason: p.typeReason,
        active: p.active,
        pipelineStatus: p.crm.label,
      },
      recordsFrom: directory.sources.filter((s) => entry.sourceIds.includes(s.id)).map((s) => s.label),
      currentInquiry: entry.inquiry
        ? {
            received: entry.inquiry.receivedAt,
            stillOpen: p.inquiries.open,
            whatTheCustomerWrote: entry.inquiry.fields,
            inquiriesFromThisCustomer: p.inquiries.count,
          }
        : null,
      orders: p.orders,
      quotations: p.quotations.slice(0, 10).map(({ number, name, date, amount: value, stateLabel, expiresAt }) => ({
        number,
        name,
        date,
        amount: value,
        status: stateLabel,
        validUntil: expiresAt,
      })),
      invoices: p.invoiceList.slice(0, 10).map(({ number, date, amount: value, statusLabel, paid, outstanding, dueDate, overdue, cost, marginPct }) => ({
        number,
        date,
        amount: value,
        status: statusLabel,
        paid,
        outstanding,
        dueDate,
        overdue,
        cost,
        marginPct,
      })),
      payment: p.payment,
      previousOrderAgainstCurrent: p.comparison,
      email: { ...p.mail, customerUsuallyRepliesInDays: activity.customerRepliesInDays, weUsuallyReplyInHours: activity.weReplyInHours },
      whereItStands: { flags: p.flags, nextAction: p.nextAction },
      missingOrConflicting: p.gaps,
      // The team's own comments, tasks and file names stay out: they may hold contact details, and are not the customer's story.
      recentActivity: activity.timeline.filter((e) => !['comment', 'task', 'file', 'status'].includes(e.kind)).slice(0, 25),
      // What the team itself says about a step, where it differs from the connected systems: it is the more recent word.
      setByTheTeam: p.stages.filter((s) => s.manual).map((s) => ({ step: s.title, status: s.manual!.label, systemsSay: s.manual!.automatic })),
    };
  }

  /** The AI's reading of one customer. Reuses the saved one unless the facts changed or a refresh is asked for. */
  async analyze(caller: JwtPayload, id: string, refresh: boolean): Promise<CustomerAnalysis> {
    const organizationId = caller.organizationId;
    const { entry, directory } = await this.found(organizationId, id);
    const existing = await this.savedAnalysis(organizationId, entry);
    if (existing && !existing.stale && !refresh) return existing;
    const activity = await this.activity(organizationId, entry);

    // Billed like every other button-triggered AI action: reserve first (a
    // hard stop when there are no credits), settle on success, release on failure.
    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, caller.sub), caller.sub, requestId, 'customer-analysis');
    let result: Omit<CustomerAnalysis, 'generatedAt' | 'stale'>;
    try {
      const token = this.jwt.sign({ sub: caller.sub, organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<Omit<CustomerAnalysis, 'generatedAt' | 'stale'>>(
          `${this.pythonAgentUrl}/customers/analyze`,
          { ...this.facts(entry, directory, activity), request_id: requestId },
          { headers: { Authorization: `Bearer ${token}` }, timeout: 90_000 },
        ),
      );
      await this.reservations.settle(requestId);
      result = data;
    } catch (err) {
      await this.reservations.release(requestId);
      this.logger.error(`Customer analysis failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('The AI analysis couldn’t be completed right now. Please try again in a minute.');
    }
    const generatedAt = new Date();
    await this.connection
      .collection('customer_analyses')
      .updateOne(
        { organizationId, customerId: id },
        { $set: { organizationId, customerId: id, result, factsHash: entry.factsHash, generatedAt, generatedBy: caller.sub } },
        { upsert: true },
      );
    entry.aiSummary = result.summary || undefined;
    return { ...result, generatedAt, stale: false };
  }
}
