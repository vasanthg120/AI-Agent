import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { PaymentEvents } from '../common/payments/payment-events';
import { assertPublicHttpUrl } from '../common/security/ssrf-guard';
import {
  ACCOUNTING_PROVIDERS,
  AccountingInvoiceRecord,
  AccountingPaymentRecord,
  AccountingProvider,
  myobContactEmails,
  normalizeMyobInvoices,
  normalizeMyobPayments,
  normalizeXeroInvoices,
  normalizeXeroPayments,
  normalizeZohoBooksInvoices,
  normalizeZohoBooksPayments,
  xeroContactEmails,
  zohoBooksContactEmails,
} from '../customer-intelligence/accounting-payments';
import { CustomerDirectoryService } from '../customer-intelligence/customer-directory.service';
import { emailKey } from '../customer-intelligence/customer-matching';
import { IntegrationsService } from '../integrations/integrations.service';

export const ACCOUNTING_PAYMENTS = 'accounting_payment_transactions';
export const ACCOUNTING_INVOICES = 'accounting_invoices';
export const ACCOUNTING_SYNC_STATE = 'accounting_sync_state';

type Doc = Record<string, any>;
type Auth = NonNullable<Awaited<ReturnType<IntegrationsService['resolveAuth']>>>;

const XERO_API = 'https://api.xero.com/api.xro/2.0';
const DAY = 86_400_000;
/** First sync of a newly connected ledger reads this far back; later runs read what changed since the last success. */
const FIRST_SYNC_DAYS = 180;
/** Re-read overlap, so a record edited while a run was in progress is never skipped (re-reads are idempotent upserts). */
const OVERLAP_MS = DAY;
/** Zoho Books' list filters by payment date only: a payment edited later is caught by re-reading this window. */
const ZOHO_REREAD_DAYS = 45;
/** Hard caps per run (one request at a time). What is left is read on the next run from the saved checkpoint. */
const MAX_PAGES = 10;
const PAGE_PAUSE_MS = 1_100; // Xero allows 60 calls a minute per tenant; MYOB and Zoho are similar or looser.
const LEASE_MS = 15 * 60_000;

export interface AccountingSyncResult {
  provider: AccountingProvider;
  status: 'ok' | 'not_connected' | 'needs_reauth' | 'incomplete_setup' | 'busy' | 'error' | 'rate_limited';
  payments: number;
  invoices: number;
  message?: string;
}

class RateLimited extends Error {}

/**
 * Reads customer payments and receivable invoices from the connected accounting ledgers — Xero, Zoho Books, MYOB
 * AccountRight — into Haive (`accounting_payment_transactions`, `accounting_invoices`), where the customer directory
 * reads them through the shared payment adapter (payment-sources.ts). Read-only towards the providers: GET requests
 * only, with the read scopes the connections already hold. Auth and token refresh are IntegrationsService.resolveAuth's
 * (a dead refresh marks the connection needs_reauth there).
 *
 * None of these three ledgers is wired for webhooks here, so this is incremental polling: hourly, by each provider's
 * own modified-since filter, from a saved checkpoint, one request at a time with a pause between pages and a page cap
 * per run. Every write is an upsert keyed on the provider's own id, so re-reading (overlap, retries, a manual run, two
 * servers) can never create a duplicate. A run holds a lease per organization+provider so two never overlap.
 */
@Injectable()
export class AccountingPaymentsService {
  private readonly logger = new Logger(AccountingPaymentsService.name);
  private indexesReady = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private integrations: IntegrationsService,
    private http: HttpService,
    @Optional() private directory?: CustomerDirectoryService,
    @Optional() private paymentEvents?: PaymentEvents,
  ) {}

  private async ensureIndexes() {
    if (this.indexesReady) return;
    await Promise.all([
      this.connection.collection(ACCOUNTING_PAYMENTS).createIndex({ organizationId: 1, provider: 1, providerPaymentId: 1 }, { unique: true }),
      this.connection.collection(ACCOUNTING_PAYMENTS).createIndex({ organizationId: 1, invoiceNumber: 1 }),
      this.connection.collection(ACCOUNTING_INVOICES).createIndex({ organizationId: 1, provider: 1, providerInvoiceId: 1 }, { unique: true }),
      this.connection.collection(ACCOUNTING_INVOICES).createIndex({ organizationId: 1, invoiceNumber: 1 }),
      this.connection.collection(ACCOUNTING_SYNC_STATE).createIndex({ organizationId: 1, provider: 1 }, { unique: true }),
    ]);
    this.indexesReady = true;
  }

  @Cron('15 * * * *')
  @ReportsJobFailures('accounting_payments_sync')
  async syncAll(): Promise<void> {
    for (const provider of ACCOUNTING_PROVIDERS) {
      const organizationIds = await this.integrations.listConnectedOrganizationIds(provider);
      for (const organizationId of organizationIds) {
        try {
          await this.syncOrganization(organizationId, provider);
        } catch (err) {
          reportJobFailure(err, 'accounting_payments_sync', organizationId);
          this.logger.error(`Accounting sync (${provider}) failed for org ${organizationId}: ${(err as Error).message}`);
        }
      }
    }
  }

  /** One organization, one ledger. Safe to call at any time (manual "Sync now", the hourly run, a retry). */
  async syncOrganization(organizationId: string, provider: AccountingProvider, now = new Date()): Promise<AccountingSyncResult> {
    await this.ensureIndexes();
    const state = this.connection.collection(ACCOUNTING_SYNC_STATE);
    const empty = { provider, payments: 0, invoices: 0 };
    // Lease: only one run per organization+provider at a time, across servers. A crashed run's lease simply expires.
    await state.updateOne({ organizationId, provider }, { $setOnInsert: { organizationId, provider, createdAt: now } }, { upsert: true });
    const claimed = await state.findOneAndUpdate(
      { organizationId, provider, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), lastRunAt: now } },
      { returnDocument: 'after' },
    );
    if (!claimed) return { ...empty, status: 'busy', message: 'A sync for this ledger is already running.' };

    const finish = async (result: AccountingSyncResult, checkpoint?: Date) => {
      await state.updateOne(
        { organizationId, provider },
        {
          $set: {
            lastStatus: result.status,
            lastMessage: result.message ?? null,
            ...(result.status === 'ok' ? { lastSuccessAt: now, lastCounts: { payments: result.payments, invoices: result.invoices } } : {}),
            ...(checkpoint ? { checkpoint } : {}),
          },
          $unset: { leaseUntil: '' },
        },
      );
      if (result.payments + result.invoices > 0) {
        this.directory?.invalidate(organizationId);
        this.paymentEvents?.notify(organizationId, 'gateway-payment');
      }
      return result;
    };

    const auth = await this.integrations.resolveAuth(organizationId, provider);
    if (!auth) return finish({ ...empty, status: 'not_connected', message: 'Not connected.' });
    if (!auth.credentials.accessToken) return finish({ ...empty, status: 'needs_reauth', message: 'The connection needs to be authorised again.' });
    const setupGap =
      provider === 'xero' && !auth.oauthMeta?.tenantId
        ? 'Choose which Xero organisation to use.'
        : provider === 'zohobooks' && !auth.oauthMeta?.booksOrganizationId
          ? 'Choose which Zoho Books organisation to use.'
          : provider === 'myob' && !auth.secondaryCredentials
            ? 'Enter the MYOB company file username and password.'
            : undefined;
    if (setupGap) return finish({ ...empty, status: 'incomplete_setup', message: setupGap });

    const previous = claimed.checkpoint instanceof Date ? claimed.checkpoint : undefined;
    const since = previous ? new Date(previous.getTime() - OVERLAP_MS) : new Date(now.getTime() - FIRST_SYNC_DAYS * DAY);
    const baseCurrency = await this.orgCurrency(organizationId);
    try {
      const read =
        provider === 'xero'
          ? await this.readXero(organizationId, auth, since)
          : provider === 'zohobooks'
            ? await this.readZohoBooks(organizationId, auth, since, baseCurrency)
            : await this.readMyob(organizationId, auth, since, baseCurrency);
      const [payments, invoices] = await Promise.all([this.store(ACCOUNTING_PAYMENTS, read.payments, 'providerPaymentId', now), this.store(ACCOUNTING_INVOICES, read.invoices, 'providerInvoiceId', now)]);
      // A run cut short by the page cap resumes from the last record it saw, never from "now".
      const checkpoint = read.complete ? now : (read.lastModified ?? previous);
      return finish({ provider, status: 'ok', payments, invoices, ...(read.complete ? {} : { message: 'More records remain; the next run continues.' }) }, checkpoint);
    } catch (err) {
      if (err instanceof RateLimited) return finish({ ...empty, status: 'rate_limited', message: 'The provider asked Haive to slow down; the next run continues.' });
      const status = (err as { response?: { status?: number } }).response?.status;
      const message = status === 401 || status === 403 ? `The provider refused access (HTTP ${status}). Reconnect it, or check its permissions.` : `Sync failed: ${(err as Error).message}`.slice(0, 300);
      return finish({ ...empty, status: status === 401 ? 'needs_reauth' : 'error', message });
    }
  }


// const [payment ,invoice]
  /** Every ledger's sync state for this organization (for the sync status view). */
  async states(organizationId: string): Promise<Record<string, unknown>[]> {
    return this.connection.collection(ACCOUNTING_SYNC_STATE).find({ organizationId }, { projection: { _id: 0, leaseUntil: 0 } }).toArray();
  }

  // ---- provider reads --------------------------------------------------------------------------------------------

  private async get(url: string, headers: Record<string, string>, params?: Record<string, string | number>): Promise<Doc> {
    await assertPublicHttpUrl(url);
    try {
      const { data } = await firstValueFrom(this.http.get<Doc>(url, { headers: { Accept: 'application/json', ...headers }, params, timeout: 30_000 }));
      return data ?? {};
    } catch (err) {
      if ((err as { response?: { status?: number } }).response?.status === 429) throw new RateLimited('429');
      throw err;
    }
  }

  private pause() {
    return process.env.NODE_ENV === 'test' ? Promise.resolve() : new Promise((r) => setTimeout(r, PAGE_PAUSE_MS));
  }

  private async readXero(organizationId: string, auth: Auth, since: Date) {
    const headers = { Authorization: `Bearer ${auth.credentials.accessToken}`, 'Xero-tenant-id': String(auth.oauthMeta?.tenantId), 'If-Modified-Since': since.toISOString() };
    const rawPayments: Doc[] = [];
    const rawInvoices: Doc[] = [];
    let complete = true;
    let lastModified: Date | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await this.get(`${XERO_API}/Payments`, headers, { page, order: 'UpdatedDateUTC ASC' });
      const rows = Array.isArray(body.Payments) ? body.Payments : [];
      rawPayments.push(...rows);
      if (rows.length < 100) break;
      if (page === MAX_PAGES) complete = false;
      await this.pause();
    }
    for (let page = 1; page <= MAX_PAGES; page++) {
      await this.pause();
      const body = await this.get(`${XERO_API}/Invoices`, headers, { page, where: 'Type=="ACCREC"', order: 'UpdatedDateUTC ASC', summaryOnly: 'true' });
      const rows = Array.isArray(body.Invoices) ? body.Invoices : [];
      rawInvoices.push(...rows);
      if (rows.length < 100) break;
      if (page === MAX_PAGES) complete = false;
    }
    // Contact emails: Xero's payment/invoice only carries ContactID + Name. Read them in batches of 50 ids.
    const contactIds = [...new Set([...rawPayments.map((p) => p?.Invoice?.Contact?.ContactID), ...rawInvoices.map((i) => i?.Contact?.ContactID)].filter((v): v is string => typeof v === 'string' && !!v))];
    const emails = new Map<string, string>();
    for (let i = 0; i < contactIds.length && i < 500; i += 50) {
      await this.pause();
      const body = await this.get(`${XERO_API}/Contacts`, { Authorization: headers.Authorization, 'Xero-tenant-id': headers['Xero-tenant-id'] }, { IDs: contactIds.slice(i, i + 50).join(',') });
      for (const [k, v] of xeroContactEmails(Array.isArray(body.Contacts) ? body.Contacts : [])) emails.set(k, v);
    }
    const payments = normalizeXeroPayments(organizationId, rawPayments, emails);
    const invoices = normalizeXeroInvoices(organizationId, rawInvoices, emails);
    if (!complete) lastModified = latest([...payments.map((p) => p.providerUpdatedAt), ...invoices.map((i) => i.providerUpdatedAt)]);
    return { payments, invoices, complete, lastModified };
  }

  private async readZohoBooks(organizationId: string, auth: Auth, since: Date, baseCurrency?: string) {
    const base = (auth.baseUrl ?? '').replace(/\/$/, '');
    const headers = { Authorization: `Zoho-oauthtoken ${auth.credentials.accessToken}` };
    const org = { organization_id: String(auth.oauthMeta?.booksOrganizationId) };
    // The organization's base currency, as Zoho Books states it (what bcy_amount is in).
    let currency = baseCurrency;
    try {
      const body = await this.get(`${base}/organizations/${org.organization_id}`, headers, org);
      currency = String(body?.organization?.currency_code || currency || '');
    } catch {
      // fall back to the Haive organization's currency, or none (then nothing is counted)
    }
    const from = new Date(Math.min(since.getTime(), Date.now() - ZOHO_REREAD_DAYS * DAY)).toISOString().slice(0, 10);
    const list = async (path: string, key: string, extra: Record<string, string>) => {
      const rows: Doc[] = [];
      let complete = true;
      for (let page = 1; page <= MAX_PAGES; page++) {
        await this.pause();
        const body = await this.get(`${base}/${path}`, headers, { ...org, ...extra, page, per_page: 200 });
        rows.push(...(Array.isArray(body[key]) ? body[key] : []));
        if (!body?.page_context?.has_more_page) break;
        if (page === MAX_PAGES) complete = false;
      }
      return { rows, complete };
    };
    const payments = await list('customerpayments', 'customerpayments', { date_start: from, sort_column: 'date' });
    const invoices = await list('invoices', 'invoices', { date_start: from, sort_column: 'date' });
    const contacts = await list('contacts', 'contacts', { contact_type: 'customer' });
    // A payment applied to several invoices: its detail says how much went to each.
    const details = new Map<string, Doc>();
    for (const p of payments.rows.filter((r) => String(r.invoice_numbers ?? '').includes(',')).slice(0, 50)) {
      await this.pause();
      const body = await this.get(`${base}/customerpayments/${encodeURIComponent(String(p.payment_id))}`, headers, org);
      if (body?.payment) details.set(String(p.payment_id), body.payment);
    }
    const emails = zohoBooksContactEmails(contacts.rows);
    return {
      payments: normalizeZohoBooksPayments(organizationId, payments.rows, { baseCurrency: currency, emails, details }),
      invoices: normalizeZohoBooksInvoices(organizationId, invoices.rows, currency).map((i) => (i.contactId && !i.contactEmail && emails.get(i.contactId) ? withKey(i, emails.get(i.contactId)!) : i)),
      complete: payments.complete && invoices.complete,
      lastModified: undefined,
    };
  }

  private async readMyob(organizationId: string, auth: Auth, since: Date, baseCurrency?: string) {
    const base = (auth.baseUrl ?? '').replace(/\/$/, '');
    const creds = auth.secondaryCredentials!;
    const headers = {
      Authorization: `Bearer ${auth.credentials.accessToken}`,
      'x-myobapi-key': String(auth.oauthMeta?.myobClientId ?? ''),
      'x-myobapi-version': 'v2',
      'x-myobapi-cftoken': Buffer.from(`${creds.username}:${creds.password}`).toString('base64'),
    };
    const filter = `LastModified gt datetime'${since.toISOString().slice(0, 19)}'`;
    const list = async (path: string, withFilter = true) => {
      const rows: Doc[] = [];
      let complete = true;
      for (let page = 0; page < MAX_PAGES; page++) {
        await this.pause();
        const body = await this.get(`${base}/${path}`, headers, { ...(withFilter ? { $filter: filter, $orderby: 'LastModified' } : {}), $top: 400, $skip: page * 400 });
        const items = Array.isArray(body.Items) ? body.Items : [];
        rows.push(...items);
        if (!body.NextPageLink || items.length === 0) break;
        if (page === MAX_PAGES - 1) complete = false;
      }
      return { rows, complete };
    };
    const payments = await list('Sale/CustomerPayment');
    const invoices = await list('Sale/Invoice');
    const customers = await list('Contact/Customer', false);
    const emails = myobContactEmails(customers.rows);
    const p = normalizeMyobPayments(organizationId, payments.rows, { baseCurrency, emails });
    const i = normalizeMyobInvoices(organizationId, invoices.rows, { baseCurrency, emails });
    const complete = payments.complete && invoices.complete;
    return { payments: p, invoices: i, complete, lastModified: complete ? undefined : latest([...p.map((x) => x.providerUpdatedAt), ...i.map((x) => x.providerUpdatedAt)]) };
  }

  // ---- storage ---------------------------------------------------------------------------------------------------

  /** Idempotent upserts keyed on the provider's own id. Returns how many records were written or changed. */
  private async store(collection: string, records: (AccountingPaymentRecord | AccountingInvoiceRecord)[], idField: 'providerPaymentId' | 'providerInvoiceId', now: Date): Promise<number> {
    if (records.length === 0) return 0;
    const ops = records.map((r) => ({
      updateOne: {
        filter: { organizationId: r.organizationId, provider: r.provider, [idField]: (r as Doc)[idField] },
        update: { $set: { ...r, lastSyncedAt: now }, $setOnInsert: { firstSeenAt: now } },
        upsert: true,
      },
    }));
    const result = await this.connection.collection(collection).bulkWrite(ops, { ordered: false });
    return result.upsertedCount + result.modifiedCount;
  }

  private async orgCurrency(organizationId: string): Promise<string | undefined> {
    try {
      if (!Types.ObjectId.isValid(organizationId)) return undefined;
      const org = await this.connection.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { currency: 1 } });
      return typeof org?.currency === 'string' && org.currency.trim() ? org.currency.trim().toUpperCase() : undefined;
    } catch {
      return undefined;
    }
  }
}

function latest(dates: (Date | undefined)[]): Date | undefined {
  const times = dates.filter((d): d is Date => !!d).map((d) => d.getTime());
  return times.length ? new Date(Math.max(...times)) : undefined;
}

function withKey<T extends { contactEmail?: string; matchedEmailKey?: string }>(r: T, email: string): T {
  const key = emailKey(email);
  return key ? { ...r, contactEmail: email, matchedEmailKey: key } : r;
}
