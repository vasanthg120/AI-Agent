import { HttpException } from '@nestjs/common';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { from, of, throwError } from 'rxjs';
import { config as loadEnv } from 'dotenv';
import { join } from 'path';
import { GridFsService } from '../common/gridfs/gridfs.service';
import { CallContextService } from './call-context.service';
import { CallCopilotGateway } from './call-copilot.gateway';
import { CallCopilotService, callTranscript, missingParts } from './call-copilot.service';
import { CALL_DROPPED_AFTER_MS, CallRecoveryService } from './call-recovery.service';
import { CallSession, CallSessionDocument, CallSessionSchema } from './schemas/call-session.schema';

// A live call against a real MongoDB (GridFS included); only python-agent and billing are stood in
// for. Parts are sent the ways a browser on a bad connection sends them.

loadEnv({ path: join(__dirname, '../../.env') });
jest.setTimeout(60_000);

const ORG = `live-call-test-${Date.now()}`;
const OTHER = `${ORG}-other`;
const USER = 'user-1';
const audio = (n: number) => Buffer.from(`part-${n}`);

describe('A live call (real Mongo)', () => {
  let connection: Connection;
  let sessions: Model<CallSessionDocument>;
  let http: { post: jest.Mock };
  let reservations: Record<string, jest.Mock>;
  let calls: CallCopilotService;
  let gridFs: GridFsService;
  let metering: boolean;
  // What python-agent does with each part's audio; tests make it slow or broken.
  let transcribe: (n: number, attempt: number) => Promise<string>;
  let attempts: Map<number, number>;
  let posted: { url: string; body: Record<string, unknown>; token: string }[];
  let summary: () => unknown;

  const build = () =>
    new CallCopilotService(
      sessions as never,
      http as never,
      { sign: (claims: object) => JSON.stringify(claims) } as never,
      { get: (key: string) => (key === 'billing.callCopilotMeteringEnabled' ? metering : undefined) } as never,
      gridFs,
      reservations as never,
      undefined,
      new CallContextService(connection),
    );

  beforeAll(async () => {
    connection = await mongoose.createConnection(process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').asPromise();
    sessions = connection.model(CallSession.name, CallSessionSchema) as unknown as Model<CallSessionDocument>;
    gridFs = new GridFsService(connection);
  });

  afterAll(async () => {
    const orgs = { organizationId: { $in: [ORG, OTHER] } };
    for (const name of ['call_sessions', 'crm_deals', 'crm_contacts', 'crm_accounts', 'crm_quotes', 'crm_notes', 'email_intelligence_items']) await connection.collection(name).deleteMany(orgs);
    for (const file of await connection.collection('call_recordings.files').find({ 'metadata.organizationId': { $in: [ORG, OTHER] } }).toArray()) {
      await connection.collection('call_recordings.chunks').deleteMany({ files_id: file._id });
      await connection.collection('call_recordings.files').deleteOne({ _id: file._id });
    }
    await connection.close();
  });

  beforeEach(() => {
    metering = false;
    attempts = new Map();
    posted = [];
    transcribe = async (n) => `words ${n}`;
    summary = () => ({ headline: 'A good call', outcome: 'needs_follow_up', summaryPoints: ['x'], customerNeeds: [], concernsRaised: [], keyTakeaways: [], followUpActions: [] });
    http = {
      post: jest.fn((url: string, body: unknown, options: { headers: Record<string, string> }) => {
        const token = options.headers.Authorization;
        if (url.endsWith('/transcribe')) {
          const n = Number(/part-(\d+)/.exec((body as { getBuffer(): Buffer }).getBuffer().toString('latin1'))?.[1]);
          const attempt = (attempts.get(n) ?? 0) + 1;
          attempts.set(n, attempt);
          return from(transcribe(n, attempt).then((transcript) => ({ data: { transcript } })));
        }
        posted.push({ url, body: body as Record<string, unknown>, token });
        if (url.endsWith('/context')) return of({ data: { contextBlob: '[1] (business_knowledge_document: Price list) Mugs from $5' } });
        if (url.endsWith('/analyze'))
          return of({ data: { skipped: false, sentiment: 'positive', events: [{ type: 'budget', text: 'Has $500' }], recommendations: [{ type: 'ask', text: 'Ask about dates' }] } });
        if (url.endsWith('/summarize')) return from(Promise.resolve().then(() => ({ data: summary() })));
        return of({ data: {} });
      }),
    };
    reservations = {
      resolveTenantKey: jest.fn((org: string) => org),
      reserve: jest.fn(async () => undefined),
      settle: jest.fn(async () => ({ creditsCharged: 0 })),
      release: jest.fn(async () => ({ released: true })),
      touch: jest.fn(async () => undefined),
      metered: jest.fn(async (_o: string, _u: string, _l: string, work: (id: string) => Promise<unknown>) => work('own-hold')),
    };
    calls = build();
  });

  const start = () => calls.startSession(ORG, USER, undefined, undefined);
  const saved = (s: CallSessionDocument) => sessions.findById(s._id).lean().exec() as Promise<CallSession>;
  const numbers = (s: Pick<CallSession, 'transcript'>) => s.transcript.map((t) => t.sequence);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const audioFiles = (s: CallSessionDocument) => connection.collection('call_recordings.files').countDocuments({ 'metadata.sessionId': s._id.toString() });

  describe('audio parts', () => {
    it('keeps every part, in order, when they all arrive at once and finish in any order', async () => {
      transcribe = async (n) => {
        await wait((7 * (13 - n)) % 11);
        return `words ${n}`;
      };
      const session = await start();
      await Promise.all([5, 0, 3, 1, 4, 2, 9, 7, 8, 6].map((n) => calls.appendAudioSegment(session, n, audio(n), 'audio/webm', 'en')));
      const doc = await saved(session);
      expect(numbers(doc)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(callTranscript(doc)).toBe([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `words ${n}`).join(' '));
      expect(await audioFiles(session)).toBe(10);
    });

    it('saves a part once however often, and from however many servers, it is sent', async () => {
      const session = await start();
      const second = build();
      const again = (await sessions.findById(session._id).exec())!;
      await Promise.all([
        calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en'),
        calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en'),
        second.appendAudioSegment(again, 0, audio(0), 'audio/webm', 'en'),
      ]);
      const before = attempts.get(0);
      expect(await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en')).toEqual({ transcript: 'words 0', transcribeFailed: false, duplicate: true });
      expect(attempts.get(0)).toBe(before);
      expect(numbers(await saved(session))).toEqual([0]);
      expect(await audioFiles(session)).toBe(1);
    });

    it('re-sending a part whose words failed tries them again, without storing the audio twice', async () => {
      transcribe = async (n, attempt) => {
        if (attempt === 1) throw new Error('down');
        return `words ${n}`;
      };
      const session = await start();
      expect(await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en')).toMatchObject({ transcribeFailed: true });
      expect((await saved(session)).transcript[0]).toMatchObject({ text: '', transcription: 'failed' });
      expect(await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en')).toMatchObject({ transcript: 'words 0', transcribeFailed: false });
      expect(await audioFiles(session)).toBe(1);
    });

    it('refuses a part with no valid number or no audio', async () => {
      const session = await start();
      for (const n of [-1, 1.5, NaN, undefined as never]) await expect(calls.appendAudioSegment(session, n, audio(1), 'audio/webm', 'en')).rejects.toThrow('valid number');
      await expect(calls.appendAudioSegment(session, 1, Buffer.alloc(0), 'audio/webm', 'en')).rejects.toThrow('empty');
      expect(numbers(await saved(session))).toEqual([]);
    });
  });

  describe('live analysis', () => {
    it('includes the first part (number 0) and one that arrives late with a lower number', async () => {
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      await calls.appendAudioSegment(session, 2, audio(2), 'audio/webm', 'en');
      await calls.maybeAnalyze(session);
      await calls.appendAudioSegment(session, 1, audio(1), 'audio/webm', 'en');
      await calls.maybeAnalyze(session);
      await calls.maybeAnalyze(session);
      expect(posted.filter((p) => p.url.endsWith('/analyze')).map((p) => p.body.transcriptWindow)).toEqual(['words 0 words 2', 'words 1']);
      expect((await saved(session)).events).toHaveLength(2);
    });

    it('running beside arriving parts loses neither the parts nor the signals', async () => {
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      await Promise.all([calls.maybeAnalyze(session), ...[1, 2, 3, 4].map((n) => calls.appendAudioSegment(session, n, audio(n), 'audio/webm', 'en')), calls.maybeAnalyze(session)]);
      const doc = await saved(session);
      expect(numbers(doc)).toEqual([0, 1, 2, 3, 4]);
      expect(doc.events).toHaveLength(1);
      expect(doc.sentiment).toBe('positive');
    });
  });

  describe('ending a call', () => {
    const summaries = () => posted.filter((p) => p.url.endsWith('/summarize'));

    it('ended twice at once, from two servers, it is summarised and charged once', async () => {
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      const other = (await sessions.findById(session._id).exec())!;
      await Promise.all([calls.endSession(session), calls.endSession(session), build().endSession(other)]);
      await calls.endSession(session);
      expect(summaries()).toHaveLength(1);
      expect(reservations.settle).toHaveBeenCalledTimes(1);
      expect(session.status).toBe('ended');
      expect((await saved(session)).finalizingAt).toBeUndefined();
    });

    it('waits for parts still being transcribed, in order, and says which never arrived', async () => {
      transcribe = async (n) => {
        await wait(30);
        return `words ${n}`;
      };
      const session = await start();
      const sending = [3, 0, 1].map((n) => calls.appendAudioSegment(session, n, audio(n), 'audio/webm', 'en'));
      await wait(25);
      await calls.endSession(session, { lastSequence: 4 });
      await Promise.all(sending);
      expect(summaries()[0].body.fullTranscript).toBe('words 0 words 1 words 3');
      expect((await saved(session)).missingParts).toEqual([2, 4]);
    });

    it('a part whose words failed during the call gets them from the saved audio', async () => {
      transcribe = async (n, attempt) => {
        if (n === 1 && attempt === 1) throw new Error('down');
        return `words ${n}`;
      };
      const session = await start();
      for (const n of [0, 1]) await calls.appendAudioSegment(session, n, audio(n), 'audio/webm', 'en');
      await calls.endSession(session);
      expect(summaries()[0].body.fullTranscript).toBe('words 0 words 1');
    });

    it('a part that arrives after the end is refused in words and leaves no stray audio', async () => {
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      await calls.endSession(session);
      await expect(calls.appendAudioSegment(session, 1, audio(1), 'audio/webm', 'en')).rejects.toThrow('already ended');
      expect(numbers(await saved(session))).toEqual([0]);
      expect(await audioFiles(session)).toBe(1);
    });

    it('a failed summary is said on the call, and can be run again once', async () => {
      const working = summary;
      summary = () => {
        throw new Error('AI down');
      };
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      await calls.endSession(session);
      expect(await saved(session)).toMatchObject({ status: 'ended', summaryError: expect.stringContaining('couldn’t be written') });
      await expect(calls.retrySummary(session)).rejects.toThrow('couldn’t be written');
      summary = working;
      await calls.retrySummary(session);
      const doc = await saved(session);
      expect(doc.headline).toBe('A good call');
      expect(doc.summaryError).toBeUndefined();
      await expect(calls.retrySummary(session)).rejects.toThrow('doesn’t need');
    });
  });

  it('a call left behind is finished from what was saved; a live one and an old one are left alone', async () => {
    const [dropped, live, empty, old] = [await start(), await start(), await start(), await start()];
    for (const s of [dropped, live, old]) await calls.appendAudioSegment(s, 0, audio(0), 'audio/webm', 'en');
    const long = new Date(Date.now() - CALL_DROPPED_AFTER_MS - 60_000);
    await sessions.updateMany({ _id: { $in: [dropped._id, empty._id] } }, { $set: { lastPartAt: long } });
    await sessions.updateOne({ _id: old._id }, { $unset: { lastPartAt: '' } });
    const gateway = { finishRecording: jest.fn() };
    // Only this test's calls: the local database may hold others.
    const mine = { find: () => sessions.find({ organizationId: ORG, status: 'active', lastPartAt: { $lt: new Date(Date.now() - CALL_DROPPED_AFTER_MS) } }) };
    const recovery = new CallRecoveryService(mine as never, calls, gateway as never);
    expect(await recovery.recoverDroppedCalls()).toBe(1);
    expect((await saved(dropped)).status).toBe('ended');
    expect((await saved(dropped)).endedAt).toEqual(long);
    expect((await saved(live)).status).toBe('active');
    expect((await saved(old)).status).toBe('active');
    expect(await saved(empty)).toMatchObject({ status: 'error', errorMessage: 'This call ended before any audio was saved.' });
    expect(reservations.release).toHaveBeenCalledWith(empty.creditRequestId);
  });

  describe('over the socket', () => {
    const socket = (user = { sub: USER, organizationId: ORG, roles: [] }) => {
      const heard: [string, Record<string, unknown>][] = [];
      return { id: `s${Math.random()}`, data: { user } as Record<string, unknown>, heard, emit: (e: string, b: Record<string, unknown>) => heard.push([e, b]), join: jest.fn() };
    };
    let gateway: CallCopilotGateway;
    const prepare = jest.fn();
    beforeEach(() => {
      gateway = new CallCopilotGateway(calls, {} as never, { socketAccess: async () => ({ refusal: null }) } as never, { prepare } as never);
      gateway.server = { to: () => ({ emit: jest.fn() }) } as never;
    });
    const part = (sessionId: string | undefined, n: number) => ({ sessionId, sequence: n, audio: audio(n), mimeType: 'audio/webm', languageCode: 'en' });

    it('reconnecting picks the same call up, hears what is saved, and re-sends the rest', async () => {
      const first = socket();
      await gateway.onStart(first as never, {});
      const sessionId = first.heard.find(([e]) => e === 'call:started')![1].sessionId as string;
      expect(await gateway.onAudioSegment(first as never, part(sessionId, 0))).toEqual({ ok: true, sequence: 0 });
      gateway.handleDisconnect(first as never);

      const back = socket();
      expect(await gateway.onResume(back as never, { sessionId })).toMatchObject({ ok: true, status: 'active', received: [0], lines: [{ sequence: 0, text: 'words 0' }] });
      expect(await gateway.onAudioSegment(back as never, part(sessionId, 0))).toMatchObject({ ok: true, duplicate: true });
      expect(await gateway.onAudioSegment(back as never, part(sessionId, 1))).toMatchObject({ ok: true });
      await gateway.onEnd(back as never, { sessionId, lastSequence: 1 });
      expect(back.heard.find(([e]) => e === 'call:summary')![1]).toMatchObject({ sessionId, headline: 'A good call', missingParts: 0 });

      // "End" again, its first answer lost: the summary is sent again, nothing is redone.
      const later = socket();
      await gateway.onEnd(later as never, { sessionId });
      expect(later.heard.map(([e]) => e)).toContain('call:summary');
      expect(posted.filter((p) => p.url.endsWith('/summarize'))).toHaveLength(1);
      expect(await gateway.onAudioSegment(later as never, part(sessionId, 2))).toMatchObject({ ok: false, final: true });
    });

    it('nobody else can pick up or add to the call', async () => {
      const session = await start();
      for (const user of [{ sub: 'someone-else', organizationId: ORG, roles: [] }, { sub: USER, organizationId: OTHER, roles: [] }]) {
        const stranger = socket(user);
        expect(await gateway.onResume(stranger as never, { sessionId: session._id.toString() })).toMatchObject({ ok: false });
        expect(await gateway.onAudioSegment(stranger as never, part(session._id.toString(), 0))).toMatchObject({ ok: false, final: true });
      }
      expect(numbers(await saved(session))).toEqual([]);
    });

    it('says why a call can’t start', async () => {
      const client = socket();
      await gateway.onStart(client as never, { dealId: new Types.ObjectId().toString() });
      expect(client.heard).toEqual([['call:error', { message: expect.stringContaining('could not be found in your business') }]]);
    });
  });

  describe('credits', () => {
    it('with none left the call doesn’t start, and says so', async () => {
      reservations.reserve.mockRejectedValueOnce(new HttpException({ code: 'INSUFFICIENT_BALANCE', message: 'x' }, 402));
      await expect(start()).rejects.toBeInstanceOf(HttpException);
      expect(await sessions.findOne({ organizationId: ORG }).sort({ _id: -1 }).lean()).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('credits') });
    });

    it('with metering on, the review after the call is held and charged on its own', async () => {
      metering = true;
      const session = await start();
      await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en');
      await calls.endSession(session);
      await calls.generateCoaching(session, 'words 0');
      expect(reservations.metered).toHaveBeenCalledTimes(1);
      expect(posted.find((p) => p.url.endsWith('/evaluate'))!.token).toContain('"callCopilotUsage":{"executionId":"own-hold","billable":true}');
    });
  });

  describe('the customer on the call', () => {
    const add = async (collection: string, doc: Record<string, unknown>) => {
      const _id = new Types.ObjectId();
      await connection.collection(collection).insertOne({ _id, organizationId: ORG, createdAt: new Date(), ...doc });
      return _id.toString();
    };
    const blobOf = async (dealId?: string, contactId?: string) => (await saved(await calls.startSession(ORG, USER, dealId, contactId, 'Acme Trading'))).contextBlob!;

    it('two customers with nearly the same name are never mixed up', async () => {
      const make = async (name: string, email: string, amount: number, owner = ORG) => {
        const accountId = await add('crm_accounts', { name, organizationId: owner });
        const contactId = await add('crm_contacts', { name: 'Sam Lee', email, organizationId: owner });
        const dealId = await add('crm_deals', { name: `${name} mugs`, contactId, accountId, stageId: 'Proposal', dealStatus: 'open', monetaryValue: amount, organizationId: owner });
        await add('crm_quotes', { dealId, quoteNumber: `Q-${amount}`, quoteAmount: amount, currency: 'AUD', quoteStatus: 'sent', organizationId: owner });
        await add('crm_notes', { dealId, contactId, body: `Note about ${amount}`, organizationId: owner });
        await add('email_intelligence_items', { userId: USER, externalMessageId: `${email}-${owner}`, mailboxEmail: 'me@x.test', fromAddress: email, subject: `Order ${amount}`, bodyPreview: 'Hi', receivedAt: new Date(), organizationId: owner });
        return { dealId, contactId };
      };
      const one = await make('Acme Trading', 'sam@acme-trading.test', 1111);
      const two = await make('Acme Trading Co', 'sam@acme-trading-co.test', 2222);
      const foreign = await make('Acme Trading', 'sam@acme-trading.test', 3333, OTHER);

      const blob = await blobOf(one.dealId);
      for (const fact of ['Acme Trading mugs', 'Sam Lee', 'sam@acme-trading.test', 'Stage: Proposal', 'Q-1111', 'Note about 1111', 'Order 1111', 'Price list']) expect(blob).toContain(fact);
      for (const other of ['2222', '3333', 'Acme Trading Co', 'acme-trading-co.test']) expect(blob).not.toContain(other);
      expect(await blobOf(undefined, two.contactId)).toContain('Note about 2222');
      // Knowledge is looked up by what is sold, never by the customer's name.
      expect(posted.filter((p) => p.url.endsWith('/context')).every((p) => p.body.source === 'business_knowledge' && !String(p.body.query).includes('Acme'))).toBe(true);

      const before = await sessions.countDocuments({ organizationId: ORG });
      await expect(blobOf(foreign.dealId)).rejects.toThrow('could not be found in your business');
      await expect(blobOf(one.dealId, two.contactId)).rejects.toThrow('doesn’t belong to the selected deal');
      await expect(blobOf('not-an-id')).rejects.toThrow('could not be found');
      expect(await sessions.countDocuments({ organizationId: ORG })).toBe(before);
    });

    it('with nobody picked, no customer’s details are used', async () => {
      const blob = await blobOf();
      expect(blob).toContain('No customer was selected');
      expect(blob).not.toContain('Acme');
    });

    it('a phone recording whose deal is gone is processed without a customer, and says why', async () => {
      const session = await sessions.create({ organizationId: ORG, userId: USER, dealId: new Types.ObjectId().toString(), status: 'processing', source: 'upload', creditRequestId: `up-${Date.now()}` });
      await calls.loadContext(session);
      expect(await saved(session)).toMatchObject({ contextError: expect.stringContaining('could not be found'), contextBlob: expect.stringContaining('No customer was selected') });
    });
  });

  it('knows which parts are missing', () => {
    expect(missingParts({ transcript: [{ sequence: 1 }, { sequence: 3 }] } as never)).toEqual([0, 2]);
    expect(missingParts({ transcript: [] } as never, 1)).toEqual([0, 1]);
    expect(missingParts({ transcript: [] } as never)).toEqual([]);
  });

  it('a transcription outage never reads as silence', async () => {
    http.post.mockImplementation((url: string) => (url.endsWith('/transcribe') ? throwError(() => new Error('refused')) : of({ data: { contextBlob: '' } })));
    const session = await start();
    expect(await calls.appendAudioSegment(session, 0, audio(0), 'audio/webm', 'en')).toEqual({ transcript: '', transcribeFailed: true });
  });
});
