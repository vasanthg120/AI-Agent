// Customer Growth against a REAL MongoDB (a throwaway database on the local
// server, dropped afterwards — never the database .env points to): unique
// indexes, idempotent runs, the notification ledger, automatic conversion,
// organization isolation, permissions and the daily-run claim. Only the
// customer directory (its input) and the notification delivery are replaced.
//
// Skipped automatically when no local MongoDB answers.

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import mongoose, { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';
import type { JwtPayload } from '../auth/jwt-payload.interface';
import type { GrowthCustomerBasis } from '../customer-intelligence/customer-directory.service';
import type { OrderRecord } from '../customer-intelligence/customer-profile.builder';
import { CustomerGrowthScheduler } from './customer-growth.scheduler';
import { CustomerGrowthService, NOTIFICATION_LEDGER, OPPORTUNITIES } from './customer-growth.service';

const BASE = process.env.GROWTH_TEST_MONGO_BASE ?? 'mongodb://127.0.0.1:27017';
const DB = `haive_growth_it_${process.pid}`;
const suite = mongoReachable(BASE) ? describe : describe.skip;

const DAY = 86_400_000;
const ago = (n: number) => new Date(Date.now() - n * DAY);

function order(id: string, daysAgo: number, value: number): OrderRecord {
  return { id, label: id, date: ago(daysAgo), value, cost: null, paid: 0, quotationId: id, fromWonDeal: false, billable: true };
}
function customer(id: string, orderAges: number[], over: Partial<GrowthCustomerBasis> = {}): GrowthCustomerBasis {
  const orders = orderAges.map((a, i) => order(`${id}-o${i}`, a, 1000 + i));
  return {
    id,
    name: `Customer ${id}`,
    keys: [`e:${id}@x.test`],
    archived: false,
    currency: 'INR',
    orders,
    payment: { status: 'nothing_due', label: 'Nothing due', billed: 0, paid: null, outstanding: null, overdueAmount: 0 },
    quotes: orders.map((o) => ({
      id: o.id,
      number: o.id.toUpperCase(),
      date: o.date,
      amount: o.value,
      state: 'accepted' as const,
      taxLines: [],
      taxAmount: 0,
      items: [{ productId: 'p1', description: 'Widget', quantity: 10, unitPrice: 100, discount: 0, taxRate: 0, lineSubtotal: 1000, lineTotal: 1000 }],
    })),
    invoices: [],
    ...over,
  };
}

suite('customer growth (integration, real MongoDB)', () => {
  let conn: Connection;
  let service: CustomerGrowthService;
  let scheduler: CustomerGrowthScheduler;
  const orgA = new Types.ObjectId().toString();
  const orgB = new Types.ObjectId().toString();
  const rep = new Types.ObjectId();
  const boss = new Types.ObjectId();
  const bystander = new Types.ObjectId();
  const sent: { userId: string; title: string; entityType?: string; entityId?: string; organizationId?: string }[] = [];
  // The directory's view of each business: what the tests change to simulate new records.
  const directoryData: Record<string, GrowthCustomerBasis[]> = {};

  const caller = (org: string, over: Partial<JwtPayload> = {}): JwtPayload =>
    ({ sub: rep.toString(), organizationId: org, email: 'rep@x.test', roles: ['manager'], ...over }) as JwtPayload;

  beforeAll(async () => {
    conn = await mongoose.createConnection(`${BASE}/${DB}`, { serverSelectionTimeoutMS: 3000 }).asPromise();
    await conn.collection('organizations').insertMany([
      { _id: new Types.ObjectId(orgA), name: 'A', timezone: 'Asia/Kolkata' },
      { _id: new Types.ObjectId(orgB), name: 'B', timezone: 'Australia/Sydney' },
    ]);
    await conn.collection('users').insertMany([
      { _id: rep, organizationId: orgA, roles: ['manager'], active: true, reportingManagerId: boss.toString(), name: 'Rep' },
      { _id: boss, organizationId: orgA, roles: ['admin'], active: true, name: 'Boss' },
      { _id: bystander, organizationId: orgA, roles: ['agent_user'], permissions: [], active: true, name: 'Bystander' },
    ]);
    const directory = {
      growthBasis: async (organizationId: string, onlyId?: string) => {
        const all = directoryData[organizationId] ?? [];
        if (onlyId && !all.some((c) => c.id === onlyId)) throw new NotFoundException('Customer not found.');
        return { currency: 'INR', customers: onlyId ? all.filter((c) => c.id === onlyId) : all };
      },
    };
    const notifications = {
      create: async (userId: string, dto: { title: string; entityType?: string; entityId?: string }, organizationId?: string) => {
        sent.push({ userId, title: dto.title, entityType: dto.entityType, entityId: dto.entityId, organizationId });
        return {};
      },
    };
    const unused = {} as never;
    service = new CustomerGrowthService(conn, directory as never, notifications as never, unused, unused, unused, { get: () => undefined } as never);
    await service.onModuleInit();
    scheduler = new CustomerGrowthScheduler(conn, service);
  });

  afterAll(async () => {
    if (conn) {
      await conn.dropDatabase();
      await conn.close();
    }
  });

  beforeEach(() => {
    // Every 30 days, the last 30 days ago: due today. Last 1 day ago: next one in ~29 days (not yet).
    directoryData[orgA] = [
      customer('due', [90, 60, 30], { repUserId: rep.toString(), repName: 'Rep' }),
      customer('later', [61, 31, 1]),
      customer('gone', [400, 370, 340]),
      customer('archived', [90, 60, 30], { archived: true }),
    ];
    directoryData[orgB] = [customer('b-due', [90, 60, 30])];
  });

  const opps = (org: string) => conn.collection(OPPORTUNITIES).find({ organizationId: org }).toArray();

  it('raises one opportunity per due customer, and running again changes nothing', async () => {
    const a = await service.analysis(orgA, true);
    const first = await service.syncCustomers(a, undefined, false);
    expect(first.created).toBe(2); // due + gone (overdue); later is outside the window; archived skipped
    const second = await service.syncCustomers(await service.analysis(orgA, true), undefined, false);
    expect(second.created).toBe(0);
    const docs = await opps(orgA);
    expect(docs.map((d) => d.customerId).sort()).toEqual(['due', 'gone']);
    const due = docs.find((d) => d.customerId === 'due')!;
    expect(due).toMatchObject({ status: 'not_contacted', method: 'predicted', assignedUserId: rep.toString() });
    // The unique index refuses a second opportunity for the same cycle outright.
    await expect(conn.collection(OPPORTUNITIES).insertOne({ organizationId: orgA, customerId: 'due', cycleKey: due.cycleKey })).rejects.toMatchObject({ code: 11000 });
  });

  it('notifies the salesperson and their reporting manager once per situation', async () => {
    sent.length = 0;
    await service.syncCustomers(await service.analysis(orgA, true), undefined, true);
    const forDue = sent.filter((n) => n.entityId === 'due');
    expect(new Set(forDue.map((n) => n.userId))).toEqual(new Set([rep.toString(), boss.toString()]));
    expect(forDue.every((n) => n.entityType === 'customer' && n.organizationId === orgA)).toBe(true);
    // Nobody assigned → owners/admins; never the bystander, who cannot open Customers.
    const forGone = sent.filter((n) => n.entityId === 'gone');
    expect([...new Set(forGone.map((n) => n.userId))]).toEqual([boss.toString()]);
    // Two different situations (overdue, and nobody has contacted them), each sent once.
    expect(forGone.map((n) => n.title.split(':')[0]).sort()).toEqual(['Not contacted yet', 'Reorder overdue']);
    expect(sent.some((n) => n.userId === bystander.toString())).toBe(false);
    const count = sent.length;
    await service.syncCustomers(await service.analysis(orgA, true), undefined, true);
    expect(sent.length).toBe(count);
    expect(await conn.collection(NOTIFICATION_LEDGER).countDocuments({ organizationId: orgA })).toBe(count);
  });

  it('a new order converts the open opportunity automatically', async () => {
    const before = (await opps(orgA)).find((d) => d.customerId === 'due')!;
    directoryData[orgA][0] = customer('due', [90, 60, 30, 0], { repUserId: rep.toString() });
    const r = await service.syncCustomers(await service.analysis(orgA, true), ['due'], false);
    expect(r.converted).toBe(1);
    const after = await conn.collection(OPPORTUNITIES).findOne({ _id: before._id });
    expect(after).toMatchObject({ status: 'converted', convertedOrderId: 'due-o3' });
    // The new cycle is not due yet: no new opportunity.
    expect((await opps(orgA)).filter((d) => d.customerId === 'due')).toHaveLength(1);
  });

  it('follow-up actions, with validation and history', async () => {
    const gone = (await opps(orgA)).find((d) => d.customerId === 'gone')!;
    const id = gone._id.toString();
    const contacted = await service.updateFollowUp(caller(orgA), id, { action: 'mark_contacted', note: 'Called, will check stock', nextFollowUpOn: '2030-01-02' });
    expect(contacted).toMatchObject({ status: 'contacted', nextFollowUpOn: '2030-01-02' });
    expect(contacted.notes).toHaveLength(1);
    await expect(service.updateFollowUp(caller(orgA), id, { action: 'mark_lost' })).rejects.toThrow(/Say why/);
    const lost = await service.updateFollowUp(caller(orgA), id, { action: 'mark_lost', lostReason: 'Moved to a competitor' });
    expect(lost).toMatchObject({ status: 'lost', lostReason: 'Moved to a competitor' });
    // A lost opportunity is not raised again for the same cycle.
    const r = await service.syncCustomers(await service.analysis(orgA, true), ['gone'], false);
    expect(r.created).toBe(0);
    await expect(service.updateFollowUp(caller(orgA), id, { action: 'schedule', nextFollowUpOn: '2030-01-05' })).rejects.toThrow(/no longer open/);
    const reopened = await service.updateFollowUp(caller(orgA), id, { action: 'reopen' });
    expect(reopened.status).toBe('contacted');
    expect(reopened.history.map((h: { status: string }) => h.status)).toEqual(['not_contacted', 'contacted', 'lost', 'contacted']);
  });

  it('assigning respects the organization', async () => {
    const gone = (await opps(orgA)).find((d) => d.customerId === 'gone')!;
    const assigned = await service.updateFollowUp(caller(orgA, { roles: ['admin'] }), gone._id.toString(), { action: 'assign', assigneeId: rep.toString() });
    expect(assigned).toMatchObject({ assignedUserId: rep.toString(), assignedName: 'Rep' });
    const outsider = new Types.ObjectId();
    await conn.collection('users').insertOne({ _id: outsider, organizationId: orgB, roles: ['manager'], active: true });
    await expect(service.updateFollowUp(caller(orgA, { roles: ['admin'] }), gone._id.toString(), { action: 'assign', assigneeId: outsider.toString() })).rejects.toThrow(/not an active member/);
  });

  it('keeps businesses apart', async () => {
    await service.syncCustomers(await service.analysis(orgB, true), undefined, false);
    const listA = await service.listFollowUps(caller(orgA), { view: 'all' });
    const listB = await service.listFollowUps(caller(orgB), { view: 'all' });
    expect(listA.items.every((i) => i.customerId !== 'b-due')).toBe(true);
    expect(listB.items.map((i) => i.customerId)).toEqual(['b-due']);
    const fromA = (await opps(orgA))[0]._id.toString();
    await expect(service.updateFollowUp(caller(orgB), fromA, { action: 'add_note', note: 'x' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.customerIntelligence(caller(orgB), 'due')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a permission list without customers:edit may look but not change', async () => {
    const viewer = caller(orgA, { roles: ['agent_user'], permissions: ['customers:view'] });
    const gone = (await opps(orgA)).find((d) => d.customerId === 'gone')!;
    await expect(service.updateFollowUp(viewer, gone._id.toString(), { action: 'add_note', note: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.setExpectedReorder(viewer, 'gone', '2030-01-01')).rejects.toBeInstanceOf(ForbiddenException);
    const view = await service.customerIntelligence(viewer, 'gone');
    expect(view.canEdit).toBe(false);
  });

  it('a reorder date set by hand moves the follow-up and is labelled manual', async () => {
    const r = await service.setExpectedReorder(caller(orgA), 'gone', '2031-05-01');
    expect(r).toMatchObject({ method: 'manual', expectedOn: '2031-05-01' });
    const view = await service.customerIntelligence(caller(orgA), 'gone');
    expect(view.reorder.method).toBe('manual');
    expect(view.opportunity).toMatchObject({ expectedReorderOn: '2031-05-01' });
  });

  it('the dashboard counts only this business', async () => {
    const dash = await service.dashboard(caller(orgB));
    expect(dash).toMatchObject({ totalCustomers: 1, openOpportunities: 1 });
  });

  it('the daily run happens once per business per local day', async () => {
    const noon = new Date();
    const ranFirst = await scheduler.runIfDue(orgB, 'UTC', new Date(Date.UTC(noon.getUTCFullYear(), noon.getUTCMonth(), noon.getUTCDate(), 23)));
    const ranAgain = await scheduler.runIfDue(orgB, 'UTC', new Date(Date.UTC(noon.getUTCFullYear(), noon.getUTCMonth(), noon.getUTCDate(), 23, 30)));
    expect([ranFirst, ranAgain]).toEqual([true, false]);
    // Before the configured hour, nothing runs.
    expect(await scheduler.runIfDue(orgA, 'UTC', new Date(Date.UTC(2030, 0, 1, 2)))).toBe(false);
  });
});
