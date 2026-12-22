import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection } from 'mongoose';
import { of, throwError } from 'rxjs';
import { EncryptionService } from '../common/encryption/encryption.service';
import { CustomerDirectoryService, linkGatewayPayment } from '../customer-intelligence/customer-directory.service';
import { CustomerMailService } from '../customer-intelligence/customer-mail.service';
import { crmProviderForIntegration } from '../data-sources/provider-catalog';
import { DynamicExecutorService } from '../integrations/dynamic-executor.service';
import { IntegrationResourcesService } from '../integrations/integration-resources.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { IntegrationCredential, IntegrationCredentialSchema } from '../integrations/schemas/integration-credential.schema';
import { IntegrationEndpoint, IntegrationEndpointSchema } from '../integrations/schemas/integration-endpoint.schema';
import { IntegrationResource, IntegrationResourceSchema } from '../integrations/schemas/integration-resource.schema';
import { PANTHERAS_POS, posPaymentOf, PosQuotation } from './pantheras-pos-payments';
import { PantherasPosSyncService } from './pantheras-pos-sync.service';
import { normalizePosBaseUrl, PantherasPosService } from './pantheras-pos.service';
import { PantherasPosPayment, PantherasPosPaymentSchema } from './schemas/pantheras-pos-payment.schema';
import { PantherasPosSyncState, PantherasPosSyncStateSchema } from './schemas/pantheras-pos-sync-state.schema';

// The address check does a DNS lookup; these tests never leave the machine.
jest.mock('../common/security/ssrf-guard', () => ({ assertPublicHttpUrl: jest.fn().mockResolvedValue(undefined) }));

const PREFIX = 'pantheras-pos-spec';
const ADDRESS = 'https://pos.example/api/v1';
const KEY = 'pos_live_example_key';

// The shape GET /quotations really returns.
const quotation = (id: string, number: string, paid: number, over: Record<string, any> = {}) => ({
  id,
  number,
  title: 'T-shirts',
  status: { approval: 'approved', stage: 'Processing', payment: paid > 0 ? 'paid' : 'pending', crm: 'published' },
  isExpired: false,
  customer: { id: 'c1', name: 'Asha', company: 'Asha Stores', email: 'Asha@Example.com', phone: '+91 98400 12345', address: '' },
  amounts: { currency: 'INR', subtotal: 1000, discount: 0, fees: 0, tax: 180, total: 1180.5, paid, balanceDue: 1180.5 - paid },
  payment: { method: paid > 0 ? 'UPI' : null, paidAt: paid > 0 ? '2026-12-15T09:52:12.894Z' : null },
  dates: { createdAt: '2026-12-10T00:00:00.000Z', updatedAt: null, expiresAt: '2026-12-20T00:00:00.000Z', syncedAt: '2026-12-10T00:00:00.000Z' },
  ...over,
});

describe('posPaymentOf', () => {
  it('keeps the money received, in minor units, with the customer’s matching keys', () => {
    expect(posPaymentOf(quotation('q', '101', 1180.5))).toEqual({
      quotationNumber: '101',
      customerName: 'Asha Stores',
      matchedEmailKey: 'asha@example.com',
      matchedPhoneKey: '9840012345',
      amount: 118050,
      quotationTotal: 118050,
      refundedAmount: 0,
      currency: 'INR',
      paymentStatus: 'completed',
      paymentMethodType: 'UPI',
      paymentDate: new Date('2026-12-15T09:52:12.894Z'),
    });
  });

  it('a pending or failed quotation is not a payment', () => {
    expect(posPaymentOf(quotation('q', '101', 0))).toBeNull();
  });

  it('a part payment has no paidAt, so it takes the quotation’s own last change', () => {
    const part = quotation('q', '101', 500, { payment: { method: null, paidAt: null }, dates: { createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' } });
    expect(posPaymentOf(part)).toMatchObject({ amount: 50000, paymentDate: new Date('2026-12-12T00:00:00.000Z') });
  });

  it('never guesses a missing amount or currency', () => {
    expect(() => posPaymentOf({ id: 'q' } as PosQuotation)).toThrow();
    expect(() => posPaymentOf(quotation('q', '101', 5, { amounts: { paid: 5, total: 5 } }))).toThrow();
  });
});

describe('Pantheras POS address and identity', () => {
  it('accepts only a clean https address and fills in the API path for a bare host', () => {
    expect(normalizePosBaseUrl(' https://pos.example/ ')).toBe(ADDRESS);
    expect(normalizePosBaseUrl(`${ADDRESS}/`)).toBe(ADDRESS);
    for (const bad of ['pos.example', 'http://pos.example/api/v1', `${ADDRESS}?key=x`, 'https://u:p@pos.example']) expect(() => normalizePosBaseUrl(bad)).toThrow();
  });

  it('is never mistaken for Pantheras CRM', () => expect(crmProviderForIntegration(PANTHERAS_POS)).toBeNull());

  it('a POS reference names a quotation, never a job or invoice with the same number', () => {
    const docs = {
      quotes: [{ id: 'q1', number: '102' }, { id: 'q2', number: '555' }],
      invoices: [],
      jobs: [{ id: 'j1', number: '102', quotationId: 'q2' }, { id: 'j2', number: '900', quotationId: 'q1' }],
    };
    expect(linkGatewayPayment({ provider: PANTHERAS_POS, transactionReference: '102' }, docs)).toEqual({ quote: { id: 'q1', number: '102' }, job: { id: 'j2', number: '900' } });
    expect(linkGatewayPayment({ provider: PANTHERAS_POS, transactionReference: '900' }, docs)).toEqual({});
  });
});

describe('Pantheras POS connection and sync (real Mongo)', () => {
  let connection: Connection;
  let integrations: IntegrationsService;
  let resources: IntegrationResourcesService;
  let executor: DynamicExecutorService;
  let pos: PantherasPosService;
  let sync: PantherasPosSyncService;
  let directory: CustomerDirectoryService;
  let org: string;
  let seq = 0;
  let rows: ReturnType<typeof quotation>[];
  const http = { get: jest.fn(), request: jest.fn() };
  const events = { notify: jest.fn() };
  const chat = { emitToOrg: jest.fn() };

  const rejected = (status: number, headers = {}) => throwError(() => Object.assign(new Error(`HTTP ${status}`), { response: { status, headers } }));
  const serve = (url: string, options: { params?: Record<string, any>; headers: Record<string, string> }) => {
    if (options.headers.Authorization !== `Bearer ${KEY}`) return rejected(401);
    if (url === ADDRESS) return of({ data: { success: true, data: { account: { tenantId: 'T-1', businessName: 'Demo Store', currency: 'INR' } } } });
    const { page = 1, limit = 25 } = options.params ?? {};
    const start = (page - 1) * limit;
    return of({ data: { success: true, data: rows.slice(start, start + limit), meta: { page, limit, total: rows.length, hasMore: start + limit < rows.length } } });
  };
  const stored = () => connection.collection('pantheras_pos_payments').find({ organizationId: org }).sort({ quotationNumber: 1 }).toArray();
  const pageCalls = () => http.get.mock.calls.filter(([url]) => url.endsWith('/quotations')).map(([, o]) => o.params);

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: IntegrationCredential.name, schema: IntegrationCredentialSchema },
          { name: IntegrationResource.name, schema: IntegrationResourceSchema },
          { name: IntegrationEndpoint.name, schema: IntegrationEndpointSchema },
          { name: PantherasPosPayment.name, schema: PantherasPosPaymentSchema },
          { name: PantherasPosSyncState.name, schema: PantherasPosSyncStateSchema },
        ]),
      ],
    }).compile();
    connection = moduleRef.get(getConnectionToken());
    const model = (name: string) => connection.model(name) as never;
    const config = { get: (key: string) => (key === 'encryptionKey' ? 'spec-key' : undefined) } as never;
    integrations = new IntegrationsService(model(IntegrationCredential.name), new EncryptionService(config), http as never, {} as never, config, { reconcile: jest.fn() } as never);
    resources = new IntegrationResourcesService(model(IntegrationResource.name), model(IntegrationEndpoint.name), integrations);
    executor = new DynamicExecutorService(model(IntegrationResource.name), model(IntegrationEndpoint.name), integrations, http as never);
    pos = new PantherasPosService(http as never, integrations, resources, model(PantherasPosPayment.name), model(PantherasPosSyncState.name));
    sync = new PantherasPosSyncService(pos, integrations, model(PantherasPosPayment.name), model(PantherasPosSyncState.name), events as never, chat as never);
  });

  beforeEach(() => {
    org = `${PREFIX}-${process.pid}-${(seq += 1)}`;
    jest.clearAllMocks();
    http.get.mockImplementation(serve as never);
    rows = [quotation('p1', '101', 1180.5), quotation('p2', '102', 500, { payment: { method: null, paidAt: null } }), quotation('p3', '103', 0)];
    directory = new CustomerDirectoryService(
      connection,
      new CustomerMailService(connection),
      { syncNow: jest.fn() } as never,
      { resolveTenantKey: (o: string) => o } as never,
      {} as never,
      { sign: () => 'jwt' } as never,
      { findAll: async () => [] } as never,
      { get: () => 'http://agent' } as never,
      {} as never,
      undefined,
      sync,
    );
  });

  afterAll(async () => {
    for (const name of ['integration_credentials', 'integration_resources', 'integration_endpoints', 'pantheras_pos_payments', 'pantheras_pos_sync_state', 'crm_quotes']) {
      await connection.collection(name).deleteMany({ organizationId: { $regex: `^${PREFIX}` } });
    }
    await connection.close();
  });

  it('Test Connection names the account and saves nothing; a wrong key is explained', async () => {
    expect(await pos.testConnection('https://pos.example', KEY)).toEqual({ ok: true, message: 'Connected to Demo Store: 3 quotations found.' });
    expect(await pos.testConnection(ADDRESS, 'wrong_key_value')).toMatchObject({ ok: false, message: expect.stringContaining('rejected this API key') });
    expect(await pos.getStatus(org)).toEqual({ connected: false });
  });

  it('connects with the key encrypted at rest, and refuses a bad key without saving it', async () => {
    await expect(pos.connect(org, ADDRESS, 'wrong_key_value')).rejects.toThrow('rejected this API key');
    expect(await pos.getStatus(org)).toEqual({ connected: false });

    expect(await pos.connect(org, ADDRESS, KEY)).toMatchObject({ connected: true, businessName: 'Demo Store', currency: 'INR', baseUrl: ADDRESS });
    const saved = await connection.collection('integration_credentials').findOne({ organizationId: org });
    expect(JSON.stringify(saved)).not.toContain(KEY);
  });

  it('stores only quotations with money received, and a second run changes nothing', async () => {
    await pos.connect(org, ADDRESS, KEY);
    expect(await sync.sync(org)).toEqual({ read: 3, payments: 2, changed: 2, failed: 0 });
    expect((await stored()).map((p) => [p.quotationNumber, p.amount])).toEqual([['101', 118050], ['102', 50000]]);
    expect(events.notify).toHaveBeenCalledTimes(1);

    expect(await sync.sync(org)).toMatchObject({ payments: 2, changed: 0 });
    expect(await stored()).toHaveLength(2);
    expect(events.notify).toHaveBeenCalledTimes(1);
    expect(await pos.getStatus(org)).toMatchObject({ paymentCount: 2, lastSyncAt: expect.any(Date), lastError: undefined });
  });

  it('reads everything first, then only what changed (with an overlap); a full sync reads everything again', async () => {
    await pos.connect(org, ADDRESS, KEY);
    http.get.mockClear();
    await sync.sync(org);
    await sync.sync(org);
    await sync.sync(org, { full: true });
    const [first, second, third] = pageCalls();
    expect(first.updatedSince).toBeUndefined();
    expect(Date.parse(second.updatedSince)).toBeLessThan(Date.now() - 5 * 3_600_000);
    expect(third.updatedSince).toBeUndefined();
  });

  it('follows every page', async () => {
    rows = Array.from({ length: 230 }, (_, i) => quotation(`p${i}`, `${i}`, 10));
    await pos.connect(org, ADDRESS, KEY);
    expect(await sync.sync(org)).toMatchObject({ read: 230, payments: 230, failed: 0 });
  });

  it('a payment reversed in the POS stops counting, and one unreadable row never stops the rest', async () => {
    await pos.connect(org, ADDRESS, KEY);
    await sync.sync(org);
    rows = [quotation('p1', '101', 0), quotation('bad', '', 5), quotation('p2', '102', 1180.5)];
    expect(await sync.sync(org)).toEqual({ read: 3, payments: 1, changed: 2, failed: 1 });
    expect((await stored()).map((p) => [p.quotationNumber, p.paymentStatus, p.amount])).toEqual([['101', 'cancelled', 118050], ['102', 'completed', 118050]]);
  });

  it('a revoked key is reported on the card, and the next good run still covers what was missed', async () => {
    await pos.connect(org, ADDRESS, KEY);
    await sync.sync(org);
    const { lastSyncAt } = await pos.getStatus(org);
    http.get.mockImplementation((() => rejected(401)) as never);
    await expect(sync.sync(org)).rejects.toBeDefined();
    expect(await pos.getStatus(org)).toMatchObject({ connected: true, lastSyncAt, lastError: expect.stringContaining('rejected this API key') });
  });

  it('waits and retries when the POS limits requests', async () => {
    await pos.connect(org, ADDRESS, KEY);
    http.get.mockImplementationOnce((() => rejected(429, { 'retry-after': '1' })) as never);
    expect(await sync.sync(org)).toMatchObject({ read: 3, failed: 0 });
  });

  it('the AI agent can list POS quotations as soon as it is connected, and no longer after a disconnect', async () => {
    await pos.connect(org, ADDRESS, KEY);
    await pos.connect(org, ADDRESS, KEY); // a reconnect must not duplicate anything
    const [entry, ...others] = await resources.listCapabilities(org);
    expect(others).toEqual([]);
    expect(entry.provider).toBe(PANTHERAS_POS);
    expect(entry.resources[0].endpoints.map((e) => `${e.key} ${e.method} ${e.path}`)).toEqual(['list GET /quotations', 'get GET /quotations/{id}']);

    http.request.mockReturnValue(of({ status: 200, data: { data: rows }, headers: {} }));
    const answer = await executor.execute(org, PANTHERAS_POS, 'quotations', 'list', { query: { number: '101' } });
    expect(answer.success).toBe(true);
    expect(http.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', url: `${ADDRESS}/quotations`, headers: expect.objectContaining({ Authorization: `Bearer ${KEY}` }) }));

    await sync.sync(org);
    await pos.disconnect(org);
    expect(await resources.listCapabilities(org)).toEqual([]);
    expect(await connection.collection('integration_endpoints').countDocuments({ organizationId: org })).toBe(0);
    expect(await stored()).toHaveLength(2); // history stays
  });

  it('Customers: the payment reaches its customer and quote, under Pantheras POS and not Square, and Sync now runs the POS sync', async () => {
    await connection.collection('crm_quotes').insertOne({
      organizationId: org,
      quoteNumber: '102',
      quoteAmount: 1180.5,
      currency: 'INR',
      clientDetails: { name: 'Asha', email: 'asha@example.com' },
      createdAt: new Date('2026-12-10'),
    });
    await pos.connect(org, ADDRESS, KEY);
    await sync.sync(org);

    const { quotes } = await directory.paymentReconciliationView(org, true);
    expect(quotes).toHaveLength(1);
    expect(quotes[0].summary).toMatchObject({ status: 'partially_paid', verifiedPaid: 500, outstandingAmount: 680.5, gateway: 'Pantheras POS' });

    const view = await directory.list(org, {});
    expect(view.items[0].gatewayPaymentSummary).toMatchObject({ providers: ['Pantheras POS'], currency: 'INR', totalPaid: 168050 });
    // A payment system, not a customer source: never in the Customers page's source dropdown (it still syncs, below).
    expect(view.sources.map((s: { id: string }) => s.id)).toEqual([]);

    http.get.mockClear();
    expect(await directory.sync(org, PANTHERAS_POS)).toEqual({ results: [{ source: 'Pantheras POS', ok: true, error: undefined }] });
    expect(pageCalls()).toHaveLength(1);
  });
});
