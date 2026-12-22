// Call Copilot billing from the credit hold to the wallet, across both services:
// this process runs the real application (CallCopilotService, ReservationService,
// wallet, ledger) and python-agent's real Call Copilot routes run as a server
// (python-agent/tests/cross_service_call_copilot.py) with a fake model provider.
// No model is called.
//
// Runs only when both are set:
//   GOVERNANCE_CROSS_MONGO_URI  a THROWAWAY MongoDB server, without a database name
//   GOVERNANCE_PYTHON           python-agent's interpreter
// python-agent always uses the database "agent", so this refuses to start if that
// database already holds users. It drops it afterwards.

import { ChildProcess, spawn } from 'child_process';
import { join } from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import type { CallCopilotService } from './call-copilot.service';
import type { ReservationService } from '../billing/reservation.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const SERVER = process.env.GOVERNANCE_CROSS_MONGO_URI ?? '';
const PYTHON = process.env.GOVERNANCE_PYTHON ?? '';
const suite = SERVER && PYTHON ? describe : describe.skip;
const AGENT_DIR = join(__dirname, '../../../python-agent');

/** More than call_copilot_min_new_words (40). */
const speech = (marker = '') => `${marker} ${Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')}`.trim();

suite('Call Copilot billing across the backend and python-agent', () => {
  let app: INestApplication | undefined;
  let agent: ChildProcess | undefined;
  let db: Connection;
  let ready = false;
  let copilot: CallCopilotService;
  let reservations: ReservationService;
  let config: any;
  let jwt: any;
  let agentUrl = '';
  const previousEnv = { ...process.env };
  const orgA = String(new Types.ObjectId());
  const orgB = String(new Types.ObjectId());
  const userA = String(new Types.ObjectId());
  const userB = String(new Types.ObjectId());

  const startAgent = () =>
    new Promise<string>((resolve, reject) => {
      const env = {
        ...process.env, MONGO_URI: SERVER.replace(/\/+$/, ''), SMTP_HOST: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
        SEARCH_API_KEY: '', QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: '', CRM_BASE_URL: '', CRM_API_KEY: '',
        LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', AGENT_GOVERNANCE_ENABLED: '', AGENT_MONITORING_ENABLED: '',
        PYTHONIOENCODING: 'utf-8',
      };
      agent = spawn(PYTHON, [join('tests', 'cross_service_call_copilot.py')], { cwd: AGENT_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let errors = '';
      const timer = setTimeout(() => reject(new Error(`python-agent didn't start\n${errors.slice(-4000)}`)), 150_000);
      agent.stderr!.on('data', (chunk) => (errors = (errors + chunk).slice(-8000)));
      agent.stdout!.on('data', (chunk) => {
        const ready = /READY (\d+)/.exec(String(chunk));
        if (!ready) return;
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${ready[1]}`);
      });
      agent.on('exit', (code) => reject(new Error(`python-agent exited ${code}\n${errors.slice(-4000)}`)));
    });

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

    process.env.JWT_SECRET ??= 'cross-service-test-secret-0123456789abcdef';
    Object.assign(process.env, {
      MONGO_URI: uri, MONGODB_URI: uri, SMTP_HOST: '', SMTP_USER: '', SMTP_PASSWORD: '', AGENT_GOVERNANCE_ENABLED: '',
      AGENT_MONITORING_ENABLED: '', CALL_COPILOT_USAGE_METERING: '',
    });
    agentUrl = await startAgent();
    process.env.PYTHON_AGENT_URL = agentUrl;

    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const { ConfigService } = require('@nestjs/config') as typeof import('@nestjs/config');
    const { JwtService } = require('@nestjs/jwt') as typeof import('@nestjs/jwt');
    const { getConnectionToken } = require('@nestjs/mongoose') as typeof import('@nestjs/mongoose');
    const { CallCopilotService: Copilot } = require('./call-copilot.service') as typeof import('./call-copilot.service');
    const { ReservationService: Reservations } = require('../billing/reservation.service') as typeof import('../billing/reservation.service');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(getConnectionToken());
    copilot = app.get(Copilot, { strict: false });
    reservations = app.get(Reservations, { strict: false });
    config = app.get(ConfigService, { strict: false });
    // The platform's setting is read as configured, and then switched per test.
    expect(config.get('billing.callCopilotMeteringEnabled')).toBe(false);
    const read = config.get.bind(config);
    jest.spyOn(config, 'get').mockImplementation(((key: string, ...rest: unknown[]) =>
      key === 'billing.callCopilotMeteringEnabled' ? meteringOn : read(key, ...rest)) as never);
    jwt = app.get(JwtService, { strict: false });
    // The wallets are made by the first hold, then topped up.
    for (const [organizationId, user] of [[orgA, userA], [orgB, userB]]) {
      await db.collection('organizations').insertOne({ _id: new Types.ObjectId(organizationId), name: organizationId, slug: organizationId, status: 'active' });
      const key = reservations.resolveTenantKey(organizationId, user);
      await reservations.reserve(key, user, `warmup-${user}`, 'warmup').catch(() => undefined);
      await reservations.release(`warmup-${user}`);
    }
    await db.collection('wallets').updateMany({}, { $inc: { balanceCredits: 1_000_000 } });
    ready = true;
  }, 240_000);

  afterAll(async () => {
    agent?.removeAllListeners('exit');
    agent?.stdin?.end();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    agent?.kill();
    if (ready) await db.dropDatabase();
    await app?.close();
    process.env = previousEnv;
  });

  let meteringOn = false;
  const metering = (on: boolean) => (meteringOn = on);

  const balance = async (organizationId: string, userId: string) => {
    const wallet = await db.collection('wallets').findOne({ organizationId: reservations.resolveTenantKey(organizationId, userId) });
    return { balance: wallet!.balanceCredits as number, reserved: wallet!.reservedCredits as number };
  };
  const rows = (requestId: string) =>
    db.collection('agent_executions').find({ $or: [{ requestId }, { executionRef: requestId }] }).sort({ _id: 1 }).toArray();
  const reservationOf = (requestId: string) => db.collection('credit_reservations').findOne({ requestId });
  const ledger = (requestId: string) => db.collection('wallet_transactions').find({ reservationId: requestId, type: 'AI_USAGE' }).toArray();

  async function liveCall(organizationId: string, userId: string, marker = '') {
    const session = await copilot.startSession(organizationId, userId, undefined, undefined, 'sales call');
    await copilot.appendTranscriptSegment(session, 1, speech(marker), undefined, 'no-audio');
    await copilot.maybeAnalyze(session);
    return session;
  }

  it('with metering off (the default) a call costs 0, as before, and its usage is still visible', async () => {
    metering(false);
    const before = await balance(orgA, userA);
    const session = await liveCall(orgA, userA);
    await copilot.endSession(session);

    expect(await reservationOf(session.creditRequestId)).toMatchObject({ status: 'settled', settledCredits: 0 });
    expect(await balance(orgA, userA)).toEqual(before);
    const usage = await rows(session.creditRequestId);
    expect(usage.map((r) => r.name)).toEqual(['call_copilot_analysis', 'call_copilot_summary']);
    for (const row of usage) {
      // Nothing settlement adds up: referenced, never billed.
      expect(row).toMatchObject({ requestId: '', executionRef: session.creditRequestId, organizationId: orgA, userId: userA, inputTokens: 200_000, outputTokens: 20_000 });
      expect(row.costUsd).toBeGreaterThan(0);
    }
  }, 120_000);

  it('with metering on, analysis and summary are settled once, against the caller’s own wallet', async () => {
    metering(true);
    const [beforeA, beforeB] = [await balance(orgA, userA), await balance(orgB, userB)];
    const session = await liveCall(orgA, userA);
    await copilot.endSession(session);

    const reservation = await reservationOf(session.creditRequestId);
    expect(reservation).toMatchObject({ status: 'settled', userId: userA });
    expect(reservation!.settledCredits).toBeGreaterThan(0);
    const entries = await ledger(session.creditRequestId);
    expect(entries).toHaveLength(1);
    expect(entries[0].amountCredits).toBe(-reservation!.settledCredits);
    // Billing history: the same two calls' tokens.
    expect(entries[0].metadata).toMatchObject({ executionCount: 1, totalInputTokens: 400_000, totalOutputTokens: 40_000 });
    expect((await rows(session.creditRequestId)).map((r) => r.requestId)).toEqual([session.creditRequestId, session.creditRequestId]);

    const afterA = await balance(orgA, userA);
    expect(afterA.balance).toBeCloseTo(beforeA.balance - reservation!.settledCredits, 2);
    expect(afterA.reserved).toBeCloseTo(beforeA.reserved, 2);
    expect(await balance(orgB, userB)).toEqual(beforeB);

    // Settling again, twice at once, ending again and releasing change nothing.
    const again = await Promise.all([reservations.settle(session.creditRequestId), reservations.settle(session.creditRequestId)]);
    expect(again.map((r) => r.creditsCharged)).toEqual([reservation!.settledCredits, reservation!.settledCredits]);
    await copilot.endSession(session);
    expect(await reservations.release(session.creditRequestId)).toEqual({ released: false });
    expect(await ledger(session.creditRequestId)).toHaveLength(1);
    expect((await balance(orgA, userA)).balance).toBeCloseTo(afterA.balance, 2);
  }, 120_000);

  it('coaching, which runs after the call is settled, is charged once on a hold of its own', async () => {
    metering(true);
    const session = await liveCall(orgA, userA);
    // A review needs a conversation: a call of one line is not judged, and costs nothing.
    for (let line = 2; line <= 12; line += 1) await copilot.appendTranscriptSegment(session, line, speech(), undefined, 'no-audio');
    await copilot.endSession(session);
    const callCharge = (await reservationOf(session.creditRequestId))!.settledCredits;
    const after = await balance(orgA, userA);
    await copilot.generateCoaching(session, speech());

    // The call's own bill is closed and doesn't change.
    expect(await ledger(session.creditRequestId)).toHaveLength(1);
    expect((await reservationOf(session.creditRequestId))!.settledCredits).toBe(callCharge);
    const hold = await db.collection('credit_reservations').findOne({ userId: userA, requestId: { $ne: session.creditRequestId }, conversationId: `call review ${session._id.toString()}` });
    expect(hold).toMatchObject({ status: 'settled' });
    expect(hold!.settledCredits).toBeGreaterThan(0);
    expect(await ledger(hold!.requestId)).toHaveLength(1);
    expect((await balance(orgA, userA)).balance).toBeCloseTo(after.balance - hold!.settledCredits, 2);
  }, 120_000);

  it('a retried model call is charged for the attempt the provider reported usage for', async () => {
    metering(true);
    const session = await liveCall(orgA, userA, 'FAILONCE');
    await copilot.endSession(session);

    const analysis = (await rows(session.creditRequestId)).filter((r) => r.name === 'call_copilot_analysis');
    expect(analysis.map((r) => [r.success, r.inputTokens, r.requestId])).toEqual([
      [false, 0, session.creditRequestId],
      [true, 200_000, session.creditRequestId],
    ]);
    const [entry] = await ledger(session.creditRequestId);
    expect(entry.metadata.totalInputTokens).toBe(400_000);
  }, 120_000);

  it('a failed summary still settles the analysis that did run', async () => {
    metering(true);
    const session = await liveCall(orgA, userA, 'SUMMARYDOWN');
    await copilot.endSession(session);

    expect(session.status).toBe('ended');
    const [entry] = await ledger(session.creditRequestId);
    expect(entry.metadata).toMatchObject({ totalInputTokens: 200_000, totalOutputTokens: 20_000 });
  }, 120_000);

  it('a provider that is down for the whole call costs nothing', async () => {
    metering(true);
    const before = await balance(orgA, userA);
    const session = await liveCall(orgA, userA, 'PROVIDERDOWN');
    await copilot.endSession(session);

    expect(await reservationOf(session.creditRequestId)).toMatchObject({ status: 'settled', settledCredits: 0 });
    expect((await balance(orgA, userA)).balance).toBeCloseTo(before.balance, 2);
  }, 120_000);

  it('an errored or cancelled call releases its hold, even with usage already recorded', async () => {
    metering(true);
    const before = await balance(orgA, userA);
    const session = await liveCall(orgA, userA);
    await copilot.errorSession(session, 'cancelled');

    expect(await reservationOf(session.creditRequestId)).toMatchObject({ status: 'released' });
    expect(await rows(session.creditRequestId)).toHaveLength(1);
    expect(await reservations.settle(session.creditRequestId)).toMatchObject({ creditsCharged: 0 });
    expect(await ledger(session.creditRequestId)).toEqual([]);
    const after = await balance(orgA, userA);
    expect(after.balance).toBeCloseTo(before.balance, 2);
    expect(after.reserved).toBeCloseTo(before.reserved, 2);
  }, 120_000);

  it('keeps a metered live call’s hold alive, and leaves an unmetered one to expire as before', async () => {
    for (const on of [false, true]) {
      metering(on);
      const session = await copilot.startSession(orgA, userA, undefined, undefined, 'sales call');
      await db.collection('credit_reservations').updateOne({ requestId: session.creditRequestId }, { $set: { expiresAt: new Date(Date.now() + 5_000) } });
      // Transcription itself fails here (no speech service); the segment is still received.
      await copilot.appendAudioSegment(session, 1, Buffer.from([1, 2, 3]), 'audio/webm', 'en-IN');
      const remaining = (await reservationOf(session.creditRequestId))!.expiresAt.getTime() - Date.now();
      expect(remaining > 60_000).toBe(on);
      await reservations.release(session.creditRequestId);
    }
  }, 120_000);

  it('two organizations’ calls at once each pay only for their own usage', async () => {
    metering(true);
    const [a, b] = await Promise.all([liveCall(orgA, userA), liveCall(orgB, userB)]);
    await Promise.all([copilot.endSession(a), copilot.endSession(b)]);

    for (const [session, organizationId, userId] of [[a, orgA, userA], [b, orgB, userB]] as const) {
      const usage = await rows(session.creditRequestId);
      expect(usage.every((r) => r.organizationId === organizationId && r.userId === userId)).toBe(true);
      expect(await reservationOf(session.creditRequestId)).toMatchObject({ organizationId: reservations.resolveTenantKey(organizationId, userId), userId });
    }
  }, 120_000);

  it('a caller can’t file usage under someone else’s hold: only the signed claim counts', async () => {
    metering(true);
    const victim = await copilot.startSession(orgA, userA, undefined, undefined, 'sales call');
    const body = {
      sessionId: String(victim._id), contextBlob: '', fullTranscript: speech(), detectedEvents: [],
      requestId: victim.creditRequestId, request_id: victim.creditRequestId,
      callCopilotUsage: { executionId: victim.creditRequestId, billable: true },
    };
    // Another organization's token, signed by the server but with no claim.
    const response = await fetch(`${agentUrl}/call-copilot/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt.sign({ sub: userB, organizationId: orgB })}` },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(await db.collection('agent_executions').countDocuments({ requestId: victim.creditRequestId })).toBe(0);
    expect(await reservations.settle(victim.creditRequestId)).toMatchObject({ creditsCharged: 0 });

    const forged = await fetch(`${agentUrl}/call-copilot/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer not.a.token' },
      body: JSON.stringify(body),
    });
    expect(forged.status).toBe(401);
  }, 120_000);
});
