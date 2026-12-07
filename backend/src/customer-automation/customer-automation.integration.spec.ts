// End-to-end workflows A–E of the Customer Intelligence automation, on a REAL MongoDB (MONGODB_URI — a throwaway
// database; this spec deletes only what it inserted, by organization). The services are the real ones (directory,
// Customer 360°, QuotePaymentsService with real Mongoose models, remittances, follow-up automation, ledger and Gmail
// sync). Only the outside world is stubbed: the provider HTTP calls (Xero, Gmail) and token resolution. These are
// sandbox/mock workflows, not live provider traffic.
import { ForbiddenException } from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { of } from 'rxjs';
import { QuotePaymentsService } from '../crm/quote-payments.service';
import { Quote, QuoteSchema } from '../crm/schemas/quote.schema';
import { QuotePayment, QuotePaymentSchema } from '../crm/schemas/quote-payment.schema';
import { Customer360Service } from '../customer-intelligence/customer-360.service';
import { CustomerDirectoryService } from '../customer-intelligence/customer-directory.service';
import { CustomerMailService } from '../customer-intelligence/customer-mail.service';
import { TeamScopeService } from '../team-activity/team-scope.service';
import { AccountingPaymentsService } from './accounting-payments.service';
import { FollowUpAutomationService } from './follow-up-automation.service';
import { GmailCustomerSyncService } from './gmail-customer-sync.service';
import { RemittanceService } from './remittance.service';

const PREFIX = `ciauto${Date.now().toString(36)}`;
const DAY = 86_400_000;
const NOW = new Date();
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
jest.setTimeout(120_000);

describe('Customer Intelligence automation — end-to-end workflows (real MongoDB, stubbed providers)', () => {
  let connection: Connection;
  let directory: CustomerDirectoryService;
  let c360: Customer360Service;
  let quotePayments: QuotePaymentsService;
  let remittances: RemittanceService;
  let automation: FollowUpAutomationService;
  const orgA = new Types.ObjectId();
  const orgB = new Types.ObjectId();
  const ownerId = new Types.ObjectId();
  const salesId = new Types.ObjectId();
  const owner = (org = orgA) => ({ sub: ownerId.toString(), email: 'owner@test.example', organizationId: org.toString(), roles: ['owner'] }) as never;
  const sales = () => ({ sub: salesId.toString(), email: 'sales@test.example', organizationId: orgA.toString(), roles: ['sales'] }) as never;
  const A = orgA.toString();
  const B = orgB.toString();
  let hoopsSource: string;

  const seedCustomer = async (org: string, source: string, o: { name: string; email: string; phone: string; quoteNumber: string; amount: number; approval: string; status: string; hoopsStatus?: string; hoopsInvoice?: { totalAmount: number; balance: number }; invoiceNumber?: string; createdDaysAgo?: number }) => {
    const created = daysAgo(o.createdDaysAgo ?? 20);
    const client = { contactName: o.name, companyName: `${o.name} Pty`, email: o.email, phone: o.phone };
    await connection.collection('crm_contacts').insertOne({ organizationId: org, dataSourceId: source, name: o.name, email: o.email, phone: o.phone, sourceCreatedAt: created });
    const dealId = (
      await connection.collection('crm_deals').insertOne({
        organizationId: org,
        dataSourceId: source,
        name: `#${o.quoteNumber} · ${o.name}`,
        dealStatus: o.approval === 'approved' ? 'won' : 'open',
        monetaryValue: o.amount,
        createdAt: created,
        lastActivityAt: created,
        sourceData: { status: o.hoopsStatus ?? 'SENT', ...(o.hoopsInvoice ? { invoice: o.hoopsInvoice } : {}) },
      })
    ).insertedId.toString();
    const quoteId = (
      await connection.collection('crm_quotes').insertOne({ organizationId: org, dataSourceId: source, dealId, quoteNumber: o.quoteNumber, quoteName: `Polos ${o.quoteNumber}`, quoteAmount: o.amount, paidAmount: 0, currency: 'AUD', quoteStatus: o.status, clientApprovalStatus: o.approval, clientDetails: client, createdAt: created })
    ).insertedId.toString();
    if (o.invoiceNumber)
      await connection.collection('royalty_invoices').insertOne({ organizationId: org, quoteId, dealId, invoiceNumber: o.invoiceNumber, invoiceDate: daysAgo(10), currentValue: o.amount, currency: 'AUD', invoiceStatus: 'invoiced', clientDetails: client, dueDate: daysAgo(3), createdAt: daysAgo(10) });
    return { quoteId, dealId };
  };
  const customerOf = async (org: string, quoteId: string) => {
    directory.invalidate(org);
    const index = await directory.automationIndex(org);
    const customer = index.customers.find((c) => c.quotations.some((q) => q.id === quoteId))!;
    return { customer, quote: customer.quotations.find((q) => q.id === quoteId)! };
  };
  const square = (org: string, id: string, cents: number, email: string, at: Date, ref?: string, refunded = 0) =>
    connection.collection('square_payment_transactions').insertOne({ organizationId: org, providerPaymentId: id, provider: 'square', amount: cents, currency: 'AUD', paymentStatus: refunded ? 'partially_refunded' : 'completed', paymentDate: at, refundedAmount: refunded, matchedEmailKey: email, ...(ref ? { transactionReference: ref } : {}), lastSyncedAt: at });

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set (a throwaway database) to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    await connection.collection('organizations').insertMany([
      { _id: orgA, name: `${PREFIX} A`, slug: `${PREFIX}-a`, prefix: PREFIX, timezone: 'Australia/Sydney', currency: 'AUD' },
      { _id: orgB, name: `${PREFIX} B`, slug: `${PREFIX}-b`, prefix: PREFIX, timezone: 'Australia/Sydney', currency: 'AUD' },
    ]);
    await connection.collection('users').insertMany([
      { _id: ownerId, name: 'Olivia Owner', email: `${PREFIX}-owner@test.example`, organizationId: A, roles: ['owner'], prefix: PREFIX },
      { _id: salesId, name: 'Sam Sales', email: `${PREFIX}-sales@test.example`, organizationId: A, roles: ['sales'], prefix: PREFIX },
    ]);
    hoopsSource = (await connection.collection('crm_data_sources').insertOne({ organizationId: A, key: 'hoops', provider: 'hoops', label: 'Hoops CRM', status: 'active', sync: { lastSuccessAt: daysAgo(0) } })).insertedId.toString();
    const reservations = { reserve: jest.fn(), settle: jest.fn(), release: jest.fn(), resolveTenantKey: (org: string) => org };
    directory = new CustomerDirectoryService(
      connection,
      new CustomerMailService(connection),
      { syncNow: jest.fn() } as never,
      reservations as never,
      { post: jest.fn() } as never,
      { sign: () => 'jwt' } as never,
      { findAll: async () => [] } as never,
      { get: () => 'http://agent' } as never,
      { reconcileOrganization: jest.fn() } as never,
    );
    c360 = new Customer360Service(connection, directory, new TeamScopeService(connection), { addTask: jest.fn() } as never, reservations as never, { log: jest.fn() } as never, { post: jest.fn() } as never, { sign: () => 'jwt' } as never, { get: () => 'http://agent' } as never);
    // The real QuotePaymentsService on real Mongoose models (its store-scope check is the only stub).
    const quoteModel = connection.model(Quote.name, QuoteSchema);
    const paymentModel = connection.model(QuotePayment.name, QuotePaymentSchema);
    quotePayments = new QuotePaymentsService(quoteModel as never, paymentModel as never, { getOne: async () => ({}) } as never);
    remittances = new RemittanceService(connection, directory, quotePayments);
    automation = new FollowUpAutomationService(connection, directory, c360);
  });

  afterAll(async () => {
    const orgs = [A, B];
    for (const name of [
      'crm_data_sources', 'crm_contacts', 'crm_deals', 'crm_quotes', 'royalty_invoices', 'crm_quote_payments', 'square_payment_transactions', 'accounting_payment_transactions', 'accounting_invoices', 'accounting_sync_state',
      'customer_remittances', 'customer_tasks', 'customer_followup_automation_settings', 'customer_followup_log', 'customer_followup_optouts', 'customer_mail_messages', 'customer_mail_sync_state', 'customer_health_snapshots', 'customer_intelligence_settings', 'customer_jobs',
    ])
      await connection.collection(name).deleteMany({ organizationId: { $in: orgs } });
    await connection.collection('gmail_connections').deleteMany({ userId: ownerId.toString() });
    await connection.collection('users').deleteMany({ prefix: PREFIX });
    await connection.collection('organizations').deleteMany({ prefix: PREFIX });
    await connection.close();
  });

  it('A. Hoops customer → quote accepted → invoice → Square $300 / $200 / $500 → 30% / 50% / 100%, all on John Deo', async () => {
    const email = `john.deo.${PREFIX}@example.com`;
    const { quoteId } = await seedCustomer(A, hoopsSource, { name: 'John Deo', email, phone: '+61 400 111 001', quoteNumber: 'HOOPS-1025', amount: 1000, approval: 'approved', status: 'accepted', hoopsStatus: 'ACCEPTED', hoopsInvoice: { totalAmount: 1000, balance: 1000 }, invoiceNumber: 'INV-1025' });
    // 1. John Deo appears as one customer, with his quotation, accepted.
    let { customer, quote } = await customerOf(A, quoteId);
    expect(customer.name).toBe('John Deo');
    expect(quote).toMatchObject({ number: 'HOOPS-1025', state: 'accepted' });
    expect(quote.payment).toMatchObject({ paidAmount: 0, status: 'unpaid' });
    // 2. Square payments arrive one by one (reference = the Hoops quote number).
    const steps: [string, number, number, number, string][] = [
      ['sqA-pay-1', 30000, 300, 30, 'partially_paid'],
      ['sqA-pay-2', 20000, 500, 50, 'partially_paid'],
      ['sqA-pay-3', 50000, 1000, 100, 'paid'],
    ];
    for (const [id, cents, paid, pct, status] of steps) {
      await square(A, id, cents, email, daysAgo(2), 'HOOPS-1025');
      ({ customer, quote } = await customerOf(A, quoteId));
      expect({ id, paid: quote.payment!.paidAmount, outstanding: quote.payment!.outstandingAmount, status: quote.payment!.status }).toEqual({ id, paid, outstanding: 1000 - paid, status });
      const plan = await c360.followUpPlanFor(A, customer.id);
      const row = plan.payments.quotations.find((r) => r.id === quoteId)!;
      expect({ id, paidPct: row.progress.paidPct }).toEqual({ id, paidPct: pct });
    }
    // The same webhook payment delivered again (same provider id) is counted once. The
    // collection is uniquely keyed on (organization, provider, payment id), so a redelivery
    // lands on the existing row the way the sync writes it, never as a second row.
    await connection
      .collection('square_payment_transactions')
      .updateOne({ organizationId: A, provider: 'square', providerPaymentId: 'sqA-pay-3' }, { $set: { amount: 50000, paymentStatus: 'completed', lastSyncedAt: new Date() } }, { upsert: true });
    expect(await connection.collection('square_payment_transactions').countDocuments({ organizationId: A, providerPaymentId: 'sqA-pay-3' })).toBe(1);
    ({ quote } = await customerOf(A, quoteId));
    expect(quote.payment!.paidAmount).toBe(1000);
    // A partial refund of $100 on the last payment: 90%, never stuck on Paid.
    await connection.collection('square_payment_transactions').updateMany({ organizationId: A, providerPaymentId: 'sqA-pay-3' }, { $set: { refundedAmount: 10000, paymentStatus: 'partially_refunded' } });
    ({ quote } = await customerOf(A, quoteId));
    expect(quote.payment).toMatchObject({ paidAmount: 900, outstandingAmount: 100, status: 'partially_paid', refundedAmount: 100 });
    // 3. The timeline on his profile holds the quotation and the invoice.
    const detail = await directory.detail(A, customer.id);
    const kinds = new Set(detail.timeline.map((e) => e.kind));
    // The existing timeline names an accepted quotation + its invoice an "order" event.
    expect([...kinds]).toEqual(expect.arrayContaining(['quotation', 'order']));
  });

  it('B. Hoops "Remittance Received" with no Square payment → detected, matched, evidence, authorised verification → balance', async () => {
    const email = `jane.remit.${PREFIX}@example.com`;
    const { quoteId } = await seedCustomer(A, hoopsSource, { name: 'Jane Remit', email, phone: '+61 400 111 002', quoteNumber: 'HOOPS-2001', amount: 1000, approval: 'approved', status: 'accepted', hoopsStatus: 'Remittance Received', invoiceNumber: 'INV-2001' });
    // Detection: one entry for the quotation, from Hoops — and only one however often it runs.
    await remittances.detect(A);
    await remittances.detect(A);
    let list = (await remittances.list(owner(), {})).filter((r) => r.quoteId === quoteId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'received', statusLabel: 'Remittance Received', source: 'hoops', quoteNumber: 'HOOPS-2001', countedInPayments: false });
    // A claim is not money: nothing is counted yet (Hoops' word only).
    let { customer, quote } = await customerOf(A, quoteId);
    expect(quote.payment!.verifiedPaid).toBe(0);
    expect(list[0].customerId).toBe(customer.id);
    // Details + evidence → Awaiting Verification.
    const id = list[0].id;
    await remittances.updateDetails(owner(), id, { amount: 400, paymentDate: daysAgo(1).toISOString().slice(0, 10), reference: 'RA-2001-A' });
    const awaiting = await remittances.addEvidence(owner(), id, { kind: 'provider_reference', reference: 'Hoops attachment: remittance-2001.pdf' });
    expect(awaiting).toMatchObject({ status: 'awaiting_verification', gaps: [] });
    // Only an authorised employee verifies.
    await expect(remittances.verify(sales(), id)).rejects.toBeInstanceOf(ForbiddenException);
    const verified = await remittances.verify(owner(), id);
    expect(verified).toMatchObject({ status: 'verified', countedInPayments: true, verifiedBy: 'Olivia Owner' });
    ({ quote } = await customerOf(A, quoteId));
    expect(quote.payment).toMatchObject({ verifiedPaid: 400, paidAmount: 400, outstandingAmount: 600, status: 'partially_paid' });
    expect(quote.payment!.transactions.find((t) => t.kind === 'recorded')).toMatchObject({ source: 'Remittance', reference: 'RA-2001-A', counted: true });
    // A second (partial) remittance, added by hand by invoice number, completes it.
    const second = await remittances.create(owner(), { invoiceNumber: 'INV-2001', amount: 600, paymentDate: daysAgo(0).toISOString().slice(0, 10), reference: 'RA-2001-B' });
    expect(second.quoteId).toBe(quoteId);
    await remittances.addEvidence(owner(), second.id, { kind: 'provider_reference', reference: 'email remittance advice 2001-B' });
    await remittances.verify(owner(), second.id);
    ({ quote } = await customerOf(A, quoteId));
    expect(quote.payment).toMatchObject({ paidAmount: 1000, outstandingAmount: 0, status: 'paid' });
    // Rejecting the first one voids its payment record (kept for audit) and the balance follows.
    await expect(remittances.reject(owner(), id, '')).rejects.toThrow(/reason/);
    const rejected = await remittances.reject(owner(), id, 'Bank shows no such deposit');
    expect(rejected).toMatchObject({ status: 'rejected', countedInPayments: false, rejectionReason: 'Bank shows no such deposit' });
    expect(await connection.collection('crm_quote_payments').countDocuments({ organizationId: A, quoteId, voided: true })).toBe(1);
    ({ quote } = await customerOf(A, quoteId));
    expect(quote.payment).toMatchObject({ paidAmount: 600, status: 'partially_paid' });
    // Settlement confirmed by an authorised person after checking the bank.
    const paid = await remittances.confirmSettlement(owner(), second.id, 'Seen on bank statement');
    expect(paid).toMatchObject({ status: 'paid', settlement: { by: 'manual' } });
    expect(paid.history.map((h: { action: string }) => h.action)).toEqual(['created', 'evidence_added', 'verified', 'settlement_confirmed']);
    list = await remittances.list(owner(), { customerId: customer.id });
    expect(list.map((r) => r.status).sort()).toEqual(['paid', 'rejected']);
  });

  it('C. Accounting ledger (Xero) payment → matched by invoice number → outstanding; a ledger copy of a Square payment counts once', async () => {
    const email = `acme.ledger.${PREFIX}@example.com`;
    const { quoteId } = await seedCustomer(A, hoopsSource, { name: 'Acme Ledger', email, phone: '+61 400 111 003', quoteNumber: 'HOOPS-3001', amount: 1000, approval: 'approved', status: 'accepted', hoopsStatus: 'ACCEPTED', invoiceNumber: 'INV-3001' });
    // The sync service, with Xero's HTTP API stubbed (documented response shapes), writes the ledger.
    const xeroPayments = [
      { PaymentID: 'xero-pay-1', Date: daysAgo(3).toISOString(), Amount: 400, Reference: 'DD 3001', PaymentType: 'ACCRECPAYMENT', Status: 'AUTHORISED', UpdatedDateUTC: daysAgo(3).toISOString(), Invoice: { InvoiceID: 'xi1', InvoiceNumber: 'INV-3001', CurrencyCode: 'AUD', Contact: { ContactID: 'xc1', Name: 'Acme Ledger' } } },
      { PaymentID: 'xero-pay-2', Date: daysAgo(2).toISOString(), Amount: 999, PaymentType: 'ACCRECPAYMENT', Status: 'DELETED', Invoice: { InvoiceNumber: 'INV-3001', CurrencyCode: 'AUD', Contact: { ContactID: 'xc1' } } },
      { PaymentID: 'xero-pay-3', Date: daysAgo(2).toISOString(), Amount: 50, PaymentType: 'ACCRECPAYMENT', Status: 'AUTHORISED', Invoice: { InvoiceNumber: 'INV-3001', CurrencyCode: 'USD', Contact: { ContactID: 'xc1' } } },
    ];
    const http = {
      get: jest.fn((url: string) => {
        if (url.endsWith('/Payments')) return of({ data: { Payments: xeroPayments } });
        if (url.endsWith('/Invoices')) return of({ data: { Invoices: [{ Type: 'ACCREC', InvoiceID: 'xi1', InvoiceNumber: 'INV-3001', Total: 1000, AmountPaid: 400, AmountDue: 600, CurrencyCode: 'AUD', Status: 'AUTHORISED', Contact: { ContactID: 'xc1' } }] } });
        if (url.endsWith('/Contacts')) return of({ data: { Contacts: [{ ContactID: 'xc1', EmailAddress: email }] } });
        throw new Error(`unexpected ${url}`);
      }),
    };
    const integrations = { resolveAuth: jest.fn(async () => ({ credentials: { accessToken: 'tok' }, oauthMeta: { tenantId: 'tenant-1' } })), listConnectedOrganizationIds: jest.fn(async () => [A]) };
    const sync = new AccountingPaymentsService(connection, integrations as never, http as never, directory);
    const first = await sync.syncOrganization(A, 'xero');
    expect(first).toMatchObject({ status: 'ok', payments: 3, invoices: 1 });
    const again = await sync.syncOrganization(A, 'xero');
    expect(again.status).toBe('ok');
    expect(await connection.collection('accounting_payment_transactions').countDocuments({ organizationId: A })).toBe(3); // idempotent
    // Every Xero call carried the selected tenant and was a read (GET only; the stub has no other verb).
    expect(http.get.mock.calls.every((call) => ((call as unknown[])[1] as { headers: Record<string, string> }).headers['Xero-tenant-id'] === 'tenant-1')).toBe(true);
    let { quote } = await customerOf(A, quoteId);
    // $400 counted; the deleted payment and the USD one are not.
    expect(quote.payment).toMatchObject({ paidAmount: 400, outstandingAmount: 600, status: 'partially_paid' });
    expect(quote.payment!.transactions.filter((t) => t.counted).map((t) => t.source)).toEqual(['Xero']);
    // The customer then pays the rest by card: Square has it AND the bookkeeper records it in Xero.
    await square(A, 'sqC-pay-600', 60000, email, daysAgo(1));
    await connection.collection('accounting_payment_transactions').insertOne({ organizationId: A, provider: 'xero', providerPaymentId: 'xero-pay-4', paymentId: 'xero-pay-4', invoiceNumber: 'INV-3001', amount: 60000, currency: 'AUD', paymentStatus: 'completed', paymentDate: daysAgo(0), matchedEmailKey: email });
    ({ quote } = await customerOf(A, quoteId));
    // Square's $600 links to the quotation through the customer's invoice (exact reference) only if it carries one —
    // this one does not, so the ledger copy is what links it; either way $600 is counted ONCE, never $1,200.
    expect(quote.payment!.paidAmount).toBe(1000);
    expect(quote.payment!.status).toBe('paid');
    // A lease stops two runs at once.
    await connection.collection('accounting_sync_state').updateOne({ organizationId: A, provider: 'xero' }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } });
    expect((await sync.syncOrganization(A, 'xero')).status).toBe('busy');
    // Not connected / incomplete setup are reported, never thrown.
    integrations.resolveAuth.mockResolvedValueOnce(null as never);
    expect((await sync.syncOrganization(A, 'zohobooks')).status).toBe('not_connected');
    integrations.resolveAuth.mockResolvedValueOnce({ credentials: { accessToken: 't' }, oauthMeta: {} } as never);
    expect((await sync.syncOrganization(A, 'myob')).status).toBe('incomplete_setup');
  });

  it('D. Gmail: quotation emailed, no reply → follow-up task created once; customer replies → task closed automatically', async () => {
    const email = `gary.gmail.${PREFIX}@example.com`;
    const { quoteId } = await seedCustomer(A, hoopsSource, { name: 'Gary Gmail', email, phone: '+61 400 111 004', quoteNumber: 'HOOPS-4001', amount: 2500, approval: 'pending', status: 'sent', createdDaysAgo: 12 });
    directory.invalidate(A);
    // The Gmail sync, with Google's API stubbed: one sent quotation email to Gary, one unrelated email (dropped).
    const conn = (await connection.collection('gmail_connections').insertOne({ userId: ownerId.toString(), email: 'olivia@us.example', accessToken: 'x', refreshToken: 'y', expiresAt: new Date(Date.now() + DAY), isActive: true, status: 'connected' })).insertedId.toString();
    const message = (id: string, labelIds: string[], from: string, to: string, subject: string, at: Date, thread: string) => ({ id, threadId: thread, labelIds, internalDate: String(at.getTime()), payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@mail>` }] } });
    const mailbox: Record<string, object> = {
      g1: message('g1', ['SENT'], 'Olivia <olivia@us.example>', `Gary <${email}>`, 'Quotation HOOPS-4001', daysAgo(8), 'thr-4001'),
      g2: message('g2', ['INBOX'], 'news@somewhere.example', 'olivia@us.example', 'Newsletter', daysAgo(7), 'thr-x'),
    };
    const http = {
      get: jest.fn((url: string) => {
        if (url.endsWith('/messages')) return of({ data: { messages: Object.keys(mailbox).map((id) => ({ id })) } });
        const id = url.split('/').pop()!;
        return of({ data: mailbox[id] });
      }),
    };
    const gmailSync = new GmailCustomerSyncService(connection, http as never, directory, { accessTokenFor: async () => 'tok' } as never);
    const res = await gmailSync.syncConnection(conn);
    expect(res).toMatchObject({ status: 'ok', seen: 2, stored: 1 });
    expect(await connection.collection('customer_mail_messages').countDocuments({ organizationId: A })).toBe(1);
    let { customer } = await customerOf(A, quoteId);
    const summary = (await new CustomerMailService(connection).emailSummaries(A, [email])).get(email)!;
    expect(summary).toMatchObject({ sent: 1, received: 0 });

    // Automation is off by default: nothing happens until an administrator enables it.
    expect(await automation.runOrganization(A)).toMatchObject({ enabled: false, created: 0 });
    await automation.saveSettings(owner(), { enabled: true, workDays: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24 });
    const run1 = await automation.runOrganization(A);
    expect(run1.created).toBeGreaterThanOrEqual(1);
    const tasks = await connection.collection('customer_tasks').find({ organizationId: A, customerId: customer.id, 'automation.key': `quote:${quoteId}` }).toArray();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'open', createdBy: 'system:follow-up-automation' });
    expect(String(tasks[0].title)).toMatch(/HOOPS-4001/);
    // Running again (retry, second server) never duplicates it.
    await automation.runOrganization(A);
    expect(await connection.collection('customer_tasks').countDocuments({ organizationId: A, customerId: customer.id, 'automation.key': `quote:${quoteId}` })).toBe(1);

    // Gary replies in the same thread → the next run closes the task by itself.
    mailbox.g3 = message('g3', ['INBOX'], `Gary <${email}>`, 'olivia@us.example', 'Re: Quotation HOOPS-4001', daysAgo(1), 'thr-4001');
    await connection.collection('customer_mail_sync_state').updateOne({ connectionId: conn }, { $unset: { checkpointSeconds: '' } });
    await gmailSync.syncConnection(conn);
    directory.invalidate(A);
    ({ customer } = await customerOf(A, quoteId));
    await automation.runOrganization(A);
    const closed = await connection.collection('customer_tasks').findOne({ _id: tasks[0]._id });
    expect(closed).toMatchObject({ status: 'done', completedBy: 'system:follow-up-automation' });
    expect(String(closed!.automation.closedReason)).toMatch(/repl|answer|wrote/i);
    const history = await automation.history(A, customer.id);
    expect(history.log.map((l) => l.action)).toEqual(expect.arrayContaining(['task_created', 'task_closed']));
    // No email was sent by any of this: the only mail stored is what Gmail already had.
    expect(http.get.mock.calls.every(([url]) => !String(url).includes('/send'))).toBe(true);
  });

  it('E. Isolation: a look-alike customer in another organization sees none of it; a customer opted out gets no task', async () => {
    const email = `john.deo.${PREFIX}@example.com`; // the very same address as workflow A's John Deo
    const srcB = (await connection.collection('crm_data_sources').insertOne({ organizationId: B, key: 'hoops', provider: 'hoops', label: 'Hoops CRM', status: 'active' })).insertedId.toString();
    const { quoteId } = await seedCustomer(B, srcB, { name: 'John Deo', email, phone: '+61 400 111 001', quoteNumber: 'HOOPS-1025', amount: 1000, approval: 'approved', status: 'accepted', hoopsStatus: 'ACCEPTED', invoiceNumber: 'INV-1025' });
    const { quote } = await customerOf(B, quoteId);
    // Org A's Square payments for the same address and the same quote number never reach org B.
    expect(quote.payment).toMatchObject({ paidAmount: 0, status: 'unpaid' });
    expect(await remittances.list(owner(orgB), {})).toEqual([]);
    expect((await directory.automationIndex(B)).customers.flatMap((c) => c.quotations).every((q) => q.payment?.transactions.length === 0)).toBe(true);
    // Remittance ids of org A cannot be touched from org B.
    const [aRemittance] = await remittances.list(owner(), {});
    await expect(remittances.verify(owner(orgB), aRemittance.id)).rejects.toThrow(/not found/i);

    // Opt-out: org A's Gary (workflow D) opted out → no new task, open ones closed.
    const gary = (await directory.automationIndex(A)).customers.find((c) => c.name === 'Gary Gmail')!;
    await connection.collection('customer_tasks').deleteMany({ organizationId: A, customerId: gary.id });
    await automation.setOptOut(owner(), gary.id, true, 'Asked not to be chased');
    const before = await connection.collection('customer_tasks').countDocuments({ organizationId: A, customerId: gary.id });
    await automation.runOrganization(A);
    expect(await connection.collection('customer_tasks').countDocuments({ organizationId: A, customerId: gary.id })).toBe(before);
  });
});
