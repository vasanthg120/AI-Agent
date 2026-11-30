import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { of, throwError } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CALL_DISCUSSIONS, CallDiscussionService, discussionReport, starterQuestions } from './call-discussion.service';

// "Ask Haive about this call": what is sent with each question (the call's own
// transcript lines, the saved report, earlier scores, the conversation so far),
// one thread per person per call, and billing that is settled only for an
// answer (released when python-agent fails). python-agent is stood in.

const V2 = {
  version: 2,
  assessable: true,
  score: 42,
  band: 'needs_improvement',
  bandLabel: 'Needs improvement',
  coverage: 90,
  categories: [{ key: 'objection_handling', label: 'Objection Handling', weight: 15, assessable: true, score: 3, rationale: 'Price objection left unanswered.', evidence: [{ lineId: 'L4', quote: 'too expensive', judgement: 'negative' }] }],
  analysis: {
    objections: [{ objection: 'Too expensive', handling: 'not_handled', how: 'Moved on', lineId: 'L4', at: 22 }],
    buyingSignals: [{ signal: 'Event on the 14th', actedOn: false, lineId: 'L2' }],
    customerQuestions: [],
  },
  challenge: { missedOpportunities: [{ kind: 'unhandled_objection', text: 'Price', betterApproach: 'Explain bulk value', evidence: { quote: 'too expensive' } }], seriousConcerns: [] },
  conclusion: { verdict: 'Lost the price conversation.', strengths: [{ text: 'Friendly opening' }], weaknesses: [], nextActions: [] },
};

describe('discussionReport and starterQuestions', () => {
  it('sends the report’s marks, reasons and findings, with the score out of 10', () => {
    const r = discussionReport({ overallScore: 4.2, evaluation: V2 }) as Record<string, any>;
    expect(r.scoreOutOf10).toBe(4.2);
    expect(r.categories[0]).toMatchObject({ category: 'Objection Handling', markOutOf10: 3, reason: 'Price objection left unanswered.' });
    expect(r.objections[0]).toMatchObject({ objection: 'Too expensive', handling: 'not_handled' });
    expect(r.verdict).toBe('Lost the price conversation.');
  });

  it('falls back to the older AI Coach fields for a call reviewed before Call Intelligence', () => {
    const r = discussionReport({ overallScore: 6.5, categoryScores: [{ category: 'Rapport', score: 7, rationale: 'Warm' }], whatToImprove: ['Ask for the order'] }) as Record<string, any>;
    expect(r).toMatchObject({ scoreOutOf10: 6.5, whatToImprove: ['Ask for the order'] });
    expect(r.categories[0]).toEqual({ category: 'Rapport', markOutOf10: 7, reason: 'Warm' });
  });

  it('offers questions from what the report found', () => {
    expect(starterQuestions({ overallScore: 4.2, evaluation: V2 }, 'Priya').slice(0, 2)).toEqual([
      'Why did Priya get 4.2/10?',
      'How should the objection have been handled? Give me the exact words.',
    ]);
  });
});

describe('CallDiscussionService (real Mongo)', () => {
  let connection: Connection;
  let service: CallDiscussionService;
  const org = new Types.ObjectId().toString();
  const owner = new Types.ObjectId().toString();
  const manager = new Types.ObjectId().toString();
  const sessionId = new Types.ObjectId();
  const as = (id: string) => ({ sub: id, organizationId: org, roles: ['owner'], email: 'm@example.com' }) as JwtPayload;
  const post = jest.fn();
  const reservations = { resolveTenantKey: jest.fn(() => 'tenant'), reserve: jest.fn(async () => undefined), settle: jest.fn(async () => undefined), release: jest.fn(async () => undefined) };
  const session = {
    _id: sessionId,
    organizationId: org,
    userId: owner,
    source: 'upload',
    originalFilename: 'call.mp3',
    headline: 'Polo shirts for an event',
    createdAt: new Date('2026-11-27T10:00:00Z'),
    overallScore: 4.2,
    evaluation: V2,
    transcript: [
      { sequence: 0, text: 'We need 200 polo shirts for the 14th.', speaker: '1', startSeconds: 6 },
      { sequence: 1, text: "That's too expensive.", speaker: '1', startSeconds: 22 },
    ],
  };
  const reply = { answer: 'The price objection at 00:22 was not handled.', citations: [{ lineId: 'L2', quote: 'too expensive', at: 22, speaker: 'Speaker 2' }], followUps: ['What should she have said?'], warnings: [], grounded: 'both' };

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    service = new CallDiscussionService(
      connection,
      { post } as never,
      { sign: () => 'token' } as never,
      { get: () => 'http://python' } as never,
      reservations as never,
      { describeOwner: async () => ({ ownerName: 'Priya', businessName: 'Spec' }) } as never,
    );
    await service.onModuleInit();
    await connection.collection('call_sessions').insertOne({ organizationId: org, userId: owner, overallScore: 6.5, headline: 'Earlier call', createdAt: new Date('2026-11-20T10:00:00Z') });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    await connection.collection(CALL_DISCUSSIONS).deleteMany({ sessionId: sessionId.toString() });
  });
  afterAll(async () => {
    await connection.collection(CALL_DISCUSSIONS).deleteMany({ sessionId: sessionId.toString() });
    await connection.collection('call_sessions').deleteMany({ organizationId: org });
    await connection.close();
  });

  it('sends the numbered transcript, the report, earlier scores and the conversation, and keeps the thread', async () => {
    post.mockReturnValue(of({ data: reply }));
    await service.ask(as(manager), session as never, 'What went wrong?');
    post.mockReturnValue(of({ data: { ...reply, answer: 'Acknowledge the price, then explain the bulk value.' } }));
    const thread = await service.ask(as(manager), session as never, 'How could she have handled it better?');

    const body = post.mock.calls[1][1];
    expect(post.mock.calls[1][0]).toBe('http://python/call-copilot/discuss');
    expect(body.lines).toEqual([
      { id: 'L1', at: 6, speaker: '1', text: 'We need 200 polo shirts for the 14th.' },
      { id: 'L2', at: 22, speaker: '1', text: "That's too expensive." },
    ]);
    expect(body.report.scoreOutOf10).toBe(4.2);
    expect(body.previous).toEqual([{ date: '2026-11-20', score: 6.5, headline: 'Earlier call' }]);
    expect(body.history).toEqual([
      { role: 'user', text: 'What went wrong?' },
      { role: 'assistant', text: 'The price objection at 00:22 was not handled.' },
    ]);
    expect(body.meta).toMatchObject({ category: 'upload', employeeName: 'Priya', speakersSeparated: false });
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(thread.messages[1].citations?.[0]).toMatchObject({ lineId: 'L2', at: 22 });
    expect(reservations.reserve).toHaveBeenCalledWith('tenant', manager, expect.any(String), 'call-discussion');
    expect(reservations.settle).toHaveBeenCalledTimes(2);
  });

  it('keeps each person’s conversation about the same call apart', async () => {
    post.mockReturnValue(of({ data: reply }));
    await service.ask(as(manager), session as never, 'What went wrong?');
    expect((await service.thread(as(owner), session as never)).messages).toEqual([]);
    expect((await service.thread(as(manager), session as never)).messages).toHaveLength(2);
  });

  it('releases the credit hold and says so plainly when python-agent fails', async () => {
    post.mockReturnValue(throwError(() => Object.assign(new Error('timeout'), { response: { status: 502, data: { detail: 'x' } } })));
    await expect(service.ask(as(manager), session as never, 'Why?')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(reservations.release).toHaveBeenCalledTimes(1);
    expect(reservations.settle).not.toHaveBeenCalled();
    expect((await service.thread(as(manager), session as never)).messages).toEqual([]);
  });

  it('refuses a call with no transcript before spending anything', async () => {
    await expect(service.ask(as(manager), { ...session, transcript: [] } as never, 'Why?')).rejects.toBeInstanceOf(BadRequestException);
    expect(reservations.reserve).not.toHaveBeenCalled();
  });

  it('starts over when asked', async () => {
    post.mockReturnValue(of({ data: reply }));
    await service.ask(as(manager), session as never, 'What went wrong?');
    expect((await service.clear(as(manager), session as never)).messages).toEqual([]);
  });
});
