// Backend + python-agent + MongoDB + Redis together. This process serves the real
// application over HTTP; python-agent's real chat route
// (python-agent/tests/cross_service_monitoring.py) is run against it.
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

suite('agent monitoring across the backend and python-agent', () => {
  let app: INestApplication | undefined;
  let db: Connection;
  let base = '';
  let ready = false;
  let adminToken = '';
  let userId = '';
  const org = String(new Types.ObjectId());
  const previousEnv = { ...process.env };

  beforeAll(async () => {
    const uri = `${SERVER.replace(/\/+$/, '')}/agent`;
    /* eslint-disable @typescript-eslint/no-require-imports */
    const mongoose = require('mongoose') as typeof import('mongoose');
    const probe = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 3000 }).asPromise();
    if (await probe.collection('users').countDocuments()) {
      await probe.close();
      throw new Error('The "agent" database on that server has users. Use a throwaway MongoDB.');
    }
    await probe.dropDatabase();
    await probe.close();

    Object.assign(process.env, {
      MONGO_URI: uri, MONGODB_URI: uri, SMTP_HOST: '', SMTP_USER: '', SMTP_PASSWORD: '', AGENT_GOVERNANCE_ENABLED: '',
      AGENT_MONITORING_ENABLED: '1',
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

    const admin = new Types.ObjectId();
    await db.collection('platform_admins').insertOne({ _id: admin, email: 'a@example.test', name: 'A', passwordHash: 'x', active: true });
    adminToken = jwt.sign({ sub: String(admin), email: 'a@example.test', isAdminAccount: true }, process.env.JWT_SECRET!, { expiresIn: '1h' });
    await db.collection('organizations').insertOne({ _id: new Types.ObjectId(org), name: 'Cross', slug: 'cross', status: 'active' });
    const _id = new Types.ObjectId();
    userId = String(_id);
    await db.collection('users').insertOne({
      _id, organizationId: org, email: 'm@example.test', name: 'Member', passwordHash: 'x', roles: ['consultant'], active: true,
      aiAccessEnabled: true, sessions: [{ jti: randomUUID(), device: 'test', createdAt: new Date(), lastSeenAt: new Date() }],
    });
    ready = true;
  }, 180_000);

  afterAll(async () => {
    if (ready) await db.dropDatabase();
    await app?.close();
    process.env = previousEnv;
  });

  /** Asynchronously: the Python side calls back into this server. */
  function turn(monitoring: boolean, extra: Record<string, unknown> = {}): Promise<{ requestId: string; failed: boolean }> {
    const env = {
      ...process.env, BACKEND_URL: base, AGENT_MONITORING_ENABLED: monitoring ? '1' : '', GROQ_API_KEY: '',
      ANTHROPIC_API_KEY: '', SEARCH_API_KEY: '', QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: '', CRM_BASE_URL: '',
      CRM_API_KEY: '', PYTHONIOENCODING: 'utf-8',
    };
    const args = JSON.stringify({ organizationId: org, userId, ...extra });
    return new Promise((resolve, reject) => {
      execFile(PYTHON, [join('tests', 'cross_service_monitoring.py'), args], { cwd: AGENT_DIR, env, timeout: 120_000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${error.message}\n${stderr.slice(-4000)}`));
        resolve(JSON.parse(stdout.trim().split(/\r?\n/).pop()!));
      });
    });
  }

  const read = async (path: string) => {
    const response = await fetch(`${base}/agent-monitoring/admin${path}`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(response.status).toBe(200);
    return (await response.json()) as any;
  };

  const reservationOf = (requestId: string) => db.collection('credit_reservations').findOne({ requestId });
  const ledgerOf = (requestId: string) => db.collection('wallet_transactions').find({ reservationId: requestId }).toArray();
  const turns: Record<string, { requestId: string; failed: boolean }> = {};

  it('charges a turn exactly the same with monitoring off and on', async () => {
    turns.off = await turn(false);
    turns.on = await turn(true);
    const [off, on] = await Promise.all([reservationOf(turns.off.requestId), reservationOf(turns.on.requestId)]);
    expect([off?.status, on?.status]).toEqual(['settled', 'settled']);
    expect(on?.settledCredits).toBe(off?.settledCredits);
    expect(on?.settledCredits).toBeGreaterThan(0);
    const [offRows, onRows] = await Promise.all([ledgerOf(turns.off.requestId), ledgerOf(turns.on.requestId)]);
    expect([offRows.length, onRows.length]).toEqual([1, 1]);
    expect(onRows[0].amountCredits).toBe(offRows[0].amountCredits);
    // The usage rows billing adds up have the same fields either way.
    const fields = async (requestId: string) =>
      Object.keys((await db.collection('agent_executions').findOne({ requestId }))!).sort();
    expect(await fields(turns.on.requestId)).toEqual(await fields(turns.off.requestId));
    // Off wrote no monitoring record at all.
    expect(await db.collection('agent_monitor_runs').countDocuments({ executionId: turns.off.requestId })).toBe(0);
  }, 400_000);

  it('shows what python recorded, joined to the backend’s own billing records', async () => {
    const detail = await read(`/executions/${turns.on.requestId}`);
    expect(detail.execution).toMatchObject({ status: 'completed', organizationId: org, userName: 'Member', executionType: 'chat' });
    expect(detail.execution.counts).toMatchObject({ llmCalls: 1, toolCalls: 1 });
    expect(detail.credits.reservationStatus).toBe('settled');
    expect(detail.credits.chargedCredits).toBe((await reservationOf(turns.on.requestId))?.settledCredits);
    expect(detail.usage[0]).toMatchObject({ calls: 1, inputTokens: 20_000, outputTokens: 1_000 });
    expect(detail.activity.map((a: any) => a.kind)).toEqual(['llm', 'tool']);
  });

  it('reconciles both turns with no mismatch', async () => {
    const body = await read(`/costs/reconciliation?organizationId=${org}`);
    expect([body.requestsCompared, body.issues]).toEqual([2, []]);
  });

  it('records a failed turn as failed, released and not charged, with a safe diagnostic', async () => {
    // Two turns used up the new wallet's trial credits: top up the throwaway wallet.
    await db.collection('wallets').updateMany({}, { $inc: { balanceCredits: 10_000 } });
    const failed = await turn(true, { fail: true });
    expect(failed.failed).toBe(true);
    expect((await reservationOf(failed.requestId))?.status).toBe('released');
    expect(await ledgerOf(failed.requestId)).toEqual([]);
    const detail = await read(`/executions/${failed.requestId}`);
    expect(detail.execution.status).toBe('failed');
    expect(detail.credits.chargedCredits).toBeNull();
    expect(detail.failures).toEqual([expect.objectContaining({ errorType: 'RuntimeError', recoveryStatus: 'unresolved', taskCompleted: false })]);
    expect(JSON.stringify(detail)).not.toMatch(/hunter2|jane@/);
    const costs = await read(`/costs?organizationId=${org}&from=${new Date(Date.now() - 3_600_000).toISOString()}`);
    expect(costs.billingCoverage.map((b: any) => b.bucket).sort()).toEqual(['released', 'settled']);
  }, 200_000);
});
