// The Phase 7 monitoring API over real HTTP: the whole application, the real
// admin and customer guards and validation, and a REAL MongoDB (a throwaway
// database, dropped afterwards). Only the rate limiter's counter is replaced.
//
// Skipped automatically when no local MongoDB answers.

import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';

const TEST_DB = `haive_monitoring_it_${process.pid}`;
const baseUri = (process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');

// With no server the tests show as SKIPPED, never as passed.
const suite = mongoReachable(baseUri) ? describe : describe.skip;

/* eslint-disable @typescript-eslint/no-explicit-any */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

suite('agent monitoring (integration, real MongoDB)', () => {
  let app: INestApplication | undefined;
  let db: Connection;
  let base = '';
  let adminToken = '';
  let disabledAdminToken = '';
  let ownerToken = '';
  const previousEnv = { ...process.env };
  const orgA = String(new Types.ObjectId());
  const orgB = String(new Types.ObjectId());
  const userA = String(new Types.ObjectId());
  const userB = String(new Types.ObjectId());
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * MINUTE);

  const get = async (path: string, token: string | null = adminToken) => {
    const response = await fetch(`${base}/agent-monitoring/admin${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  };

  const run = (executionId: string, extra: Record<string, unknown> = {}) => ({
    organizationId: orgA,
    executionId,
    userId: userA,
    executionType: 'chat',
    parentExecutionId: null,
    workflowId: null,
    agentId: 'default',
    status: 'completed',
    startedAt: at(60),
    endedAt: at(59),
    lastEventAt: at(59),
    createdAt: at(60),
    durationMs: 1000,
    retryCount: 0,
    replanCount: 0,
    delegationDepth: 0,
    approvalWaitMs: 0,
    providers: ['anthropic'],
    specialists: [],
    agents: {},
    activity: [],
    verification: null,
    feedback: null,
    ...extra,
  });

  const llm = (requestId: string | null, extra: Record<string, unknown> = {}) => ({
    kind: 'llm',
    organizationId: orgA,
    userId: userA,
    requestId,
    name: 'chat',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadInputTokens: 10,
    cacheCreationInputTokens: 5,
    costUsd: 0.01,
    success: true,
    latencyMs: 100,
    occurredAt: at(60),
    ...extra,
  });

  const reservation = (requestId: string, status: string, extra: Record<string, unknown> = {}) => ({
    _id: Types.ObjectId.createFromTime(Math.floor((now - HOUR) / 1000)).toString().slice(0, 8) + randomUUID().replace(/-/g, '').slice(0, 16),
    organizationId: orgA,
    userId: userA,
    walletId: 'w1',
    requestId,
    conversationId: 'c',
    estimatedCredits: 20,
    status,
    createdAt: at(60),
    expiresAt: at(-60),
    ...extra,
  });

  async function insertReservations(rows: Record<string, any>[]) {
    await db.collection('credit_reservations').insertMany(rows.map((r) => ({ ...r, _id: new Types.ObjectId(r._id) })));
  }

  const ledger = (requestId: string, credits: number, tokens: [number, number], extra: Record<string, unknown> = {}) => ({
    organizationId: orgA,
    walletId: 'w1',
    type: 'AI_USAGE',
    amountCredits: -credits,
    balanceAfterCredits: 100,
    reservationId: requestId,
    metadata: { requestId, executionCount: 1, totalInputTokens: tokens[0], totalOutputTokens: tokens[1] },
    createdBy: userA,
    createdAt: at(58),
    ...extra,
  });

  beforeAll(async () => {
    const uri = `${baseUri}/${TEST_DB}`;
    Object.assign(process.env, {
      MONGO_URI: uri, MONGODB_URI: uri, SMTP_HOST: '', SMTP_USER: '', SMTP_PASSWORD: '', AGENT_MONITORING_ENABLED: '1',
    });
    process.env.JWT_SECRET ??= 'monitoring-test-secret-0123456789abcdef';
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const { ThrottlerStorage } = require('@nestjs/throttler') as typeof import('@nestjs/throttler');
    const { getConnectionToken } = require('@nestjs/mongoose') as typeof import('@nestjs/mongoose');
    const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({ increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(getConnectionToken());

    const sign = (payload: object) => jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '1h' });
    const admin = new Types.ObjectId();
    const disabled = new Types.ObjectId();
    await db.collection('platform_admins').insertMany([
      { _id: admin, email: 'admin@example.test', name: 'Admin', passwordHash: 'x', active: true },
      { _id: disabled, email: 'gone@example.test', name: 'Gone', passwordHash: 'x', active: false },
    ]);
    adminToken = sign({ sub: String(admin), email: 'admin@example.test', isAdminAccount: true });
    disabledAdminToken = sign({ sub: String(disabled), email: 'gone@example.test', isAdminAccount: true });

    await db.collection('organizations').insertMany([
      { _id: new Types.ObjectId(orgA), name: 'Acme', slug: 'acme', status: 'active' },
      { _id: new Types.ObjectId(orgB), name: 'Bravo', slug: 'bravo', status: 'active' },
    ]);
    const jti = randomUUID();
    await db.collection('users').insertOne({
      _id: new Types.ObjectId(userA), organizationId: orgA, email: 'owner@example.test', name: 'Owner A', passwordHash: 'x',
      roles: ['owner', 'admin', 'platform_admin'], active: true, aiAccessEnabled: true,
      sessions: [{ jti, device: 'test', createdAt: new Date(), lastSeenAt: new Date() }],
    });
    ownerToken = sign({ sub: userA, email: 'owner@example.test', roles: ['owner', 'admin', 'platform_admin'], organizationId: orgA, jti });

    await db.collection('agent_monitor_runs').insertMany([
      run('req-ok', {
        durationMs: 100, langfuseTraceId: 'a'.repeat(32), langfuseTraceUrl: 'https://lf.example/trace/a',
      }),
      run('req-ok-2', { durationMs: 300, retryCount: 2, replanCount: 1 }),
      run('req-failed', { status: 'failed', durationMs: 200, agentId: 'sales_consultant', langfuseTraceId: 'b'.repeat(32), langfuseTraceUrl: 'javascript:alert(1)' }),
      run('req-cancelled', { status: 'cancelled', durationMs: 400 }),
      run('req-delegated', {
        executionType: 'delegated_chat', status: 'partially_completed', durationMs: 1000, delegationDepth: 2,
        specialists: ['crm_analyst'],
        verification: { performed: true, objectiveMet: false, completed: 1, partial: 0, failed: 1, neverRun: 1 },
        agents: {
          'dyn-a': { agentId: 'dyn-a', name: 'Analyst', parentId: null, specialist: 'crm_analyst', status: 'completed', attempt: 1, startedAt: at(60), endedAt: at(59) },
          'dyn-b': { agentId: 'dyn-b', name: 'Helper', parentId: 'dyn-a', specialist: '', status: 'failed', attempt: 0 },
        },
        budget: { unit: 'providerCostUsd', limit: 2, consumed: 0.5, remaining: 1.5 },
      }),
      run('wf-1', { executionType: 'workflow', workflowId: 'wf-1', feedback: { accepted: true }, approvalWaitMs: 5000 }),
      run('seg-1', { executionType: 'workflow_run', parentExecutionId: 'wf-1', workflowId: 'wf-1' }),
      run('req-stale', { status: 'running', endedAt: null, durationMs: null, lastEventAt: at(40) }),
      run('req-live', { status: 'running', endedAt: null, durationMs: null, startedAt: at(1), createdAt: at(1), lastEventAt: at(0) }),
      run('req-waiting', { executionType: 'workflow', status: 'waiting_for_approval', endedAt: null, durationMs: null, lastEventAt: at(600), createdAt: at(600), startedAt: at(600) }),
      run('req-other', { organizationId: orgB, userId: userB }),
    ]);

    await db.collection('agent_executions').insertMany([
      llm('req-ok'),
      llm('req-delegated', { agentInstanceId: 'dyn-a', parentAgentId: 'dyn-root', delegationDepth: 1, costUsd: 0.2 }),
      llm('req-delegated', { costUsd: 0.05 }),
      llm('seg-1', { costUsd: 0.4, provider: 'groq', model: 'llama' }),
      llm('req-failed', { success: false, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: null }),
      llm(null, { costUsd: 0.007 }),
      llm('req-nobill', { costUsd: 0.003, langfuseTraceId: 'c'.repeat(32) }),
      llm('req-late', { inputTokens: 500, outputTokens: 50 }),
      llm('req-other', { organizationId: orgB, userId: userB, costUsd: 9 }),
      // Another organization's row carrying one of A's request ids.
      llm('req-ok', { organizationId: orgB, userId: userB, costUsd: 100 }),
      { kind: 'tool', organizationId: orgA, name: 'crm_deal', success: true, blocked: false, latencyMs: 10, occurredAt: at(60) },
      { kind: 'tool', organizationId: orgA, name: 'crm_deal', success: false, blocked: false, latencyMs: 30, occurredAt: at(60) },
      { kind: 'tool', organizationId: orgA, name: 'crm_deal', success: false, blocked: true, latencyMs: 1, occurredAt: at(60) },
    ]);

    await insertReservations([
      reservation('req-ok', 'settled', { settledCredits: 4 }),
      reservation('req-delegated', 'settled', { settledCredits: 7 }),
      reservation('req-failed', 'released'),
      reservation('seg-1', 'settled', { settledCredits: 3 }),
      reservation('req-late', 'settled', { settledCredits: 2 }),
      reservation('req-stuck', 'pending', { expiresAt: at(30) }),
      reservation('req-orphan-ledger', 'settled', { settledCredits: 5 }),
    ]);
    await db.collection('wallet_transactions').insertMany([
      ledger('req-ok', 4, [1000, 100]),
      ledger('req-delegated', 9, [2000, 200]), // disagrees with the 7 settled
      // seg-1 has none
      ledger('req-late', 2, [100, 10]), // billed before its last call
      ledger('req-orphan-ledger', 5, [1, 1]), // no usage rows
    ]);

    await db.collection('agent_workflows').insertOne({
      _id: 'wf-1' as any, organizationId: orgA, userId: userA, goal: 'SECRET GOAL', status: 'completed',
      segments: [{ requestId: 'seg-1' }], createdAt: (now - HOUR) / 1000, updatedAt: (now - HOUR) / 1000,
    });
    await db.collection('delegated_executions').insertOne({
      requestId: 'req-delegated', organizationId: orgA, userId: userA, completedAt: at(59),
      calls: [
        { retries: 2, unconfirmedAttempts: 1, costUsd: 0.2, unconfirmedCostUsd: 0.1 },
        { retries: 0, unconfirmedAttempts: 0, costUsd: 0.05 },
      ],
    });
    await db.collection('agent_approvals').insertMany([
      { _id: 'apr-1' as any, organizationId: orgA, correlationId: 'req-delegated', tool: 'send_email', category: 'communication', status: 'approved', createdAt: at(60), decidedAt: at(58), payload: { body: 'SECRET PAYLOAD' } },
      { _id: 'apr-2' as any, organizationId: orgB, correlationId: 'req-delegated', tool: 'crm_note', status: 'pending', createdAt: at(60), decidedAt: null },
    ]);

    const failure = (n: number, extra: Record<string, unknown> = {}) => ({
      _id: `err-${String(n).padStart(32, '0')}` as any, errorId: `err-${String(n).padStart(32, '0')}`,
      organizationId: orgA, executionId: 'req-failed', agentId: 'sales_consultant', category: 'rate_limit', errorCode: 'rate_limit',
      provider: 'anthropic', model: 'm', tool: '', message: 'slow down', occurrences: 1, recoveryStatus: 'unresolved',
      taskCompleted: false, createdAt: at(60), lastSeenAt: at(60), eventIds: ['e'], ...extra,
    });
    await db.collection('agent_monitor_failures').insertMany([
      failure(1, { occurrences: 4 }),
      failure(2, { executionId: 'req-ok', recoveryStatus: 'recovered', taskCompleted: true, category: 'tool', errorCode: 'tool_failed', provider: '', tool: 'crm_deal' }),
      failure(3, { executionId: 'req-live', recoveryStatus: 'pending', taskCompleted: null }),
      failure(4, { organizationId: orgB, executionId: 'req-other' }),
    ]);

    await db.collection('provider_accounts').insertMany([
      { provider: 'anthropic', lastProviderReportedCostThisMonth: 12.5, lastUsageCostSyncAt: new Date() },
      { provider: 'groq', lastProviderReportedCostThisMonth: 99, lastUsageCostSyncAt: new Date(Date.UTC(2020, 0, 1)) },
    ]);
  }, 180_000);

  afterAll(async () => {
    if (db) await db.dropDatabase();
    await app?.close();
    process.env = previousEnv;
  });

  const day = () => `from=${new Date(now - 24 * HOUR).toISOString()}&to=${new Date(now + MINUTE).toISOString()}`;

  const ROUTES = [
    '/executions', '/executions/overview', '/executions/req-ok', '/performance', '/costs', '/costs/reconciliation',
    '/failures', '/failures/summary', `/failures/err-${'0'.repeat(31)}1`, '/observability', '/observability/traces',
  ];

  describe('access', () => {
    it('is closed to everyone but an active platform admin, whatever roles a customer account holds', async () => {
      for (const path of [...ROUTES, '/status']) {
        expect([path, (await get(path, null)).status]).toEqual([path, 401]);
        expect([path, (await get(path, ownerToken)).status]).toEqual([path, 401]);
        expect([path, (await get(path, disabledAdminToken)).status]).toEqual([path, 401]);
      }
    });

    it('answers every route for an admin', async () => {
      for (const path of ROUTES) {
        const response = await get(path);
        expect([path, response.status]).toEqual([path, 200]);
      }
    });

    it('is not there with the feature off, while the status route says so', async () => {
      process.env.AGENT_MONITORING_ENABLED = '';
      try {
        for (const path of ROUTES) expect([path, (await get(path)).status]).toEqual([path, 404]);
        expect((await get('/status')).body).toEqual({ enabled: false });
        expect((await get('/executions', null)).status).toBe(401);
      } finally {
        process.env.AGENT_MONITORING_ENABLED = '1';
      }
    });

    it('refuses anything it does not expect', async () => {
      for (const query of [
        '/executions?organizationId[$ne]=x', '/executions?organizationId=abc', '/executions?status=everything',
        '/executions?pageSize=101', '/executions?page=0', '/executions?page=1001', '/executions?surprise=1',
        '/executions?search=(a%2B)%2B$', '/executions?agentId[$gt]=', '/costs?from=yesterday',
        '/costs?from=2020-01-01&to=2020-12-31', '/costs?from=2026-01-02&to=2026-01-01', '/failures?category=made_up',
        '/executions/has%20space', '/failures/not-an-id',
      ]) {
        expect([query, (await get(query)).status]).toEqual([query, 400]);
      }
    });

    it('writes nothing to execution, billing, approval or monitoring records', async () => {
      const names = ['agent_executions', 'credit_reservations', 'wallet_transactions', 'wallets', 'agent_monitor_runs', 'agent_monitor_failures', 'agent_approvals', 'agent_workflows', 'delegated_executions', 'provider_accounts'];
      const dump = async () =>
        JSON.stringify(await Promise.all(names.map((n) => db.collection(n).find({}, { sort: { _id: 1 } }).toArray())));
      const before = await dump();
      for (const path of ROUTES) await get(path);
      expect(await dump()).toBe(before);
    });
  });

  describe('7.1 execution monitoring', () => {
    it('lists, filters and pages, scoped to an organization', async () => {
      const all = (await get(`/executions?${day()}&pageSize=100`)).body;
      expect(all.total).toBe(11);
      const scoped = (await get(`/executions?${day()}&organizationId=${orgB}`)).body;
      expect(scoped.items.map((i: any) => i.executionId)).toEqual(['req-other']);
      expect(scoped.items[0].organizationName).toBe('Bravo');
      expect((await get(`/executions?${day()}&specialist=crm_analyst`)).body.total).toBe(1);
      expect((await get(`/executions?${day()}&agentId=sales_consultant`)).body.items[0].agentName).toBe('Sales Consultant');
      expect((await get(`/executions?${day()}&search=req-ok`)).body.total).toBe(2);
      expect((await get(`/executions?${day()}&executionType=workflow`)).body.total).toBe(2);
      const page = (await get(`/executions?${day()}&pageSize=3&page=4`)).body;
      expect([page.items.length, page.total]).toEqual([2, 11]);
      expect(page.items[0].agents).toBeUndefined();
    });

    it('shows a silent working execution as interrupted without changing it', async () => {
      const interrupted = (await get(`/executions?${day()}&status=interrupted`)).body;
      expect(interrupted.items.map((i: any) => [i.executionId, i.status, i.stale])).toEqual([['req-stale', 'interrupted', true]]);
      expect((await get(`/executions?${day()}&status=running`)).body.items.map((i: any) => i.executionId)).toEqual(['req-live']);
      expect((await db.collection('agent_monitor_runs').findOne({ executionId: 'req-stale' }))?.status).toBe('running');
      const overview = (await get(`/executions/overview?${day()}`)).body;
      expect(overview.byStatus).toMatchObject({ interrupted: 1, running: 1, waiting_for_approval: 1, failed: 1 });
      expect(overview.now).toEqual({ working: 1, waitingForApproval: 1 });
    });

    it('shows one execution with its tree, credits, usage and approvals, all from its own organization', async () => {
      const detail = (await get('/executions/req-delegated')).body;
      expect(detail.agentTree.map((n: any) => [n.agentId, n.children.map((c: any) => c.agentId)])).toEqual([['dyn-a', ['dyn-b']]]);
      expect(detail.credits).toEqual({ reservationStatus: 'settled', heldCredits: 20, chargedCredits: 7 });
      expect(detail.approvals.map((a: any) => a.tool)).toEqual(['send_email']);
      expect(JSON.stringify(detail)).not.toContain('SECRET PAYLOAD');
      const ok = (await get('/executions/req-ok')).body;
      // The other organization's row with the same request id isn't counted.
      expect(ok.usage).toEqual([expect.objectContaining({ calls: 1, providerCostUsd: 0.01 })]);
      expect(ok.failures.every((f: any) => f.organizationId === orgA && f.eventIds === undefined)).toBe(true);
      const workflow = (await get('/executions/wf-1')).body;
      expect(workflow.children.map((c: any) => c.executionId)).toEqual(['seg-1']);
      expect((await get('/executions/seg-1')).body.parent.executionId).toBe('wf-1');
    });

    it('does not reveal an execution under the wrong organization, or pick between two', async () => {
      expect((await get(`/executions/req-ok?organizationId=${orgB}`)).status).toBe(404);
      expect((await get('/executions/nothing-here')).status).toBe(404);
      await db.collection('agent_monitor_runs').insertOne(run('req-twin'));
      await db.collection('agent_monitor_runs').insertOne(run('req-twin', { organizationId: orgB }));
      expect((await get('/executions/req-twin')).status).toBe(404);
      expect((await get(`/executions/req-twin?organizationId=${orgB}`)).body.execution.organizationId).toBe(orgB);
      await db.collection('agent_monitor_runs').deleteMany({ executionId: 'req-twin' });
    });
  });

  describe('7.2 performance', () => {
    it('counts outcomes over finished executions and leaves workflow runs out', async () => {
      const body = (await get(`/performance?${day()}&organizationId=${orgA}`)).body;
      // 6 finished (ok, ok-2, failed, cancelled, delegated, wf-1), 3 not; seg-1 is part of wf-1.
      expect(body.totals).toMatchObject({ total: 9, finished: 6, completed: 3, failed: 1, cancelled: 1, partiallyCompleted: 1 });
      expect(body.totals.successRate).toBe(50);
      expect(body.totals.failureRate).toBe(16.7);
      // Durations 100, 300, 200, 400, 1000, 1000.
      expect(body.totals.averageDurationMs).toBe(500);
      expect(body.totals.medianDurationMs).toBe(350);
      const sales = body.agents.find((a: any) => a.agentId === 'sales_consultant');
      expect(sales).toMatchObject({ total: 1, failed: 1, medianDurationMs: 200, successRate: 0 });
      expect(body.agents.reduce((sum: number, a: any) => sum + a.utilizationShare, 0)).toBeCloseTo(100, 0);
      expect(body.specialists).toEqual([expect.objectContaining({ specialist: 'crm_analyst', tasks: 1, completed: 1, successRate: 100, retries: 1, averageDurationMs: 60000 })]);
      expect(body.delegation).toMatchObject({ finished: 1, completed: 0, successRate: 0 });
      expect(body.workflows).toMatchObject({ finished: 1, completed: 1, completionRate: 100 });
    });

    it('keeps completion, task results, automated review and feedback apart', async () => {
      const body = (await get(`/performance?${day()}&organizationId=${orgA}`)).body;
      expect(body.taskCompletion).toEqual({ completed: 1, partial: 0, failed: 2 });
      expect(body.automatedVerification).toEqual({ reviewed: 1, objectiveMet: 0, notReviewed: 8 });
      expect(body.userFeedback).toEqual({ accepted: 1, rejected: 0 });
      expect(body.approvals).toMatchObject({ decidedRequests: 1, averageDecisionMs: 2 * MINUTE, workflowsThatWaited: 1, averageExecutionWaitMs: 5000 });
      expect(JSON.stringify(body)).not.toMatch(/quality|score|accuracy/i);
    });

    it('rates tools without counting refused calls, and reports empty ranges as unknown rather than zero', async () => {
      const body = (await get(`/performance?${day()}&organizationId=${orgA}`)).body;
      expect(body.tools).toEqual([expect.objectContaining({ tool: 'crm_deal', calls: 3, blocked: 1, failed: 1, successRate: 50 })]);
      expect(body.providers.map((p: any) => p.provider).sort()).toEqual(['anthropic', 'groq']);
      const empty = (await get('/performance?from=2020-01-01&to=2020-01-05')).body;
      expect([empty.totals, empty.agents, empty.delegation.successRate]).toEqual([null, [], null]);
    });
  });

  describe('7.3 tokens and cost', () => {
    it('counts every call once and keeps parents and sub-agents apart', async () => {
      const body = (await get(`/costs?${day()}&organizationId=${orgA}`)).body;
      expect(body.totals).toMatchObject({ calls: 8, failedCalls: 1, unpricedCalls: 1, callsWithoutUsage: 1 });
      expect(body.totals.providerCostUsd).toBeCloseTo(0.01 + 0.2 + 0.05 + 0.4 + 0.007 + 0.003 + 0.01, 6);
      expect(body.totals.totalTokens).toBe(body.totals.inputTokens + body.totals.outputTokens);
      const levels = Object.fromEntries(body.byExecutionLevel.map((l: any) => [l.level, l.calls]));
      expect(levels).toEqual({ parent: 7, sub_agent: 1 });
      const sum = (rows: any[]) => rows.reduce((s, r) => s + r.providerCostUsd, 0);
      for (const key of ['byProvider', 'byModel', 'byUser', 'byOrganization', 'daily', 'monthly', 'byExecutionLevel', 'byAgent']) {
        expect([key, Math.round(sum(body[key]) * 1000)]).toEqual([key, Math.round(body.totals.providerCostUsd * 1000)]);
      }
      expect(body.bySpecialist).toEqual([expect.objectContaining({ specialist: 'crm_analyst', providerCostUsd: 0.2 })]);
      expect(body.byWorkflow).toEqual([expect.objectContaining({ workflowId: 'wf-1', providerCostUsd: 0.4 })]);
      expect(JSON.stringify(body)).not.toContain('SECRET GOAL');
      expect(body.retryUsage).toMatchObject({ retriedCalls: 1, retries: 2, unconfirmedUpperBoundUsd: 0.1 });
      expect(body.cachedOutputTokens).toBeNull();
    });

    it('separates what was charged, held, released and never metered', async () => {
      const body = (await get(`/costs?${day()}&organizationId=${orgA}`)).body;
      const coverage = Object.fromEntries(body.billingCoverage.map((b: any) => [b.bucket, b]));
      expect(coverage.settled.providerCostUsd).toBeCloseTo(0.01 + 0.25 + 0.4 + 0.01, 6);
      expect(coverage.released).toMatchObject({ billed: 'unbilled', requests: 1 });
      expect(coverage.no_reservation).toMatchObject({ billed: 'unmetered', requests: 1, providerCostUsd: 0.003 });
      expect(coverage.no_request_id).toMatchObject({ billed: 'unmetered', requests: null, providerCostUsd: 0.007 });
      // Charged is the ledger. Open holds and released holds are not part of it.
      expect(body.customerCredits.charged).toEqual({ credits: 20, transactions: 4 });
      expect(body.customerCredits.reserved).toEqual({ openHolds: 1, openHeldCredits: 20 });
      expect(body.customerCredits.settled).toEqual({ reservations: 5, settledCredits: 21 });
      expect(body.customerCredits.released).toEqual({ reservations: 1, releasedHeldCredits: 20 });
      expect((await get(`/costs?${day()}&organizationId=${orgB}`)).body.customerCredits.charged.credits).toBe(0);
    });

    it('shows a provider-reported figure only when it is from this month, and only platform-wide', async () => {
      const body = (await get(`/costs?${day()}`)).body;
      const of = (p: string) => body.providerCostComparison.providers.find((r: any) => r.provider === p);
      expect(of('anthropic').actualCostUsd).toBe(12.5);
      expect(of('groq')).toMatchObject({ actualCostUsd: null, differenceUsd: null });
      expect((await get(`/costs?${day()}&organizationId=${orgA}`)).body.providerCostComparison).toBeNull();
    });

    it('reconciles usage with billing records', async () => {
      const body = (await get(`/costs/reconciliation?${day()}&organizationId=${orgA}`)).body;
      const found = body.issues.map((i: any) => `${i.type}:${i.requestId}`).sort();
      expect(found).toEqual([
        'ledger_amount_mismatch:req-delegated',
        'ledger_without_usage:req-orphan-ledger',
        'settled_without_ledger:seg-1',
        'stuck_reservation:req-stuck',
        'usage_after_settlement:req-late',
        'usage_without_reservation:req-nobill',
        'released_with_usage:req-failed',
      ].sort());
      // req-delegated's two calls match its ledger's tokens, so it has no late usage.
      expect(body.truncated).toBe(false);
      expect(body.counts.ledger_amount_mismatch).toBe(1);
    });
  });

  describe('7.4 failures', () => {
    it('summarises and pages failures within an organization', async () => {
      const body = (await get(`/failures/summary?${day()}&organizationId=${orgA}`)).body;
      expect(body.totals).toMatchObject({ records: 3, occurrences: 6, recovered: 1, unresolved: 1, pending: 1, recoveryRate: 50 });
      expect(body.affectedExecutions).toBe(3);
      expect(body.byTool).toEqual([expect.objectContaining({ tool: 'crm_deal' })]);
      expect(body.repeated).toEqual([expect.objectContaining({ category: 'rate_limit', occurrences: 5, executions: 2 })]);
      const list = (await get(`/failures?${day()}&organizationId=${orgA}&pageSize=2&page=2`)).body;
      expect([list.total, list.items.length]).toEqual([3, 1]);
      expect(list.items[0].eventIds).toBeUndefined();
      expect((await get(`/failures?${day()}&organizationId=${orgB}`)).body.total).toBe(1);
      expect((await get(`/failures?${day()}&recoveryStatus=pending`)).body.total).toBe(1);
    });

    it('shows one failure with its execution and the others of that execution', async () => {
      const body = (await get(`/failures/err-${'0'.repeat(31)}4`)).body;
      expect([body.failure.organizationId, body.execution.executionId, body.related]).toEqual([orgB, 'req-other', []]);
      expect((await get(`/failures/err-${'f'.repeat(32)}`)).status).toBe(404);
    });
  });

  describe('7.5 Langfuse', () => {
    it('shows safe settings only, coverage, and trace links that are web links', async () => {
      await db.collection('langfuse_config').insertOne({
        organizationId: 'platform', enabled: true, publicKeyEncrypted: 'CIPHER-PUBLIC', secretKeyEncrypted: 'CIPHER-SECRET',
        baseUrl: 'https://lf.example', samplingRate: 50, captureInputOutput: false, connectionStatus: 'connected',
      });
      const response = await get(`/observability?${day()}&organizationId=${orgA}`);
      expect(response.body.configuration).toMatchObject({ enabled: true, configured: true, samplingRate: 50 });
      expect(response.text).not.toMatch(/CIPHER|••|publicKey|secretKey/i);
      expect(response.body.availability).toMatchObject({ modelCalls: 8, tracedCalls: 1 });
      const traces = (await get(`/observability/traces?${day()}`)).body;
      const urls = Object.fromEntries(traces.items.map((t: any) => [t.executionId, t.langfuseTraceUrl]));
      expect(urls).toEqual({ 'req-ok': 'https://lf.example/trace/a', 'req-failed': null });
    });

    it('works with Langfuse not configured at all', async () => {
      await db.collection('langfuse_config').deleteMany({});
      const body = (await get('/observability?from=2020-02-01&to=2020-02-05')).body;
      expect(body.configuration).toMatchObject({ enabled: false, configured: false });
      expect(body.availability).toMatchObject({ modelCalls: 0, tracedShare: null });
    });
  });

  // Last: it adds many rows.
  describe('large data', () => {
    it('pages through thousands of executions and stops counting at the cap', async () => {
      const many = Array.from({ length: 10_500 }, (_, i) =>
        run(`bulk-${String(i).padStart(5, '0')}`, { createdAt: new Date(now - 5 * HOUR - i), durationMs: i }),
      );
      await db.collection('agent_monitor_runs').insertMany(many);
      const first = (await get(`/executions?${day()}&search=bulk-&pageSize=100`)).body;
      expect([first.total, first.totalIsCapped, first.items.length]).toEqual([10_000, true, 100]);
      const second = (await get(`/executions?${day()}&search=bulk-&pageSize=100&page=2`)).body;
      expect(second.items[0].executionId).toBe('bulk-00100');
      const performance = (await get(`/performance?${day()}&organizationId=${orgA}&agentId=default&status=completed`)).body;
      expect(performance.totals.total).toBe(10_503);
      expect(performance.totals.medianDurationMs).toBeGreaterThan(5000);
    }, 60_000);
  });
});
