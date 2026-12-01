// Backend + python-agent + MongoDB + Redis together. This process serves the real
// application over HTTP; python-agent's real code
// (python-agent/tests/cross_service_governance.py) is run against it.
//
// Runs only when both are set:
//   GOVERNANCE_CROSS_MONGO_URI  a THROWAWAY MongoDB server, without a database name
//   GOVERNANCE_PYTHON           python-agent's interpreter
// python-agent always uses the database "agent", so this refuses to start if that
// database already holds users. It drops it afterwards.

import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { join } from 'path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';

/* eslint-disable @typescript-eslint/no-explicit-any */
const SERVER = process.env.GOVERNANCE_CROSS_MONGO_URI ?? '';
const PYTHON = process.env.GOVERNANCE_PYTHON ?? '';
const suite = SERVER && PYTHON ? describe : describe.skip;
const AGENT_DIR = join(__dirname, '../../../python-agent');

suite('agent governance across the backend and python-agent', () => {
  let app: INestApplication | undefined;
  let db: Connection;
  let base = '';
  let ready = false;
  const previousEnv = { ...process.env };
  const people: Record<string, { id: string; token: string }> = {};
  let org: string;

  beforeAll(async () => {
    const uri = `${SERVER.replace(/\/+$/, '')}/agent`;
    /* eslint-disable @typescript-eslint/no-require-imports */
    const mongoose = require('mongoose') as typeof import('mongoose');
    const probe = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 3000 }).asPromise();
    const existing = await probe.collection('users').countDocuments();
    if (existing) {
      await probe.close();
      throw new Error('The "agent" database on that server has users. Use a throwaway MongoDB.');
    }
    await probe.dropDatabase();
    await probe.close();

    Object.assign(process.env, {
      MONGO_URI: uri, MONGODB_URI: uri, SMTP_HOST: '', SMTP_USER: '', SMTP_PASSWORD: '', AGENT_GOVERNANCE_ENABLED: '1',
      DYNAMIC_AGENTS_MAX_COST_USD: '2',
    });
    process.env.JWT_SECRET ??= 'cross-service-test-secret-0123456789abcdef';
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

    const orgId = new Types.ObjectId();
    org = String(orgId);
    await db.collection('organizations').insertOne({
      _id: orgId, name: 'Cross', slug: 'cross', status: 'active', dynamicAgentsSettings: { enabled: true },
    });
    for (const [name, role] of [['owner', 'owner'], ['manager', 'manager'], ['member', 'consultant']]) {
      const _id = new Types.ObjectId();
      const jti = randomUUID();
      const email = `${name}@example.test`;
      await db.collection('users').insertOne({
        _id, organizationId: org, email, name, passwordHash: 'x', roles: [role], active: true, aiAccessEnabled: true,
        sessions: [{ jti, device: 'test', createdAt: new Date(), lastSeenAt: new Date() }],
      });
      people[name] = {
        id: String(_id),
        token: jwt.sign({ sub: String(_id), email, roles: [role], organizationId: org, jti }, process.env.JWT_SECRET!, { expiresIn: '1h' }),
      };
    }
    ready = true;
  }, 180_000);

  afterAll(async () => {
    if (ready) await db.dropDatabase();
    await app?.close();
    process.env = previousEnv;
  });

  async function http(who: string, method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${people[who].token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as any };
  }

  /** Runs one step of the Python half. Asynchronously: it calls back into this server. */
  function python(step: string, extra: Record<string, string> = {}): Promise<any> {
    const args = { organizationId: org, userId: people.member.id, requestId: randomUUID(), ...extra };
    const env = {
      ...process.env, BACKEND_URL: base, GROQ_API_KEY: '', SEARCH_API_KEY: '', LANGFUSE_PUBLIC_KEY: '',
      LANGFUSE_SECRET_KEY: '', QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: '', CRM_BASE_URL: '', CRM_API_KEY: '',
      PYTHONIOENCODING: 'utf-8',
    };
    return new Promise((resolve, reject) => {
      execFile(PYTHON, [join('tests', 'cross_service_governance.py'), step, JSON.stringify(args)], { cwd: AGENT_DIR, env, timeout: 120_000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${error.message}\n${stderr.slice(-4000)}`));
        resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop()!));
      });
    });
  }

  it('a chat write asked for in python is approved through the API and runs once', async () => {
    const policy = await http('owner', 'PUT', '/agent-governance/policy', {
      enabled: true,
      approvalRules: [{ id: 'email', category: 'communication', approverLevel: 'manager', expiresInHours: 2, allowSelfApproval: false }],
    });
    expect(policy.status).toBe(200);

    expect((await python('email')).reply).toContain('needs approval');
    const waiting = (await http('manager', 'GET', '/agent-governance/approvals?view=to_decide')).body;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ tool: 'send_email', requestedBy: people.member.id, status: 'pending' });
    expect((await http('member', 'POST', `/agent-governance/approvals/${waiting[0].id}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await http('manager', 'POST', `/agent-governance/approvals/${waiting[0].id}/decision`, { decision: 'approve' })).status).toBe(200);

    // The real email tool, with no mail server configured.
    expect((await python('email')).reply).toMatch(/^Stub:/);
    expect((await http('owner', 'GET', `/agent-governance/approvals/${waiting[0].id}`)).body.status).toBe('consumed');
    expect((await python('email')).reply).toContain('needs approval');
  }, 400_000);

  it('a permission revoked through the API stops the next python tool call', async () => {
    const path = `/agent-governance/permissions/user/${people.member.id}`;
    expect((await http('owner', 'PUT', path, { deny: { tools: ['crm_deal'] } })).status).toBe(200);
    expect((await python('read')).reply).toContain('is not permitted');
  }, 150_000);

  it('python’s billing calls are held to the budgets set through the API', async () => {
    for (const body of [
      { scope: 'organization', period: 'monthly', limitCredits: 500 },
      { scope: 'agent', scopeId: 'sales_consultant', period: 'daily', limitCredits: 1 },
    ]) {
      expect((await http('owner', 'POST', '/agent-governance/budgets', body)).status).toBe(201);
    }
    await db.collection('wallets').updateOne({ organizationId: org }, { $set: { balanceCredits: 5000 } }, { upsert: false });
    const result = await python('billing');

    expect(result.blocked.refused).toContain('spending limit');
    expect(result.allowed.held).toBeGreaterThan(0);
    expect(result.affordableUsd).toBeGreaterThan(0);
    expect(result.settled.creditsCharged).toBeGreaterThan(0);
    const usage = (await http('owner', 'GET', '/agent-governance/budgets/usage')).body;
    const organization = usage.find((b: any) => b.scope === 'organization').periods[0];
    expect(organization).toMatchObject({ spentCredits: result.settled.creditsCharged, reservedCredits: 0, spentTokens: 21_000 });
    const agent = usage.find((b: any) => b.scope === 'agent').periods[0];
    expect(agent).toMatchObject({ spentCredits: 0, reservedCredits: 0 });
  }, 150_000);

  it('records written by both services form one chain that verifies', async () => {
    const verified = (await http('owner', 'GET', '/agent-governance/audit/verify')).body;
    expect(verified).toMatchObject({ ok: true, problems: [] });
    const events = (await http('owner', 'GET', '/agent-governance/audit?limit=200')).body.items.map((e: any) => e.eventType);
    for (const fromPython of ['approval_requested', 'approval_consumed', 'external_write_started', 'external_write_finished', 'tool_blocked']) {
      expect(events).toContain(fromPython);
    }
    for (const fromBackend of ['policy_changed', 'approval_decided', 'permission_changed', 'budget_changed', 'budget_reserved', 'budget_settled', 'budget_refused']) {
      expect(events).toContain(fromBackend);
    }
    expect(JSON.stringify((await http('owner', 'GET', '/agent-governance/audit?limit=200')).body)).not.toContain('customer@example.test');
  });
});
