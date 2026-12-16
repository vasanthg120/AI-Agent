// Agent governance over real HTTP: the whole application, real sessions, guards
// and validation, and a REAL MongoDB (a throwaway database, dropped afterwards).
// Only the rate limiter's counter is replaced, so many requests can be made.
//
// Budgets are exercised through the real ReservationService and wallet.
// check these 
// Skipped automatically when no local MongoDB answers.
// check these agent implementation
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';
import type { ReservationService } from '../billing/reservation.service';
import type { AuditTrailService } from './audit-trail.service';
import type { BudgetGovernanceService } from './budget-governance.service';

const TEST_DB = `haive_governance_it_${process.pid}`;
const baseUri = (process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');

async function mongoUp(): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mongoose = require('mongoose') as typeof import('mongoose');
  try {
    const c = await mongoose.createConnection(`${baseUri}/${TEST_DB}`, { serverSelectionTimeoutMS: 2500 }).asPromise();
    await c.close();
    return true;
  } catch {
    return false;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Person = { id: string; org: string; token: string };

// With no server the tests show as SKIPPED, never as passed.
const suite = mongoReachable(baseUri) ? describe : describe.skip;

suite('agent governance (integration, real MongoDB)', () => {
  let app: INestApplication | undefined;
  let db: Connection;
  let base = '';
  let skip = false;
  let reservations: ReservationService;
  let budgets: BudgetGovernanceService;
  let audit: AuditTrailService;
  let sign: (payload: object) => string;
  const previousEnv = { ...process.env };

  let orgA: string;
  let orgB: string;
  let owner: Person;
  let admin: Person;
  let manager: Person;
  let member: Person;
  let delegate: Person; // a permission-list user given settings:manage
  let stranger: Person; // owner of another organization

  async function person(org: string, roles: string[], extra: Record<string, unknown> = {}): Promise<Person> {
    const _id = new Types.ObjectId();
    const jti = randomUUID();
    const email = `${_id}@example.test`;
    await db.collection('users').insertOne({
      _id, organizationId: org, email, name: roles[0], passwordHash: 'x', roles, active: true, aiAccessEnabled: true,
      sessions: [{ jti, device: 'test', createdAt: new Date(), lastSeenAt: new Date() }], ...extra,
    });
    return { id: String(_id), org, token: sign({ sub: String(_id), email, roles, organizationId: org, jti }) };
  }

  async function call(who: Person | string | null, method: string, path: string, body?: unknown) {
    const token = typeof who === 'string' ? who : who?.token;
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, body: json, text };
  }

  async function approval(overrides: Record<string, unknown> = {}) {
    const record = {
      _id: `apr-${randomUUID()}`, organizationId: orgA, requestedBy: member.id, tool: 'send_email', category: 'communication',
      approverLevel: 'manager', allowSelfApproval: false, payload: { to: 'x@example.test' }, payloadHash: 'h',
      dedupeKey: randomUUID(), workflowId: '', stepId: '', correlationId: 'req-1', agentId: 'default', status: 'pending',
      open: true, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600_000), decidedBy: null, decidedAt: null,
      comment: '', consumedAt: null, consumedBy: null, ...overrides,
    };
    await db.collection('agent_approvals').insertOne(record as any);
    return record;
  }

  beforeAll(async () => {
    if (!(await mongoUp())) {
      skip = true;
      return;
    }
    process.env.MONGO_URI = `${baseUri}/${TEST_DB}`;
    process.env.MONGODB_URI = process.env.MONGO_URI;
    process.env.SMTP_HOST = '';
    process.env.JWT_SECRET ??= 'integration-test-secret';
    process.env.AGENT_GOVERNANCE_ENABLED = '1';
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const { ThrottlerStorage } = require('@nestjs/throttler') as typeof import('@nestjs/throttler');
    const { getConnectionToken } = require('@nestjs/mongoose') as typeof import('@nestjs/mongoose');
    const { ReservationService: Reservations } = require('../billing/reservation.service') as typeof import('../billing/reservation.service');
    const { BudgetGovernanceService: Budgets } = require('./budget-governance.service') as typeof import('./budget-governance.service');
    const { AuditTrailService: Audit } = require('./audit-trail.service') as typeof import('./audit-trail.service');
    const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
    /* eslint-enable @typescript-eslint/no-require-imports */
    sign = (payload) => jwt.sign(payload as object, process.env.JWT_SECRET!, { expiresIn: '1h' });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({ increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(getConnectionToken());
    reservations = app.get(Reservations);
    budgets = app.get(Budgets, { strict: false });
    audit = app.get(Audit, { strict: false });
  }, 120_000);

  beforeEach(async () => {
    if (skip) return;
    process.env.AGENT_GOVERNANCE_ENABLED = '1';
    for (const name of [
      'agent_governance_policies', 'agent_permission_rules', 'agent_approvals', 'agent_audit_events', 'agent_audit_heads',
      'agent_audit_checkpoints', 'governance_budgets', 'governance_budget_counters', 'users', 'organizations', 'wallets',
      'credit_reservations', 'creditreservations', 'agent_executions',
    ]) {
      await db.collection(name).deleteMany({});
    }
    const [a, b] = [new Types.ObjectId(), new Types.ObjectId()];
    await db.collection('organizations').insertMany([
      { _id: a, name: 'A', slug: `a-${a}`, status: 'active', dynamicAgentsSettings: { enabled: true } },
      { _id: b, name: 'B', slug: `b-${b}`, status: 'active' },
    ]);
    orgA = String(a);
    orgB = String(b);
    owner = await person(orgA, ['owner']);
    admin = await person(orgA, ['admin']);
    manager = await person(orgA, ['manager']);
    member = await person(orgA, ['consultant']);
    delegate = await person(orgA, ['agent_user'], { permissions: ['settings:view', 'settings:manage', 'ai_agent:view'] });
    stranger = await person(orgB, ['owner']);
  });

  afterAll(async () => {
    if (db) await db.dropDatabase();
    await app?.close();
    process.env = previousEnv;
  });

  const it_ = (name: string, body: () => Promise<void>) =>
    it(name, async () => {
      if (skip) return console.warn('No local MongoDB: skipped');
      await body();
    }, 60_000);

  const enable = (who: Person = owner, extra: object = {}) => call(who, 'PUT', '/agent-governance/policy', { enabled: true, ...extra });

  // --- access control ---

  it_('with the platform switch off, nothing is offered', async () => {
    process.env.AGENT_GOVERNANCE_ENABLED = '';
    expect((await call(owner, 'GET', '/agent-governance/status')).body).toEqual({ enabled: false, active: false, canManage: false, canDecide: false });
    for (const path of ['policy', 'approvals', 'budgets', 'audit']) {
      expect((await call(owner, 'GET', `/agent-governance/${path}`)).status).toBe(404);
    }
  });

  it_('only owners and admins configure governance or read the audit trail', async () => {
    const routes: [string, string, object?][] = [
      ['GET', '/agent-governance/policy'], ['PUT', '/agent-governance/policy', { enabled: true }],
      ['GET', '/agent-governance/catalog'], ['GET', '/agent-governance/permissions'],
      ['PUT', `/agent-governance/permissions/user/${'0'.repeat(24)}`, { deny: { tools: ['crm_deal'] } }],
      ['GET', '/agent-governance/budgets'], ['POST', '/agent-governance/budgets', { scope: 'organization', period: 'daily', limitCredits: 10 }],
      ['GET', '/agent-governance/audit'], ['GET', '/agent-governance/audit/export'], ['GET', '/agent-governance/audit/verify'],
    ];
    for (const [method, path, body] of routes) {
      // A permission list can't grant it: whoever held it could widen their own access.
      for (const who of [manager, member, delegate]) {
        expect([path, (await call(who, method, path, body)).status]).toEqual([path, 403]);
      }
      expect((await call(null, method, path, body)).status).toBe(401);
    }
    expect((await call(admin, 'GET', '/agent-governance/policy')).status).toBe(200);
    expect(await db.collection('agent_governance_policies').countDocuments()).toBe(0);
  });

  it_('the agent service’s own token can neither configure nor approve', async () => {
    const service = sign({ sub: owner.id, organizationId: orgA, roles: ['service', 'owner', 'admin'] });
    const request = await approval();
    for (const [method, path, body] of [
      ['GET', '/agent-governance/policy'], ['PUT', '/agent-governance/policy', { enabled: false }],
      ['POST', `/agent-governance/approvals/${request._id}/decision`, { decision: 'approve' }],
    ] as [string, string, object?][]) {
      expect((await call(service, method, path, body)).status).toBe(403);
    }
    expect((await db.collection('agent_approvals').findOne({ _id: request._id as any }))?.status).toBe('pending');
  });

  it_('policy input is validated, and no organization can be named in a request', async () => {
    for (const body of [
      { autonomyLevel: 'unlimited' }, { maxDelegationDepth: 99 }, { organizationId: orgB, enabled: true },
      { auditRetentionDays: 1 }, { budgetTimezone: 'Mars/Base' },
      { approvalRules: [{ id: 'r', category: 'communication', approverLevel: 'nobody', expiresInHours: 1, allowSelfApproval: false }] },
      { businessHours: { enabled: true, scope: 'writes', timezone: 'UTC', days: [9], start: '09:00', end: '18:00' } },
    ]) {
      expect([body, (await call(owner, 'PUT', '/agent-governance/policy', body)).status]).toEqual([body, 400]);
    }
    expect((await call(owner, 'GET', `/agent-governance/audit?organizationId=${orgB}`)).status).toBe(400);
  });

  it_('permission rules are saved, recorded and revocable', async () => {
    const path = `/agent-governance/permissions/user/${member.id}`;
    expect((await call(owner, 'PUT', path, { deny: { tools: ['send_email'] }, allow: { integrations: [] } })).status).toBe(200);
    const stored = await db.collection('agent_permission_rules').findOne({ organizationId: orgA });
    expect(stored).toMatchObject({ subjectType: 'user', subjectId: member.id, deny: { tools: ['send_email'] }, allow: { integrations: [] } });
    expect((await call(owner, 'PUT', path, { deny: { tools: ['not_a_tool'] } })).status).toBe(400);
    expect((await call(owner, 'DELETE', path)).body).toEqual({ removed: true });
    const history = (await call(owner, 'GET', '/agent-governance/permissions/history')).body;
    expect(history.items.map((e: any) => e.outcome)).toEqual(['removed', 'applied']);
    expect(history.items[1].details.after).toContain('send_email');
    expect(history.items[1].actorUserId).toBe(owner.id);
  });

  it_('one organization can’t see or change another’s governance', async () => {
    await enable();
    await call(owner, 'PUT', `/agent-governance/permissions/role/manager`, { deny: { tools: ['send_email'] } });
    const budget = (await call(owner, 'POST', '/agent-governance/budgets', { scope: 'organization', period: 'daily', limitCredits: 100 })).body;
    const request = await approval();

    expect((await call(stranger, 'GET', `/agent-governance/approvals/${request._id}`)).status).toBe(404);
    expect((await call(stranger, 'POST', `/agent-governance/approvals/${request._id}/decision`, { decision: 'approve' })).status).toBe(404);
    expect((await call(stranger, 'POST', `/agent-governance/approvals/${request._id}/cancel`)).status).toBe(404);
    expect((await call(stranger, 'GET', '/agent-governance/approvals?view=all')).body).toEqual([]);
    expect((await call(stranger, 'GET', '/agent-governance/budgets')).body).toEqual([]);
    expect((await call(stranger, 'PUT', `/agent-governance/budgets/${budget.id}`, { scope: 'organization', period: 'daily', limitCredits: 1 })).status).toBe(404);
    expect((await call(stranger, 'DELETE', `/agent-governance/budgets/${budget.id}`)).status).toBe(404);
    expect((await call(stranger, 'PUT', `/agent-governance/permissions/user/${member.id}`, { deny: { tools: ['crm_deal'] } })).status).toBe(404);
    expect((await call(stranger, 'PUT', `/agent-governance/permissions/organization/${orgA}`, { deny: { tools: ['crm_deal'] } })).status).toBe(404);
    expect((await call(stranger, 'POST', '/agent-governance/budgets', { scope: 'user', scopeId: member.id, period: 'daily', limitCredits: 1 })).status).toBe(404);
    expect((await call(stranger, 'GET', '/agent-governance/audit')).body.items).toEqual([]);
    expect((await call(stranger, 'GET', '/agent-governance/permissions')).body).toEqual([]);
    expect((await call(stranger, 'GET', '/agent-governance/catalog')).body.users.map((u: any) => u.id)).toEqual([stranger.id]);
  });

  // --- approvals ---

  it_('approvals are routed by role, and nobody decides their own', async () => {
    const forManager = await approval();
    const forAdmin = await approval({ approverLevel: 'admin' });
    const own = await approval({ requestedBy: admin.id, approverLevel: 'admin' });
    const decide = (who: Person, id: string) => call(who, 'POST', `/agent-governance/approvals/${id}/decision`, { decision: 'approve' });

    expect((await decide(member, forManager._id)).status).toBe(403); // the requester
    expect((await decide(delegate, forManager._id)).status).toBe(404);
    expect((await decide(manager, forAdmin._id)).status).toBe(404);
    expect((await decide(admin, own._id)).status).toBe(403);
    expect((await call(manager, 'GET', '/agent-governance/approvals?view=to_decide')).body.map((a: any) => a.id)).toEqual([forManager._id]);
    expect((await call(manager, 'GET', '/agent-governance/approvals?view=all')).status).toBe(403);

    const approved = await decide(manager, forManager._id);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'approved', decidedBy: manager.id });
    expect(approved.body).not.toHaveProperty('dedupeKey');
    expect((await decide(owner, own._id)).status).toBe(200);
  });

  it_('a decision happens once, however many arrive together', async () => {
    const request = await approval();
    const path = `/agent-governance/approvals/${request._id}/decision`;
    const results = await Promise.all([
      call(manager, 'POST', path, { decision: 'approve' }),
      call(admin, 'POST', path, { decision: 'reject' }),
      call(owner, 'POST', path, { decision: 'approve' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await db.collection('agent_audit_events').countDocuments({ eventType: 'approval_decided' })).toBe(1);
  });

  it_('an expired, consumed or cancelled request can’t be decided again', async () => {
    const expired = await approval({ expiresAt: new Date(Date.now() - 1000) });
    const consumed = await approval({ status: 'consumed', open: false });
    for (const record of [expired, consumed]) {
      const result = await call(manager, 'POST', `/agent-governance/approvals/${record._id}/decision`, { decision: 'approve' });
      expect(result.status).toBe(409);
    }
    expect((await db.collection('agent_approvals').findOne({ _id: expired._id as any }))?.status).toBe('expired');
    expect((await db.collection('agent_approvals').findOne({ _id: consumed._id as any }))?.status).toBe('consumed');
  });

  it_('request changes needs a note; cancelling is for the requester or an admin', async () => {
    const request = await approval();
    const path = `/agent-governance/approvals/${request._id}`;
    expect((await call(manager, 'POST', `${path}/decision`, { decision: 'request_changes' })).status).toBe(400);
    expect((await call(manager, 'POST', `${path}/cancel`)).status).toBe(403);
    expect((await call(manager, 'POST', `${path}/decision`, { decision: 'approve', status: 'consumed' })).status).toBe(400);
    expect((await call(member, 'POST', `${path}/cancel`)).body.status).toBe('cancelled');
    expect((await call(member, 'POST', `${path}/cancel`)).status).toBe(409);
  });

  it_('an approval must be used within a day', async () => {
    const request = await approval({ expiresAt: new Date(Date.now() + 14 * 86_400_000) });
    await call(manager, 'POST', `/agent-governance/approvals/${request._id}/decision`, { decision: 'approve' });
    const stored = await db.collection('agent_approvals').findOne({ _id: request._id as any });
    expect(stored!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
  });

  // --- audit ---

  const write = async (count: number, organizationId = orgA) => {
    for (let n = 0; n < count; n += 1) await audit.append(organizationId, 'test_event', { executionId: String(n), actorUserId: member.id });
  };

  it_('the audit chain verifies, and shows alteration, removal and truncation', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, n) => audit.append(orgA, 'test_event', { executionId: String(n) })));
    const verify = async () => (await call(owner, 'GET', '/agent-governance/audit/verify')).body;
    expect(await verify()).toMatchObject({ ok: true, checked: 20, problems: [] });
    const events = db.collection('agent_audit_events');

    const original = (await events.findOne({ organizationId: orgA, seq: 5 }))!;
    await events.updateOne({ _id: original._id }, { $set: { outcome: 'rewritten' } });
    expect((await verify()).problems).toContain('Record 5 has been altered.');
    await events.replaceOne({ _id: original._id }, original);

    const removed = (await events.findOne({ organizationId: orgA, seq: 9 }))!;
    await events.deleteOne({ _id: removed._id });
    expect((await verify()).problems).toContain('Records 9 to 9 are missing.');
    await events.insertOne(removed);

    await events.deleteMany({ organizationId: orgA, seq: { $gte: 18 } });
    expect((await verify()).problems).toContain('The newest records (up to 20) are missing.');
    await audit.append(orgA, 'test_event');
    expect((await verify()).ok).toBe(false); // writing more doesn't hide the gap
  });

  it_('audit search is filtered, date-ranged and bound to the organization', async () => {
    await write(3);
    await write(2, orgB);
    await audit.append(orgA, 'tool_blocked', { tool: 'send_email', reason: 'password=hunter2 for jane@example.test' });
    const get = async (query: string) => (await call(owner, 'GET', `/agent-governance/audit${query}`)).body;
    expect((await get('')).total).toBe(4);
    expect((await get('?eventType=tool_blocked')).items).toHaveLength(1);
    expect((await get('?correlationId=1')).total).toBe(1);
    expect((await get('?search=send_')).total).toBe(1);
    expect((await get('?search=.*')).total).toBe(0);
    expect((await get('?from=2000-01-01&to=2000-01-02')).total).toBe(0);
    expect((await get(`?from=2000-01-01&to=${new Date().toISOString().slice(0, 10)}`)).total).toBe(4);
    expect((await get('?page=2&limit=3')).items).toHaveLength(1);
    const text = JSON.stringify(await get(''));
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('jane@example.test');
    expect(text).not.toContain(orgB);
  });

  it_('export is CSV-safe, recorded, and holds only this organization', async () => {
    await audit.append(orgA, 'test_event', { actorUserId: '=HYPERLINK("http://evil")' });
    await write(1, orgB);
    const csv = await call(owner, 'GET', '/agent-governance/audit/export?format=csv');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('"\'=HYPERLINK(""http://evil"")"');
    expect(csv.text).not.toContain(orgB);
    const json = await call(owner, 'GET', '/agent-governance/audit/export?format=json');
    expect(json.body.map((e: any) => e.eventType)).toEqual(['test_event', 'audit_exported']);
  });

  it_('retention removes only the oldest records and what is left still verifies', async () => {
    await write(5);
    // 200 days from now, with 90 days' retention, all five are past it.
    expect(await audit.purge(orgA, 90, new Date(Date.now() + 200 * 86_400_000))).toBe(5);
    await write(2);
    expect(await audit.verify(orgA)).toMatchObject({ ok: true });
    expect(await audit.purge(orgA, 90)).toBe(0);
    expect(await audit.purge(orgA, 1)).toBe(0); // never below the 90-day floor
    await db.collection('agent_audit_checkpoints').updateOne({ _id: orgA as any }, { $set: { seq: 3 } });
    expect((await audit.verify(orgA)).ok).toBe(false);
  });

  // --- budgets, through the real reservation service and wallet ---

  const fund = async (credits = 10_000) => {
    await reservations.reserve(orgA, member.id, 'warmup', 'c');
    await reservations.release('warmup');
    await db.collection('wallets').updateOne({ organizationId: orgA }, { $set: { balanceCredits: credits, reservedCredits: 0 } });
    await db.collection('governance_budget_counters').deleteMany({});
    await db.collection('agent_audit_events').deleteMany({});
    await db.collection('agent_audit_heads').deleteMany({});
  };
  const wallet = () => db.collection('wallets').findOne({ organizationId: orgA }) as Promise<any>;
  const counters = () => db.collection('governance_budget_counters').find({}).sort({ _id: 1 }).toArray() as Promise<any[]>;
  const addBudget = async (body: object) => {
    const result = await call(owner, 'POST', '/agent-governance/budgets', { period: 'daily', ...body });
    expect([result.status, result.body]).toEqual([201, expect.anything()]);
    return result.body;
  };
  const usage = (requestId: string, tokens = 100_000) =>
    db.collection('agent_executions').insertOne({
      requestId, organizationId: orgA, userId: member.id, kind: 'llm', provider: 'anthropic', model: 'claude-sonnet-4-6',
      inputTokens: tokens, outputTokens: 1000, costUsd: 0.02, occurredAt: new Date(),
    });
  const tryReserve = async (requestId: string, userId = member.id, extra: object = {}) => {
    try {
      await reservations.reserve(orgA, userId, requestId, 'conv', extra);
      return 200;
    } catch (err: any) {
      return err.getStatus?.() ?? Promise.reject(err);
    }
  };

  it_('concurrent requests can’t take the same room in a budget twice', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitCredits: 60 });
    const results = await Promise.all(Array.from({ length: 10 }, (_, n) => tryReserve(`r${n}`)));
    const ceiling = (await db.collection('creditreservations').findOne({ status: 'pending' }))?.estimatedCredits
      ?? (await db.collection('credit_reservations').findOne({ status: 'pending' }))!.estimatedCredits;
    const admitted = Math.floor(60 / ceiling);
    expect(results.filter((s) => s === 200)).toHaveLength(admitted);
    expect(results.filter((s) => s === 402)).toHaveLength(10 - admitted);
    const [counter] = await counters();
    expect(counter.reservedCredits).toBeCloseTo(admitted * ceiling);
    expect(counter.reservedCredits).toBeLessThanOrEqual(60);
    expect(counter.holds).toHaveLength(admitted);
    // A refused request leaves nothing held on the wallet either.
    expect((await wallet()).reservedCredits).toBeCloseTo(admitted * ceiling);
  });

  it_('settlement records exactly what the billing engine charged, once', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitCredits: 1000 });
    expect(await tryReserve('r1')).toBe(200);
    expect(await tryReserve('r1')).toBe(200); // a repeat holds nothing more
    expect((await counters())[0].holds).toHaveLength(1);
    await usage('r1');
    const first = await reservations.settle('r1');
    await reservations.settle('r1');
    await reservations.release('r1');
    const [counter] = await counters();
    expect(counter).toMatchObject({ spentCredits: first.creditsCharged, reservedCredits: 0, spentTokens: 101_000, holds: [] });
    expect((await wallet()).balanceCredits).toBeCloseTo(10_000 - first.creditsCharged);
  });

  it_('a budget never changes what is charged', async () => {
    await fund();
    await tryReserve('plain');
    await usage('plain');
    const without = await reservations.settle('plain');
    await enable();
    await addBudget({ scope: 'organization', limitCredits: 1000 });
    await tryReserve('governed');
    await usage('governed');
    expect((await reservations.settle('governed')).creditsCharged).toBe(without.creditsCharged);
  });

  it_('release frees the room; user, agent and workflow budgets apply only to their own', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'user', scopeId: member.id, limitCredits: 26 });
    expect(await tryReserve('m1')).toBe(200);
    expect(await tryReserve('m2')).toBe(402);
    expect(await tryReserve('other', manager.id)).toBe(200);
    await reservations.release('m1');
    expect(await tryReserve('m3')).toBe(200);
    await reservations.release('m3');

    await addBudget({ scope: 'agent', scopeId: 'sales_consultant', limitCredits: 1 });
    expect(await tryReserve('a1', manager.id, { agentId: 'sales_consultant' })).toBe(402);
    expect(await tryReserve('a2', manager.id, { agentId: 'default' })).toBe(200);

    await addBudget({ scope: 'workflow', period: 'total', limitCredits: 30 });
    const workflow = `wf-${'1'.repeat(32)}`;
    expect(await tryReserve('w1', manager.id, { workflowId: workflow })).toBe(200);
    expect(await tryReserve('w2', manager.id, { workflowId: workflow })).toBe(402);
    expect(await tryReserve('w3', manager.id, { workflowId: `wf-${'2'.repeat(32)}` })).toBe(200);
  });

  it_('a delegated run’s hold is capped inside the budget', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitCredits: 40 });
    await tryReserve('d1');
    const rates = [{ provider: 'anthropic', model: 'claude-sonnet-4-6', inputCostPerMTokUsd: 3, outputCostPerMTokUsd: 15 }];
    const result = await reservations.authorizeExecutionBudget(
      { tenantKey: orgA, organizationId: orgA, userId: member.id }, 'd1', 2, rates as any,
    );
    expect(result.heldCredits).toBeLessThanOrEqual(40);
    expect((await counters())[0].reservedCredits).toBeCloseTo(result.heldCredits);
    expect((await wallet()).reservedCredits).toBeCloseTo(result.heldCredits);
    await reservations.release('d1');
    expect((await counters())[0].reservedCredits).toBeCloseTo(0);
  });

  it_('a token limit and a provider budget refuse once they are used up', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitTokens: 50_000 });
    await tryReserve('t1');
    await usage('t1', 60_000);
    await reservations.settle('t1');
    expect(await tryReserve('t2')).toBe(402);

    await db.collection('governance_budgets').deleteMany({});
    await db.collection('governance_budgets').insertOne({
      organizationId: orgA, scope: 'provider', scopeId: 'anthropic', period: 'monthly', limitCredits: 1, limitTokens: null,
      alertThresholdPct: 80, hardLimit: true, enabled: true, managedBy: 'platform',
    });
    expect(await tryReserve('p1')).toBe(402);
    // Its name stays with the platform's admins.
    expect((await call(owner, 'GET', '/agent-governance/budgets')).body).toEqual([]);
    expect((await call(owner, 'POST', '/agent-governance/budgets', { scope: 'provider', scopeId: 'anthropic', period: 'daily', limitCredits: 5 })).status).toBe(400);
    expect((await call(owner, 'GET', `/agent-governance-admin/organizations/${orgA}/provider-budgets`)).status).toBe(401);
  });

  it_('a soft limit never refuses, and each alert is raised once', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitCredits: 1, hardLimit: false, alertThresholdPct: 50 });
    for (const id of ['s1', 's2']) {
      expect(await tryReserve(id)).toBe(200);
      await usage(id, 2_000_000);
      await reservations.settle(id);
    }
    expect(await db.collection('agent_audit_events').countDocuments({ eventType: 'budget_alert' })).toBe(2);
    const report = (await call(owner, 'GET', '/agent-governance/budgets/usage')).body;
    expect(report[0].periods[0].alerts.sort()).toEqual([100, 50].sort());
    expect(JSON.stringify(report)).not.toMatch(/costUsd|anthropic/i);
  });

  it_('the workflow limit in the policy applies without a budget', async () => {
    await enable(owner, { maxWorkflowCredits: 10 });
    await fund();
    expect(await tryReserve('w1', member.id, { workflowId: `wf-${'3'.repeat(32)}` })).toBe(402);
    expect(await tryReserve('chat')).toBe(200);
  });

  it_('budgets apply only to an organization that turned governance on', async () => {
    await fund();
    await db.collection('governance_budgets').insertOne({
      organizationId: orgA, scope: 'organization', scopeId: '', period: 'daily', limitCredits: 1, hardLimit: true, enabled: true,
    });
    expect(await tryReserve('off')).toBe(200);
    expect(await counters()).toEqual([]);
    process.env.AGENT_GOVERNANCE_ENABLED = '';
    await db.collection('agent_governance_policies').insertOne({ _id: orgA as any, enabled: true });
    expect(await tryReserve('platform-off')).toBe(200);
    expect(await counters()).toEqual([]);
  });

  it_('a hold with no reservation behind it is reconciled', async () => {
    await enable();
    await fund();
    await addBudget({ scope: 'organization', limitCredits: 100 });
    await budgets.admit('crashed', { organizationId: orgA, userId: member.id }, 25, new Date(Date.now() - 3600_000));
    await reservations.sweepExpiredReservations();
    expect((await counters())[0]).toMatchObject({ reservedCredits: 0, holds: [] });
  });

  it_('budget input is validated and every change is recorded', async () => {
    await enable();
    for (const body of [
      { scope: 'organization', period: 'daily' }, { scope: 'workflow', period: 'daily', limitCredits: 5 },
      { scope: 'organization', period: 'total', limitCredits: 5 }, { scope: 'organization', period: 'daily', limitCredits: -5 },
    ]) {
      expect((await call(owner, 'POST', '/agent-governance/budgets', body)).status).toBe(400);
    }
    const budget = await addBudget({ scope: 'organization', limitCredits: 5 });
    expect((await call(owner, 'POST', '/agent-governance/budgets', { scope: 'organization', period: 'daily', limitCredits: 9 })).status).toBe(409);
    await call(owner, 'DELETE', `/agent-governance/budgets/${budget.id}`);
    const log = (await call(owner, 'GET', '/agent-governance/audit?eventType=budget_changed')).body;
    expect(log.items.map((e: any) => e.outcome)).toEqual(['removed', 'created']);
  });

  // --- Phase 6.1: notifications ---

  const notices = async (userId?: string) =>
    (await db.collection('notifications').find({ source: 'agent-governance', ...(userId ? { userId } : {}) }).toArray()) as any[];
  const announcer = () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { GovernanceNotificationsService } = require('./governance-notifications.service') as typeof import('./governance-notifications.service');
    return app!.get(GovernanceNotificationsService, { strict: false });
  };

  it_('approvers are told once, only in that organization, never the input', async () => {
    await enable();
    await db.collection('notifications').deleteMany({});
    await approval({ payload: { to: 'secret-recipient@example.test' } });
    const service = announcer();
    await Promise.all([service.tick(), service.tick()]);
    await service.tick();
    const sent = await notices();
    // Manager level: the owner, the admin and the manager. Not the requester.
    expect(sent.map((n) => n.userId).sort()).toEqual([owner.id, admin.id, manager.id].sort());
    expect(sent.every((n) => n.organizationId === orgA && n.title === 'Approval needed')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('secret-recipient');
    const shown = (await call(owner, 'GET', '/agent-governance/approvals?view=all')).body;
    expect(shown[0].notified).toBeUndefined();
  });

  it_('the requester is told of the decision, and of an expiry, once each', async () => {
    await enable();
    await db.collection('notifications').deleteMany({});
    const decided = await approval({ approverLevel: 'admin' });
    await call(admin, 'POST', `/agent-governance/approvals/${decided._id}/decision`, { decision: 'reject' });
    await approval({ requestedBy: manager.id, approverLevel: 'admin', expiresAt: new Date(Date.now() - 1000) });
    // Too old to be news.
    await approval({ expiresAt: new Date(Date.now() - 3 * 86_400_000) });
    await announcer().tick();
    await announcer().tick();
    expect((await notices(member.id)).map((n) => n.title)).toEqual(['Approval refused']);
    expect((await notices(manager.id)).map((n) => n.title)).toEqual(['Approval expired']);
  });

  it_('budget warnings reach owners and admins once; provider budgets are never named', async () => {
    await enable();
    await fund();
    await db.collection('notifications').deleteMany({});
    await addBudget({ scope: 'organization', limitCredits: 1, hardLimit: false, alertThresholdPct: 50 });
    await db.collection('governance_budgets').insertOne({
      organizationId: orgA, scope: 'provider', scopeId: 'anthropic', period: 'daily', limitCredits: 1, limitTokens: null,
      alertThresholdPct: 50, hardLimit: false, enabled: true, managedBy: 'platform',
    });
    await tryReserve('n1');
    await usage('n1', 2_000_000);
    await reservations.settle('n1');
    await announcer().tick();
    await announcer().tick();
    const sent = await notices();
    expect(sent.map((n) => n.userId).sort()).toEqual([owner.id, admin.id].sort());
    expect(sent[0].title).toBe('AI budget limit reached');
    expect(JSON.stringify(sent)).not.toMatch(/anthropic|provider/i);
  });

  it_('nothing is announced with governance off', async () => {
    await enable();
    await db.collection('notifications').deleteMany({});
    await approval();
    process.env.AGENT_GOVERNANCE_ENABLED = '';
    await announcer().tick();
    expect(await notices()).toEqual([]);
  });

  // --- Phase 6.1: budgets with per-user wallets ---

  it_('organization limits hold when each user has their own wallet', async () => {
    await enable();
    await addBudget({ scope: 'organization', limitCredits: 1 });
    // With BILLING_ORG_SCOPED_WALLETS=false the wallet key is the user's id.
    await db.collection('governance_budgets').updateMany({}, { $set: { enabled: false } });
    await reservations.reserve(member.id, member.id, 'seed', 'c').catch(() => undefined);
    await reservations.release('seed').catch(() => undefined);
    await db.collection('wallets').updateOne({ organizationId: member.id }, { $set: { balanceCredits: 500, reservedCredits: 0 } });
    await db.collection('governance_budgets').updateMany({}, { $set: { enabled: true } });
    await expect(reservations.reserve(member.id, member.id, 'own-wallet', 'c')).rejects.toMatchObject({
      response: { code: 'BUDGET_LIMIT' },
    });
    expect(((await db.collection('wallets').findOne({ organizationId: member.id })) as any).reservedCredits).toBe(0);
  });

  // --- Phase 6.1: provider budgets, platform side ---

  it_('provider budgets say whether they are enforced, what remains, and need a real organization', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { BudgetsAdminService } = require('./budgets-admin.service') as typeof import('./budgets-admin.service');
    const admins = app!.get(BudgetsAdminService, { strict: false });
    await enable();
    await fund();
    const body = { scope: 'provider' as const, period: 'daily' as const, limitCredits: 100 };
    await expect(
      admins.create(String(new Types.ObjectId()), 'platform:a', { ...body, scopeId: 'anthropic' }, true),
    ).rejects.toMatchObject({ status: 404 });
    await admins.create(orgA, 'platform:a', { ...body, scopeId: 'anthropic' }, true);
    await admins.create(orgA, 'platform:a', { ...body, scopeId: 'sarvam' }, true);
    await tryReserve('pr1');
    const rows = await admins.usage(orgA, true);
    const named = (id: string) => rows.find((r) => r.scopeId === id) as any;
    expect(named('anthropic').enforcedAtStart).toBe(true);
    expect(named('anthropic').periods[0].remainingCredits).toBeCloseTo(100 - named('anthropic').periods[0].reservedCredits);
    expect(named('sarvam')).toMatchObject({ enforcedAtStart: false, periods: [] });
    expect(await admins.usage(orgB, true)).toEqual([]);
    expect(await admins.platformStatus(orgA)).toEqual({ policyEnabled: true });
    expect(await admins.platformStatus(orgB)).toEqual({ policyEnabled: false });
    for (const suffix of ['', '/status']) {
      expect((await call(owner, 'GET', `/agent-governance-admin/organizations/${orgA}/provider-budgets${suffix}`)).status).toBe(401);
    }
  });

  // --- Phase 6.1: audit integrity ---

  it_('a replaced audit key still verifies, but only before the newer one', async () => {
    const before = process.env.AUDIT_HMAC_SECRET;
    try {
      const [first, second] = ['first-audit-secret-0123456789abcdef', 'second-audit-secret-0123456789abcdef'];
      process.env.AUDIT_HMAC_SECRET = first;
      await audit.append(orgA, 'policy_changed', { outcome: 'one' });
      process.env.AUDIT_HMAC_SECRET = second;
      const unlisted = await audit.verify(orgA);
      expect(unlisted.ok).toBe(false);
      expect(unlisted.problems[0]).toContain('AUDIT_HMAC_SECRET');
      expect(JSON.stringify(unlisted)).not.toContain(second);
      process.env.AUDIT_HMAC_SECRET_PREVIOUS = first;
      await audit.append(orgA, 'policy_changed', { outcome: 'two' });
      expect(await audit.verify(orgA)).toMatchObject({ ok: true, checked: 2 });
      // Someone holding only the replaced key can't add records after newer ones.
      process.env.AUDIT_HMAC_SECRET = first;
      process.env.AUDIT_HMAC_SECRET_PREVIOUS = '';
      await audit.append(orgA, 'policy_changed', { outcome: 'forged' });
      process.env.AUDIT_HMAC_SECRET = second;
      process.env.AUDIT_HMAC_SECRET_PREVIOUS = first;
      expect((await audit.verify(orgA)).problems.join(' ')).toContain('replaced key');
    } finally {
      process.env.AUDIT_HMAC_SECRET_PREVIOUS = '';
      if (before === undefined) delete process.env.AUDIT_HMAC_SECRET;
      else process.env.AUDIT_HMAC_SECRET = before;
    }
  });

  it_('retention keeps a stretch that no longer verifies', async () => {
    for (let n = 0; n < 3; n += 1) await audit.append(orgA, 'policy_changed', { outcome: `n${n}` });
    await db.collection('agent_audit_events').updateOne({ _id: `${orgA}:2` as any }, { $set: { outcome: 'edited' } });
    const later = new Date(Date.now() + 200 * 86_400_000);
    expect(await audit.purge(orgA, 90, later)).toBe(0);
    expect(await db.collection('agent_audit_events').countDocuments({ organizationId: orgA })).toBe(3);
    expect(await db.collection('agent_audit_checkpoints').countDocuments()).toBe(0);
  });
});
