// Job board automation as a business workflow, on a REAL MongoDB (MONGODB_URI — a throwaway database; this spec deletes
// only what it inserted, by organization). Real directory and payment calculation; the CRM sync and Square webhook are
// represented by the records they write (crm_deals.sourceData, square_payment_transactions). Not live provider traffic.
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { CustomerDirectoryService, JOBS_COLLECTION } from '../customer-intelligence/customer-directory.service';
import { CustomerMailService } from '../customer-intelligence/customer-mail.service';
import { JOB_AUTOMATION_STATE, JobAutomationService } from './job-automation.service';
import { SyncStatusService } from './sync-status.service';

const PREFIX = `jobauto${Date.now().toString(36)}`;
const DAY = 86_400_000;
const NOW = new Date();
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
jest.setTimeout(120_000);

describe('Job board automation — workflows (real MongoDB, provider records as the sync/webhook write them)', () => {
  let connection: Connection;
  let directory: CustomerDirectoryService;
  let service: JobAutomationService;
  const orgA = new Types.ObjectId();
  const orgB = new Types.ObjectId();
  const A = orgA.toString();
  const B = orgB.toString();
  const ownerId = new Types.ObjectId().toString();
  const owner = (org = A) => ({ sub: ownerId, email: 'o@test.example', organizationId: org, roles: ['owner'] }) as never;
  let hoopsA: string;
  let hoopsB: string;

  /** A Hoops customer with a quotation (and its transaction), converted into a Haive job. */
  const seedJob = async (org: string, source: string, o: { name: string; email: string; number: string; amount: number; hoops?: Record<string, unknown>; purchaseOrders?: { status: string }[] }) => {
    const created = daysAgo(20);
    const client = { contactName: o.name, companyName: `${o.name} Pty`, email: o.email };
    await connection.collection('crm_contacts').insertOne({ organizationId: org, dataSourceId: source, name: o.name, email: o.email, sourceCreatedAt: created });
    const dealId = (
      await connection.collection('crm_deals').insertOne({
        organizationId: org,
        dataSourceId: source,
        sourceProvider: 'hoops',
        externalId: `${PREFIX}-${o.number}`,
        name: `#${o.number} · ${o.name}`,
        dealStatus: 'won',
        monetaryValue: o.amount,
        createdAt: created,
        sourceData: { status: 'ACCEPTED', ...(o.hoops ?? {}) },
      })
    ).insertedId.toString();
    const quotationId = (
      await connection.collection('crm_quotes').insertOne({ organizationId: org, dataSourceId: source, dealId, quoteNumber: o.number, quoteName: `Polos ${o.number}`, quoteAmount: o.amount, paidAmount: 0, currency: 'AUD', quoteStatus: 'accepted', clientApprovalStatus: 'approved', clientDetails: client, createdAt: created })
    ).insertedId.toString();
    const jobId = (
      await connection.collection(JOBS_COLLECTION).insertOne({
        organizationId: org,
        seq: 1,
        number: `J-${o.number}`,
        quotationId,
        quotationNumber: o.number,
        dealId,
        customer: { name: o.name, email: o.email },
        title: o.name,
        amount: o.amount,
        currency: 'AUD',
        statuses: {},
        purchaseOrders: (o.purchaseOrders ?? []).map((p, i) => ({ id: `po${i}`, vendor: 'Vendor', ...p })),
        shipments: [],
        history: [],
        createdAt: created,
        updatedAt: created,
      })
    ).insertedId;
    return { dealId, quotationId, jobId };
  };
  const job = (id: Types.ObjectId) => connection.collection(JOBS_COLLECTION).findOne({ _id: id });
  const square = (org: string, id: string, cents: number, email: string, ref: string, refunded = 0) =>
    connection.collection('square_payment_transactions').insertOne({ organizationId: org, providerPaymentId: id, provider: 'square', amount: cents, currency: 'AUD', paymentStatus: refunded ? (refunded >= cents ? 'refunded' : 'partially_refunded') : 'completed', paymentDate: daysAgo(1), refundedAmount: refunded, matchedEmailKey: email, transactionReference: ref, lastSyncedAt: NOW });
  const run = async (org = A) => {
    directory.invalidate(org);
    return service.runOrganization(org);
  };

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set (a throwaway database) to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    await connection.collection('organizations').insertMany([
      // A unique slug each: organizations.slug is uniquely indexed once any spec has loaded the
      // Organization schema, and two organizations without one collide on slug: null.
      { _id: orgA, name: `${PREFIX} A`, slug: `${PREFIX}-a`, prefix: PREFIX, timezone: 'Australia/Sydney', currency: 'AUD' },
      { _id: orgB, name: `${PREFIX} B`, slug: `${PREFIX}-b`, prefix: PREFIX, timezone: 'Australia/Sydney', currency: 'AUD' },
    ]);
    hoopsA = (await connection.collection('crm_data_sources').insertOne({ organizationId: A, key: 'hoops', provider: 'hoops', label: 'Hoops', status: 'active' })).insertedId.toString();
    hoopsB = (await connection.collection('crm_data_sources').insertOne({ organizationId: B, key: 'hoops', provider: 'hoops', label: 'Hoops', status: 'active' })).insertedId.toString();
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
    service = new JobAutomationService(connection, directory);
  });

  afterAll(async () => {
    for (const name of ['crm_data_sources', 'crm_contacts', 'crm_deals', 'crm_quotes', 'square_payment_transactions', JOBS_COLLECTION, JOB_AUTOMATION_STATE])
      await connection.collection(name).deleteMany({ organizationId: { $in: [A, B] } });
    await connection.collection('organizations').deleteMany({ prefix: PREFIX });
    await connection.close();
  });

  it('Hoops job in production → completed: Active Clients follows, once per change, without overruling a person', async () => {
    const { dealId, jobId } = await seedJob(A, hoopsA, { name: 'Jane Hoops', email: `jane.${PREFIX}@example.com`, number: 'H-2373', amount: 1000, hoops: { jobs: [{ number: '2373', completed: false }] } });

    expect(await run()).toMatchObject({ status: 'ok' });
    let doc = (await job(jobId))!;
    expect(doc.statuses.progress).toBe('in_progress');
    expect(doc.history.at(-1)).toMatchObject({ by: 'system:job-automation', byName: 'Hoops (automatic)', text: expect.stringMatching(/In progress — Hoops job #2373 is in production/) });

    // Running again with nothing new changes nothing and writes no history (duplicate events / retries are harmless).
    const historyLength = doc.history.length;
    expect(await run()).toMatchObject({ changed: 0, notes: 0 });
    expect((await job(jobId))!.history).toHaveLength(historyLength);

    // A person puts the job on hold: the same Hoops fact never moves it back.
    await connection.collection(JOBS_COLLECTION).updateOne({ _id: jobId }, { $set: { 'statuses.progress': 'hold' } });
    await run();
    expect((await job(jobId))!.statuses.progress).toBe('hold');

    // Hoops completes the job (the nightly sync rewrites sourceData): Done, whatever the board said.
    await connection.collection('crm_deals').updateOne({ _id: new Types.ObjectId(dealId) }, { $set: { 'sourceData.jobs': [{ number: '2373', completed: true, completedAt: daysAgo(0) }] } });
    expect(await run()).toMatchObject({ changed: 1 });
    doc = (await job(jobId))!;
    expect(doc.statuses.progress).toBe('done');
    expect(doc.automation.progress).toMatchObject({ applied: 'done', source: 'Hoops', fact: 'hoops:completed:2373' });
  });

  it('Square payments move Overall Status: part → Partially Paid, full → Payment Received, and a refund steps it back', async () => {
    const email = `pay.${PREFIX}@example.com`;
    const { jobId } = await seedJob(A, hoopsA, { name: 'Paul Payer', email, number: 'H-500', amount: 500 });
    await connection.collection(JOBS_COLLECTION).updateOne({ _id: jobId }, { $set: { 'statuses.payment': 'waiting_payment' } });

    await run();
    expect((await job(jobId))!.statuses.payment).toBe('waiting_payment'); // no provider payment yet: nothing to say

    await square(A, `${PREFIX}-p1`, 20000, email, 'H-500');
    await run();
    expect((await job(jobId))!.statuses.payment).toBe('partially_paid');

    await square(A, `${PREFIX}-p2`, 30000, email, 'H-500');
    await run();
    let doc = (await job(jobId))!;
    expect(doc.statuses.payment).toBe('received');
    expect(doc.history.at(-1).text).toMatch(/Payment Received — Square confirmed AUD 500\.00 of AUD 500\.00/);

    // The second payment is refunded in Square: back to part paid (the automation wrote "received", so it may move it).
    await connection.collection('square_payment_transactions').updateOne({ organizationId: A, providerPaymentId: `${PREFIX}-p2` }, { $set: { refundedAmount: 30000, paymentStatus: 'refunded' } });
    await run();
    doc = (await job(jobId))!;
    expect(doc.statuses.payment).toBe('partially_paid');
  });

  it('a payment never overwrites a non-payment Overall Status the team chose; it is noted once instead', async () => {
    const email = `ready.${PREFIX}@example.com`;
    const { jobId } = await seedJob(A, hoopsA, { name: 'Rita Ready', email, number: 'H-700', amount: 700 });
    await connection.collection(JOBS_COLLECTION).updateOne({ _id: jobId }, { $set: { 'statuses.payment': 'ready_for_pickup' } });
    await square(A, `${PREFIX}-r1`, 70000, email, 'H-700');
    expect(await run()).toMatchObject({ status: 'ok' });
    let doc = (await job(jobId))!;
    expect(doc.statuses.payment).toBe('ready_for_pickup');
    expect(doc.history.filter((h: { text: string }) => /left as the team set it/.test(h.text))).toHaveLength(1);
    await run();
    doc = (await job(jobId))!;
    expect(doc.history.filter((h: { text: string }) => /left as the team set it/.test(h.text))).toHaveLength(1);
  });

  it('purchase orders drive Purchasing; On Hold set by a person is kept', async () => {
    const { jobId } = await seedJob(A, hoopsA, { name: 'Pete PO', email: `po.${PREFIX}@example.com`, number: 'H-900', amount: 900, purchaseOrders: [{ status: 'ordered' }, { status: 'to_order' }] });
    await run();
    expect((await job(jobId))!.statuses.purchasing).toBe('partially_ordered');
    await connection.collection(JOBS_COLLECTION).updateOne({ _id: jobId }, { $set: { 'purchaseOrders.1.status': 'received', 'purchaseOrders.0.status': 'received' } });
    await run();
    expect((await job(jobId))!.statuses.purchasing).toBe('received');
    await connection.collection(JOBS_COLLECTION).updateOne({ _id: jobId }, { $set: { 'statuses.purchasing': 'on_hold', 'purchaseOrders.1.status': 'ordered' } });
    await run();
    expect((await job(jobId))!.statuses.purchasing).toBe('on_hold');
  });

  it('organizations stay apart, an organization can turn it off, and the status view shows it', async () => {
    const { jobId: jobB } = await seedJob(B, hoopsB, { name: 'Bea Other', email: `bea.${PREFIX}@example.com`, number: 'H-2373', amount: 1000, hoops: { jobs: [{ number: '2373', completed: true }] } });
    await run(A);
    expect((await job(jobB))!.statuses.progress).toBeUndefined(); // A's run never touches B's jobs

    await service.setEnabled(owner(B), false);
    expect(await run(B)).toMatchObject({ status: 'disabled' });
    expect((await job(jobB))!.statuses.progress).toBeUndefined();
    const statusB = await new SyncStatusService(connection).status(B);
    expect(statusB.sources.find((s) => s.key === 'job_automation')).toMatchObject({ connected: false, status: 'disabled' });

    await service.setEnabled(owner(B), true);
    expect(await run(B)).toMatchObject({ status: 'ok', changed: 1 });
    expect((await job(jobB))!.statuses.progress).toBe('done');
    const statusA = await new SyncStatusService(connection).status(A);
    expect(statusA.sources.find((s) => s.key === 'job_automation')).toMatchObject({ connected: true, status: 'ok', mechanism: 'polling' });
  });

  it('two runs at once: one does the work, the other reports busy', async () => {
    const [x, y] = await Promise.all([run(A), run(A)]);
    expect([x.status, y.status].sort()).toEqual(['busy', 'ok']);
  });
});
