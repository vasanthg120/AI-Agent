import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ChatContextService, cleanPageContext } from './chat-context.service';

// The page context of a question: the browser only names a record; what Haive
// is told about it is read here, and only from records the person may open.

describe('cleanPageContext', () => {
  it('keeps a known kind with an id, and nothing else', () => {
    expect(cleanPageContext({ kind: 'call', id: ' abc ', label: 'Call with ABC', extra: 1 })).toEqual({ kind: 'call', id: 'abc', label: 'Call with ABC' });
    expect(cleanPageContext({ kind: 'invoice', id: 'x' })).toBeUndefined();
    expect(cleanPageContext({ kind: 'call' })).toBeUndefined();
    expect(cleanPageContext('call:1')).toBeUndefined();
  });
});

describe('ChatContextService (real Mongo)', () => {
  let connection: Connection;
  let service: ChatContextService;
  const org = new Types.ObjectId().toString();
  const owner = new Types.ObjectId().toString();
  const stranger = new Types.ObjectId().toString();
  const callId = new Types.ObjectId();
  const insightId = new Types.ObjectId();
  const as = (id: string, roles: string[]) => ({ sub: id, organizationId: org, roles, email: 'x@example.com' }) as JwtPayload;
  const scopes = {
    canSee: async (c: JwtPayload, _o: string, userId: string) => c.sub === userId || c.roles.includes('owner'),
    describeOwner: async () => ({ ownerName: 'Priya', businessName: 'Spec' }),
    resolve: async (c: JwtPayload) => ({ team: c.roles.includes('owner'), businesses: [{ id: org, name: 'Spec', isCurrent: true, currency: 'INR', timeZone: 'Asia/Kolkata' }], selfId: c.sub }),
  };

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    service = new ChatContextService(connection, scopes as never);
    await connection.collection('call_sessions').insertOne({
      _id: callId,
      organizationId: org,
      userId: owner,
      headline: 'Polo shirts for an event',
      createdAt: new Date('2026-11-27T10:00:00Z'),
      overallScore: 4.2,
      source: 'upload',
      evaluation: { bandLabel: 'Needs improvement', conclusion: { verdict: 'Lost the price conversation.' }, analysis: { objections: [{ objection: 'Too expensive', handling: 'not_handled' }] } },
    });
    await connection.collection('ai_insights').insertOne({
      _id: insightId,
      organizationId: org,
      businessName: 'Spec',
      key: 'spec',
      status: 'open',
      priority: 'high',
      confidence: 0.8,
      title: 'ABC may need attention',
      whyItMatters: 'Quotation unanswered for 12 days.',
      evidence: [{ label: 'Quotation Q-1', value: '₹1,20,000' }],
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    });
  });
  afterAll(async () => {
    await connection.collection('call_sessions').deleteOne({ _id: callId });
    await connection.collection('ai_insights').deleteOne({ _id: insightId });
    await connection.close();
  });

  it('describes a call its viewer may open, with the report’s score and findings', async () => {
    const text = await service.describe(as(owner, ['user']), { kind: 'call', id: callId.toString() });
    expect(text).toContain('"Polo shirts for an event", Priya\'s recorded call');
    expect(text).toContain('Score: 4.2/10 (Needs improvement).');
    expect(text).toContain('Objections not fully handled: Too expensive.');
  });

  it('adds nothing for a call or finding the person may not open, or an id that is not one', async () => {
    expect(await service.describe(as(stranger, ['user']), { kind: 'call', id: callId.toString() })).toBeUndefined();
    expect(await service.describe(as(stranger, ['user']), { kind: 'insight', id: insightId.toString() })).toBeUndefined();
    expect(await service.describe(as(owner, ['owner']), { kind: 'call', id: 'not-an-id' })).toBeUndefined();
  });

  it('describes one of Haive’s findings, with its evidence, for someone who sees the whole business', async () => {
    const text = await service.describe(as(owner, ['owner']), { kind: 'insight', id: insightId.toString() });
    expect(text).toContain('ABC may need attention');
    expect(text).toContain('- Quotation Q-1: ₹1,20,000');
  });
});
