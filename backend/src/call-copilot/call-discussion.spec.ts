import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { of, throwError } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CALL_DISCUSSIONS, CallDiscussionService, starterQuestions } from './call-discussion.service';

// The AI Coach as a conversation about one call: what is sent with each
// question (the call's transcript lines, the ranked coaching brief, earlier
// calls BEFORE this one, what the conversation already covered), the opening
// coaching given once (asking again costs nothing), one thread per person per
// call, and billing settled only for an answer (released when python-agent
// fails). python-agent is stood in.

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

describe('starterQuestions', () => {
  it('offers the salesperson coaching questions about what the review found, not their score', () => {
    expect(starterQuestions({ overallScore: 4.2, evaluation: V2 }, 'Priya', true)).toEqual([
      'How should I have handled “Too expensive”?',
      'What did I do well?',
      'Practise it with me — you be the customer.',
      'Give me the complete review.',
      'Draft a follow-up email to the customer.',
    ]);
  });

  it('offers a manager questions about the salesperson, by name', () => {
    expect(starterQuestions({ overallScore: 4.2, evaluation: V2 }, 'Priya', false).slice(0, 3)).toEqual([
      'What should Priya work on first?',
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
    await connection.collection('call_sessions').insertMany([
      // call_sessions has a unique creditRequestId index: each test call needs its own.
      { organizationId: org, userId: owner, overallScore: 6.5, headline: 'Earlier call', createdAt: new Date('2026-11-20T10:00:00Z'), creditRequestId: `spec-${org}-1` },
      // Made after this call: not "previous performance" for it.
      { organizationId: org, userId: owner, overallScore: 9.1, headline: 'Later call', createdAt: new Date('2026-11-29T10:00:00Z'), creditRequestId: `spec-${org}-2` },
    ]);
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

  it('sends the transcript, the coaching brief, earlier calls, what is covered and the conversation, and keeps the thread', async () => {
    post.mockReturnValue(of({ data: { ...reply, intent: 'explain', insightIds: ['o1'], skills: ['objection_handling'], mentionsScore: true, spoken: 'The price objection cost the deal.' } }));
    await service.ask(as(manager), session as never, 'What went wrong?');
    post.mockReturnValue(of({ data: { ...reply, answer: 'Acknowledge the price, then explain the bulk value.', intent: 'improve' } }));
    const thread = await service.ask(as(manager), session as never, 'How could she have handled it better?', { byVoice: true });

    const body = post.mock.calls[1][1];
    expect(post.mock.calls[1][0]).toBe('http://python/call-copilot/discuss');
    expect(body.lines).toEqual([
      { id: 'L1', at: 6, speaker: '1', text: 'We need 200 polo shirts for the 14th.' },
      { id: 'L2', at: 22, speaker: '1', text: "That's too expensive." },
    ]);
    // The ranked brief, not the raw report.
    expect(body.report).toBeUndefined();
    expect(body.brief).toMatchObject({ scoreOutOf10: 4.2, assessable: true });
    expect(body.brief.insights[0]).toMatchObject({ id: 'o1', skill: 'objection_handling' });
    // Only calls made before this one — and one is too few to compare with.
    expect(body.longitudinal).toMatchObject({ reliable: false, earlierCalls: 1, earlierScores: [{ date: '2026-11-20', score: 6.5 }] });
    expect(body.state).toMatchObject({ covered: ['o1'], scoreSaid: true, roleplayActive: false, hasOpening: false });
    expect(body.history).toEqual([
      { role: 'user', text: 'What went wrong?' },
      { role: 'assistant', text: 'The price objection at 00:22 was not handled.', intent: 'explain' },
    ]);
    expect(body.byVoice).toBe(true);
    expect(body.asker).toEqual({ isSalesperson: false });
    expect(body.meta).toMatchObject({ category: 'upload', employeeName: 'Priya', speakersSeparated: false });
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(thread.messages[1]).toMatchObject({ spoken: 'The price objection cost the deal.', intent: 'explain', insightIds: ['o1'], skills: ['objection_handling'] });
    expect(thread.messages[2]).toMatchObject({ byVoice: true });
    expect(thread.messages[1].citations?.[0]).toMatchObject({ lineId: 'L2', at: 22 });
    expect(reservations.reserve).toHaveBeenCalledWith('tenant', manager, expect.any(String), 'call-discussion');
    expect(reservations.settle).toHaveBeenCalledTimes(2);
  });

  it('gives the opening coaching once: asking again replays it without another AI call', async () => {
    post.mockReturnValue(of({ data: { ...reply, answer: 'You opened warmly. Next time, handle the price objection before moving on.', intent: 'opening', insightIds: ['s1', 'o1'] } }));
    const first = await service.opening(as(owner), session as never, 'ta');
    expect(post.mock.calls[0][1]).toMatchObject({ mode: 'opening', language: 'ta', question: '', asker: { isSalesperson: true } });
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]).toMatchObject({ role: 'assistant', intent: 'opening' });
    expect(first.state).toEqual({ roleplayActive: false, hasOpening: true });

    const again = await service.opening(as(owner), session as never, 'ta');
    expect(post).toHaveBeenCalledTimes(1);
    expect(reservations.reserve).toHaveBeenCalledTimes(1);
    expect(again.messages).toHaveLength(1);
    expect(again.messages[0]).toMatchObject({ language: 'ta', format: 2 });
  });

  it('another language gets its own opening, written in that language; an older-format opening is written afresh', async () => {
    post.mockReturnValue(of({ data: { ...reply, answer: 'What you missed: …', intent: 'opening' } }));
    await service.opening(as(owner), session as never, 'en');
    const hindi = await service.opening(as(owner), session as never, 'hi');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).toMatchObject({ mode: 'opening', language: 'hi' });
    expect(hindi.messages.map((m) => m.language)).toEqual(['en', 'hi']);
    // English again: replayed, no third call.
    await service.opening(as(owner), session as never, 'en');
    expect(post).toHaveBeenCalledTimes(2);
    // An opening saved before the three-part format (no format) is not replayed.
    await connection.collection(CALL_DISCUSSIONS).updateOne({ sessionId: sessionId.toString(), userId: owner }, { $unset: { 'messages.$[].format': '' } });
    await service.opening(as(owner), session as never, 'en');
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('a question is answered in the language picked for the AI Coach', async () => {
    post.mockReturnValue(of({ data: reply }));
    await service.ask(as(owner), session as never, 'What went wrong?', { language: 'ta' });
    expect(post.mock.calls[0][1]).toMatchObject({ question: 'What went wrong?', language: 'ta' });
  });

  it('knows when a role-play is going on and sends it with the next line', async () => {
    post.mockReturnValue(of({ data: { ...reply, answer: 'Honestly, 650 each is a lot.', intent: 'roleplay', roleplay: 'start', awaitsReply: true } }));
    const thread = await service.ask(as(owner), session as never, 'Let’s role-play the price objection');
    expect(thread.state.roleplayActive).toBe(true);
    expect(thread.messages[1]).toMatchObject({ roleplay: 'start', awaitsReply: true });
    post.mockReturnValue(of({ data: { ...reply, answer: 'I understand.', intent: 'roleplay', roleplay: 'continue' } }));
    await service.ask(as(owner), session as never, 'We can do a bulk rate for 200.');
    expect(post.mock.calls[1][1].state.roleplayActive).toBe(true);
    expect(post.mock.calls[1][1].history[1]).toMatchObject({ roleplay: 'start' });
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
