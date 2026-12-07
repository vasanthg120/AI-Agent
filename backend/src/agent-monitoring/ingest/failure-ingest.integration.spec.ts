// Phase 7.4 over the whole application and a REAL MongoDB (a throwaway
// database, dropped afterwards): backend failures, the chat relay against a fake
// python-agent that fails in real ways, and the browser's disconnect reports.
// No model is called. Only the rate limiter's counter is replaced.
//
// Skipped automatically when no local MongoDB answers.

import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../../test/mongo-reachable';
import { failureId, flushFailures, reportFailure, reportJobFailure, ReportsJobFailures, resetFailureReporter } from './failure-reporter';

const TEST_DB = `haive_failures_it_${process.pid}`;
const baseUri = (process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');
const suite = mongoReachable(baseUri) ? describe : describe.skip;

/* eslint-disable @typescript-eslint/no-explicit-any */

const contract: { stored: { input: string; secret: string }[] } = JSON.parse(
  readFileSync(join(__dirname, '../../common/security/redaction-cases.contract.json'), 'utf8'),
);

describe('failure record ids', () => {
  // Computed by python-agent's app.observability.monitoring.recorder.failure_id.
  it('are the ones python-agent derives', () => {
    expect(failureId('665f1c2e9b1d4a0012ab34cd', 'req-1', { category: 'streaming', errorCode: 'connection_lost', tool: 'crm_deal' })).toBe(
      'err-448e9df1bcb74849cf9e1638238030c7',
    );
    expect(failureId('', 'none:redis:2026-12-01T06', { category: 'redis', errorCode: 'ECONNREFUSED' })).toBe(
      'err-7a4ce250acb54134accb21675acdda3e',
    );
  });
});

suite('backend failure capture (integration, real MongoDB)', () => {
  let app: INestApplication | undefined;
  let db: Connection;
  let base = '';
  let agent: Server;
  let agentMode: 'unreachable_stream' | 'cut' | 'incomplete' | 'error_frame' | 'refused' | 'crash' | 'done' = 'done';
  const previousEnv = { ...process.env };
  const orgA = String(new Types.ObjectId());
  const orgB = String(new Types.ObjectId());
  const userA = String(new Types.ObjectId());
  const userB = String(new Types.ObjectId());
  const sameOrgUser = String(new Types.ObjectId());
  const ownConversation = new Types.ObjectId();
  const otherUsersConversation = new Types.ObjectId();
  const otherOrgConversation = new Types.ObjectId();
  let token = '';
  let secondToken = '';

  const failures = () => db.collection('agent_monitor_failures');
  const all = async () => {
    await flushFailures();
    return failures().find().toArray();
  };

  const report = async (body: unknown, bearer: string | null = token) => {
    const response = await fetch(`${base}/agent-monitoring/telemetry/stream-disconnect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };

  beforeAll(async () => {
    agent = createServer((request, response) => {
      if (agentMode === 'refused') {
        response.writeHead(402, { 'content-type': 'application/json' });
        return void response.end(JSON.stringify({ detail: { code: 'INSUFFICIENT_BALANCE', message: 'Add credits.' } }));
      }
      if (agentMode === 'crash') {
        response.writeHead(500);
        return void response.end('Internal Server Error');
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
      response.write(frame({ type: 'delta', text: 'Hel' }));
      if (agentMode === 'cut') return void setTimeout(() => response.socket?.destroy(), 30);
      if (agentMode === 'incomplete') return void response.end();
      if (agentMode === 'error_frame') return void response.end(frame({ type: 'error', message: 'refused by policy' }));
      response.end(frame({ type: 'done', reply: 'Hello', tools_used: [] }));
      void request;
    });
    await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve));

    const uri = `${baseUri}/${TEST_DB}`;
    Object.assign(process.env, {
      MONGO_URI: uri, MONGODB_URI: uri, SMTP_HOST: '', SMTP_USER: '', SMTP_PASSWORD: '', AGENT_MONITORING_ENABLED: '1',
      PYTHON_AGENT_URL: `http://127.0.0.1:${(agent.address() as AddressInfo).port}`,
    });
    process.env.JWT_SECRET ??= 'failure-test-secret-0123456789abcdef';
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../../app.module') as typeof import('../../app.module');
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

    await db.collection('organizations').insertMany([
      { _id: new Types.ObjectId(orgA), name: 'Acme', slug: 'acme', status: 'active' },
      { _id: new Types.ObjectId(orgB), name: 'Bravo', slug: 'bravo', status: 'active' },
    ]);
    const account = async (id: string, organizationId: string, email: string) => {
      const jti = randomUUID();
      await db.collection('users').insertOne({
        _id: new Types.ObjectId(id), organizationId, email, name: email, passwordHash: 'x', roles: ['owner', 'admin'],
        active: true, aiAccessEnabled: true, sessions: [{ jti, device: 'test', createdAt: new Date(), lastSeenAt: new Date() }],
      });
      return jwt.sign({ sub: id, email, roles: ['owner', 'admin'], organizationId, jti }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    };
    token = await account(userA, orgA, 'a@example.test');
    secondToken = await account(sameOrgUser, orgA, 'second@example.test');
    await db.collection('conversations').insertMany([
      { _id: ownConversation, userId: userA, organizationId: orgA, title: 'mine', messages: [] },
      { _id: otherUsersConversation, userId: sameOrgUser, organizationId: orgA, title: 'colleague', messages: [] },
      { _id: otherOrgConversation, userId: userB, organizationId: orgB, title: 'theirs', messages: [] },
    ]);
  }, 120_000);

  beforeEach(async () => {
    process.env.AGENT_MONITORING_ENABLED = '1';
    await flushFailures();
    resetFailureReporter();
    await Promise.all([failures().deleteMany({}), db.collection('agent_monitor_runs').deleteMany({})]);
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await app?.close();
    agent?.close();
    process.env = previousEnv;
  });

  const run = (executionId: string, extra: Record<string, unknown> = {}) => ({
    organizationId: orgA, executionId, userId: userA, conversationId: String(ownConversation), executionType: 'chat',
    status: 'running', endedAt: null, agentId: 'default', createdAt: new Date(), startedAt: new Date(), ...extra,
  });

  describe('browser disconnect reports', () => {
    it('needs a signed-in customer', async () => {
      expect((await report({ reason: 'ping timeout' }, null)).status).toBe(401);
      expect((await report({ reason: 'ping timeout' }, 'not-a-token')).status).toBe(401);
    });

    it.each([
      ['an organization id', { reason: 'ping timeout', organizationId: 'x' }],
      ['an execution id', { reason: 'ping timeout', executionId: 'req-1' }],
      ['a message', { reason: 'ping timeout', message: 'my private chat' }],
      ['an unknown reason', { reason: 'because' }],
      ['a bad conversation id', { reason: 'ping timeout', conversationId: 'nope' }],
    ])('rejects a body with %s', async (_label, body) => {
      expect((await report(body)).status).toBe(400);
      expect(await all()).toHaveLength(0);
    });

    it('refuses another user’s or organization’s conversation', async () => {
      for (const conversationId of [otherUsersConversation, otherOrgConversation, new Types.ObjectId()]) {
        expect((await report({ reason: 'ping timeout', conversationId: String(conversationId) })).status).toBe(404);
      }
      expect(await all()).toHaveLength(0);
    });

    it('records a drop once, under the caller’s organization and own execution', async () => {
      await db.collection('agent_monitor_runs').insertMany([
        run('req-mine'),
        // The same conversation id under another organization must not be picked up.
        run('req-foreign', { organizationId: orgB, createdAt: new Date(Date.now() + 1000) }),
      ]);
      const body = { reason: 'ping timeout', conversationId: String(ownConversation) };
      expect(await report(body)).toEqual({ status: 202, body: { accepted: true } });
      await all();
      await report(body);
      const rows = await all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        organizationId: orgA, userId: userA, executionId: 'req-mine', category: 'streaming',
        errorCode: 'network_interruption', source: 'client_stream', recoveryStatus: 'pending', occurrences: 1,
      });
      expect(rows[0].expireAt.getTime()).toBeGreaterThan(Date.now());
    });

    it.each([
      [{ reason: 'transport close', online: true }, 'connection_lost'],
      [{ reason: 'transport close', online: false }, 'network_interruption'],
      [{ reason: 'transport error' }, 'network_interruption'],
      [{ reason: 'io server disconnect' }, 'server_disconnect'],
    ])('tells the kinds of drop apart: %j', async (body, errorCode) => {
      await report(body);
      expect(await all()).toMatchObject([{ errorCode, executionId: '', organizationId: orgA, recoveryStatus: 'unknown' }]);
    });

    it('doesn’t count the app closing its own connection', async () => {
      expect(await report({ reason: 'io client disconnect' })).toEqual({ status: 202, body: { accepted: false } });
      expect(await all()).toHaveLength(0);
    });

    it('limits one account', async () => {
      const results: boolean[] = [];
      for (let i = 0; i < 14; i++) results.push((await report({ reason: 'ping timeout' }, secondToken)).body.accepted);
      expect(results.filter(Boolean).length).toBeLessThanOrEqual(10);
      expect(results[13]).toBe(false);
    });

    it('stores nothing with monitoring off', async () => {
      process.env.AGENT_MONITORING_ENABLED = '';
      expect((await report({ reason: 'ping timeout' })).body).toEqual({ accepted: false });
      expect(await all()).toHaveLength(0);
    });
  });

  describe('the chat relay', () => {
    const send = async () => {
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { ChatService } = require('../../chat/chat.service') as typeof import('../../chat/chat.service');
      const events: unknown[] = [];
      const result = await app!.get(ChatService).sendMessageStreaming(
        userA, orgA, token, 'a private question', String(ownConversation), (event) => events.push(event),
      );
      return { result, rows: await all() };
    };
    const FALLBACK = "I couldn't reach the AI agent service. Please try again shortly.";

    it.each([
      ['cut', 'upstream_stream_interrupted'],
      ['incomplete', 'upstream_stream_incomplete'],
    ] as const)('records a stream that is %s as a streaming failure, and replies as before', async (mode, errorCode) => {
      agentMode = mode;
      const { result, rows } = await send();
      expect(result.reply).toBe(FALLBACK);
      expect(rows).toMatchObject([{ category: 'streaming', errorCode, organizationId: orgA, source: 'chat_stream_relay' }]);
      expect(JSON.stringify(rows)).not.toContain('a private question');
    });

    it.each([
      ['done', 'Hello'],
      // What python-agent reports on purpose it records itself.
      ['error_frame', 'refused by policy'],
      ['refused', FALLBACK],
    ] as const)('adds no record for %s', async (mode, reply) => {
      agentMode = mode;
      const { result, rows } = await send();
      if (mode !== 'refused') expect(result.reply).toBe(reply);
      expect(rows).toHaveLength(0);
    });

    it('records a crash python-agent never made an execution for', async () => {
      agentMode = 'crash';
      const { rows } = await send();
      expect(rows).toMatchObject([{ category: 'internal', errorCode: 'upstream_http_500', executionId: '' }]);
    });

    it('doesn’t repeat a crash python-agent has an execution record for', async () => {
      agentMode = 'crash';
      await db.collection('agent_monitor_runs').insertOne(run('req-crashed', { status: 'failed' }));
      expect((await send()).rows).toHaveLength(0);
    });
  });

  describe('the chat gateway', () => {
    const turn = async (thrown: unknown) => {
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { ChatGateway } = require('../../chat/chat.gateway') as typeof import('../../chat/chat.gateway');
      const gateway = new ChatGateway(
        { sendMessageStreaming: async () => { throw thrown; } } as any,
        {} as any,
        { socketAccess: async () => ({}), aiRoleUnavailable: async () => false } as any,
        { describe: async () => undefined } as any,
      );
      const sent: [string, any][] = [];
      await gateway.onMessage(
        { data: { user: { sub: userA, organizationId: orgA, roles: [] }, token: 't' }, emit: (e: string, p: unknown) => sent.push([e, p]) } as any,
        { message: 'secret words', conversationId: String(ownConversation) },
      );
      return { sent, rows: await all() };
    };

    it('records its own failure and sends the same message as before', async () => {
      const error = Object.assign(new Error('E11000 duplicate key error dup key: { email: "x@y.test" }'), { name: 'MongoServerError', code: 11000 });
      const { sent, rows } = await turn(error);
      expect(sent.at(-1)).toEqual(['error', { message: 'Something went wrong generating that reply. Please try again.' }]);
      expect(rows).toMatchObject([{ category: 'database', source: 'chat_gateway', errorCode: '11000', organizationId: orgA }]);
      expect(rows[0].message).not.toContain('x@y.test');
    });

    it('doesn’t count a refused attachment', async () => {
      const { sent, rows } = await turn(new BadRequestException('That attachment has expired.'));
      expect(sent.at(-1)).toEqual(['error', { message: 'That attachment has expired.' }]);
      expect(rows).toHaveLength(0);
    });
  });

  describe('scheduled jobs and the reporter', () => {
    // The wrapper replaces each method, so this proves @Cron still finds every one.
    it('leaves every @Cron job registered, each with its failure wrapper below it', () => {
      const source = join(__dirname, '../..');
      let declared = 0;
      let wrapped = 0;
      for (const file of readdirSync(source, { recursive: true }) as string[]) {
        if (!file.endsWith('.ts') || file.endsWith('.spec.ts')) continue;
        const lines = readFileSync(join(source, file), 'utf8').split(/\r?\n/);
        lines.forEach((line, i) => {
          if (!/^\s*@Cron\(/.test(line)) return;
          declared++;
          if (/^\s*@ReportsJobFailures\(/.test(lines[i + 1])) wrapped++;
        });
      }
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { SchedulerRegistry } = require('@nestjs/schedule') as typeof import('@nestjs/schedule');
      expect(declared).toBeGreaterThanOrEqual(19);
      expect(wrapped).toBe(declared);
      expect(app!.get(SchedulerRegistry).getCronJobs().size).toBe(declared);
    });

    it('records a job’s organization failure and rethrows an uncaught one', async () => {
      class Job {
        @ReportsJobFailures('probe')
        async tick(): Promise<void> {
          throw new Error('the job broke');
        }
      }
      await expect(new Job().tick()).rejects.toThrow('the job broke');
      reportJobFailure(new Error('one organization failed'), 'probe', orgB);
      const rows = await all();
      expect(rows.map((r) => [r.organizationId, r.source, r.category]).sort()).toEqual(
        [['', 'cron:probe', 'scheduled_task'], [orgB, 'cron:probe', 'scheduled_task']].sort(),
      );
    });

    it('records one error once, however many boundaries it passes', async () => {
      const error = new Error('passes twice');
      reportFailure(error, { source: 'a' });
      reportFailure(error, { source: 'b' });
      expect(await all()).toHaveLength(1);
    });

    it('doesn’t write a record for every repeat of an outage', async () => {
      for (let i = 0; i < 200; i++) reportFailure(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), { source: 'redis', category: 'redis', forceCategory: true });
      expect(await all()).toMatchObject([{ occurrences: 1, category: 'redis' }]);
    });

    it('never lets a secret reach a stored record', async () => {
      contract.stored.forEach((c, i) => reportFailure(new Error(c.input), { source: `contract-${i}` }));
      const stored = await all();
      expect(stored).toHaveLength(contract.stored.length);
      const text = JSON.stringify(stored);
      for (const c of contract.stored) expect(text).not.toContain(JSON.stringify(c.secret).slice(1, -1));
    });

    it('creates the expiry index when it writes first', async () => {
      await failures().drop().catch(() => undefined);
      reportFailure(new Error('first ever'), { source: 'index' });
      await flushFailures();
      expect((await failures().indexes()).some((index) => index.expireAfterSeconds === 0)).toBe(true);
    });

    it('never throws, even for a strange error', () => {
      const hostile = { get message(): string { throw new Error('no'); } };
      expect(() => reportFailure(hostile, { source: 'x' })).not.toThrow();
      expect(() => reportFailure(undefined, { source: 'y' })).not.toThrow();
    });

    it('shows records with no execution safely in the admin API’s own queries', async () => {
      reportFailure(new Error('platform failure one'), { source: 'one' });
      reportFailure(new Error('platform failure two'), { source: 'two' });
      await flushFailures();
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { FailureAnalyticsService } = require('../failure-analytics.service') as typeof import('../failure-analytics.service');
      const service = app!.get(FailureAnalyticsService);
      const [first] = await failures().find().toArray();
      const detail = await service.detail(first.errorId);
      expect(detail.execution).toBeNull();
      // Two unrelated failures aren't "the same execution" just because neither has one.
      expect(detail.related).toEqual([]);
      const summary = (await service.summary({ from: new Date(Date.now() - 60_000).toISOString() } as any)) as any;
      expect(summary.affectedExecutions).toBe(0);
    });
  });
});
