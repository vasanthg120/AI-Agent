import { NotFoundException } from '@nestjs/common';
import { getConnectionToken, getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model, Types } from 'mongoose';
import { Readable } from 'stream';
import { of } from 'rxjs';
import { ChatExecutionHistoryService, HISTORY_INDEX_NAME } from './chat-execution-history.service';
import { ChatService } from './chat.service';
import { Conversation, ConversationDocument, ConversationSchema } from './schemas/conversation.schema';

// Phase 8.2: request-id correlation and the execution history endpoint against a
// REAL MongoDB (Phase 8.1 only had an in-memory fake).
//
// Safety: runs only when CHAT_HISTORY_TEST_MONGO_URI is set, never from .env's
// MONGO_URI. The database name must start with "chat_it_" and the database must
// be empty when the suite starts; it is dropped at the end. Point it at a
// throwaway mongod, e.g. mongodb://127.0.0.1:27991/chat_it_<anything>.

const URI = process.env.CHAT_HISTORY_TEST_MONGO_URI;
const describeReal = URI ? describe : describe.skip;

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const USER = 'user-1';
const OTHER_USER = 'user-2';
const T0 = new Date('2026-12-01T10:00:00.000Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Doc = Record<string, any>;

function task(id: string, parent: string | null, extra: Doc = {}): Doc {
  return {
    taskId: id, parentTaskId: parent, agentRole: `Agent ${id}`, dependencies: [], status: 'done', failureReason: null,
    retryCount: 0, startedAt: at(1), completedAt: at(4),
    task: 'SECRET TASK TEXT', result: 'SECRET RESULT', costUsd: 1.5,
    ...extra,
  };
}

function record(requestId: string, conversationId: string, extra: Doc = {}): Doc {
  return {
    requestId, organizationId: ORG_A, userId: USER, conversationId, status: 'completed',
    startedAt: at(0), completedAt: at(10), durationMs: 10000, budget: { spentCostUsd: 3 }, calls: [{ costUsd: 1 }],
    tasks: [task(`root-${requestId}`, null), task(`dyn-${requestId}-a`, `root-${requestId}`)],
    ...extra,
  };
}

const user = (sub = USER, organizationId: string | undefined = ORG_A) => ({ sub, organizationId, roles: ['user'] }) as any;

/** A python-agent /chat/stream reply that finishes after `delayMs`. */
function streamReply(reply: string, requestId: string | undefined, delayMs: number) {
  async function* frames() {
    yield Buffer.from(`data: ${JSON.stringify({ type: 'delta', text: reply })}\n\n`);
    await new Promise((r) => setTimeout(r, delayMs));
    yield Buffer.from(`data: ${JSON.stringify({ type: 'done', reply, tools_used: [], ...(requestId ? { request_id: requestId } : {}) })}\n\n`);
  }
  return of({ data: Readable.from(frames()) });
}

describeReal('Chat request correlation and execution history (real MongoDB)', () => {
  let connection: Connection;
  let conversations: Model<ConversationDocument>;
  let history: ChatExecutionHistoryService;
  let closeApp: () => Promise<void>;
  const executions = () => connection.collection('delegated_executions');

  function chatService(post: jest.Mock) {
    return new ChatService(
      conversations,
      {} as any,
      { post } as any,
      { get: () => 'http://agent.invalid' } as any,
      { get: jest.fn().mockResolvedValue(null), set: jest.fn(), del: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      { attach: jest.fn().mockResolvedValue([]) } as any,
    );
  }

  async function conversation(extra: Doc = {}) {
    return conversations.create({ userId: USER, organizationId: ORG_A, title: 't', messages: [], ...extra });
  }

  beforeAll(async () => {
    const dbName = new URL(URI!).pathname.replace(/^\//, '');
    if (!dbName.startsWith('chat_it_')) throw new Error('Refusing to run: the database name must start with "chat_it_".');
    const moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(URI!), MongooseModule.forFeature([{ name: Conversation.name, schema: ConversationSchema }])],
      providers: [ChatExecutionHistoryService],
    }).compile();
    connection = moduleRef.get(getConnectionToken());
    const existing = await connection.db!.listCollections().toArray();
    if (existing.length > 0) {
      await connection.close();
      throw new Error(`Refusing to run: database ${dbName} is not empty.`);
    }
    conversations = moduleRef.get(getModelToken(Conversation.name));
    await conversations.init();
    history = moduleRef.get(ChatExecutionHistoryService);
    await history.onModuleInit();
    closeApp = () => moduleRef.close();
  });

  afterAll(async () => {
    if (connection?.db) await connection.db.dropDatabase();
    await closeApp?.();
  });

  afterEach(async () => {
    await conversations.deleteMany({});
    await executions().deleteMany({});
  });

  // ---- Part 1/2: the request id on the reply ---------------------------------

  it('saves the python-agent request id on the assistant reply, and the history record has the same id', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    const service = chatService(jest.fn(() => streamReply('answer', uuid(1), 5)));
    const result = await service.sendMessageStreaming(USER, ORG_A, 'jwt', 'hello', id, () => undefined);
    await executions().insertOne(record(uuid(1), id));

    const raw = await connection.collection('conversations').findOne({ _id: conv._id });
    expect(raw!.messages).toHaveLength(2);
    expect(raw!.messages[0]).not.toHaveProperty('requestId');
    expect(raw!.messages[1]).toMatchObject({ role: 'assistant', content: 'answer', requestId: uuid(1) });
    expect(result.requestId).toBe(uuid(1));

    const page = await history.list(user(), id);
    expect(page.executions.map((e) => e.requestId)).toEqual([uuid(1)]);
    // What GET /chat/conversations/:id returns carries the same id.
    const loaded: any = await service.getConversation(USER, id);
    expect(loaded.messages[1].requestId).toBe(page.executions[0].requestId);
  });

  it('two overlapping requests in one conversation: both turns are kept and each reply has its own request id', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    // A starts first and finishes last; B starts second and finishes first.
    const post = jest
      .fn()
      .mockImplementationOnce(() => streamReply('reply A', uuid(10), 300))
      .mockImplementationOnce(() => streamReply('reply B', uuid(11), 20));
    const service = chatService(post);
    const a = service.sendMessageStreaming(USER, ORG_A, 'jwt', 'question A', id, () => undefined);
    await new Promise((r) => setTimeout(r, 30));
    const b = service.sendMessageStreaming(USER, ORG_A, 'jwt', 'question B', id, () => undefined);
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.requestId, rb.requestId]).toEqual([uuid(10), uuid(11)]);

    const raw = await connection.collection('conversations').findOne({ _id: conv._id });
    const replies = raw!.messages.filter((m: Doc) => m.role === 'assistant');
    // No turn lost to the concurrent save, and each id stays on its own reply.
    expect(raw!.messages).toHaveLength(4);
    expect(Object.fromEntries(replies.map((m: Doc) => [m.content, m.requestId]))).toEqual({ 'reply A': uuid(10), 'reply B': uuid(11) });
    expect(raw!.messages.filter((m: Doc) => m.role === 'user').map((m: Doc) => m.content).sort()).toEqual(['question A', 'question B']);

    // Their records overlap in time; the history returns both, each under its own id.
    await executions().insertMany([
      record(uuid(10), id, { startedAt: at(0), completedAt: at(20) }),
      record(uuid(11), id, { startedAt: at(1), completedAt: at(5) }),
    ]);
    const page = await history.list(user(), id);
    expect(page.executions.map((e) => [e.requestId, e.agents.map((g) => g.id)])).toEqual([
      [uuid(10), [`dyn-${uuid(10)}-a`]],
      [uuid(11), [`dyn-${uuid(11)}-a`]],
    ]);
  });

  it('Phase 8.3: A is stopped while B continues; after reload A reads as stopped, B does not, each with its own record', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    const stopped = (reply: string, requestId: string, delayMs: number) => {
      async function* frames() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'request_started', request_id: requestId })}\n\n`);
        await new Promise((r) => setTimeout(r, delayMs));
        yield Buffer.from(`data: ${JSON.stringify({ type: 'done', reply, tools_used: [], request_id: requestId, cancelled: true })}\n\n`);
      }
      return of({ data: Readable.from(frames()) });
    };
    const post = jest
      .fn()
      .mockImplementationOnce(() => stopped('partial A', uuid(20), 50))
      .mockImplementationOnce(() => streamReply('reply B', uuid(21), 200));
    const service = chatService(post);
    const startedA: unknown[] = [];
    const a = service.sendMessageStreaming(USER, ORG_A, 'jwt', 'question A', id, (e) => startedA.push(e));
    await new Promise((r) => setTimeout(r, 10));
    const b = service.sendMessageStreaming(USER, ORG_A, 'jwt', 'question B', id, () => undefined);
    const [ra, rb] = await Promise.all([a, b]);
    expect(startedA[0]).toEqual({ type: 'request_started', request_id: uuid(20) });
    expect(ra).toMatchObject({ requestId: uuid(20), cancelled: true });
    expect(rb).not.toHaveProperty('cancelled');

    const raw = await connection.collection('conversations').findOne({ _id: conv._id });
    expect(raw!.messages).toHaveLength(4);
    const byContent = Object.fromEntries(raw!.messages.filter((m: Doc) => m.role === 'assistant').map((m: Doc) => [m.content, m]));
    expect(byContent['partial A']).toMatchObject({ requestId: uuid(20), cancelled: true });
    expect(byContent['reply B']).toMatchObject({ requestId: uuid(21) });
    expect(byContent['reply B']).not.toHaveProperty('cancelled');
    expect(raw!.messages.filter((m: Doc) => m.role === 'user').every((m: Doc) => !('cancelled' in m))).toBe(true);

    // Reload: the conversation and both records, A's child cancelled before it ran.
    await executions().insertMany([
      record(uuid(20), id, {
        status: 'cancelled',
        tasks: [
          task(`root-${uuid(20)}`, null),
          task(`dyn-${uuid(20)}-a`, `root-${uuid(20)}`, { status: 'failed', failureReason: 'cancelled', startedAt: null, completedAt: null }),
        ],
      }),
      record(uuid(21), id),
    ]);
    const loaded: any = await service.getConversation(USER, id);
    expect(loaded.messages.find((m: Doc) => m.content === 'partial A')).toMatchObject({ requestId: uuid(20), cancelled: true });
    const page = await history.list(user(), id);
    const a20 = page.executions.find((e) => e.requestId === uuid(20))!;
    expect(a20.status).toBe('cancelled');
    expect(a20.agents.find((g) => g.id === `dyn-${uuid(20)}-a`)).toMatchObject({ status: 'failed', reason: 'cancelled', durationMs: null });
    expect(page.executions.find((e) => e.requestId === uuid(21))!.status).toBe('completed');
  });

  it('older replies stay exactly as stored: no request id is written to them when a new turn is saved', async () => {
    const conv = await connection.collection('conversations').insertOne({
      userId: USER, organizationId: ORG_A, title: 'legacy', pinned: false, favorite: false, archived: false,
      messages: [
        { role: 'user', content: 'old q', toolsUsed: [], createdAt: at(0) },
        { role: 'assistant', content: 'old a', toolsUsed: [], createdAt: at(1) },
      ],
    });
    const service = chatService(jest.fn(() => streamReply('new a', uuid(20), 1)));
    await service.sendMessageStreaming(USER, ORG_A, 'jwt', 'new q', conv.insertedId.toString(), () => undefined);
    const raw = await connection.collection('conversations').findOne({ _id: conv.insertedId });
    expect(raw!.messages.map((m: Doc) => m.requestId ?? null)).toEqual([null, null, null, uuid(20)]);
    expect(raw!.messages[1]).toEqual({ role: 'assistant', content: 'old a', toolsUsed: [], createdAt: at(1) });
  });

  it('a reply from a python-agent that sends no id is saved without one', async () => {
    const conv = await conversation();
    const service = chatService(jest.fn(() => streamReply('answer', undefined, 1)));
    await service.sendMessageStreaming(USER, ORG_A, 'jwt', 'hello', conv._id.toString(), () => undefined);
    const raw = await connection.collection('conversations').findOne({ _id: conv._id });
    expect(raw!.messages[1]).not.toHaveProperty('requestId');
  });

  // ---- Part 3: the history endpoint's query on real Mongo ---------------------

  it('authorized: returns the owner’s executions with nested agents and no sensitive fields', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    await executions().insertOne(
      record(uuid(30), id, {
        tasks: [
          task('root', null),
          task('dyn-a', 'root'),
          task('dyn-b', 'dyn-a', { startedAt: at(2), completedAt: at(3) }),
          task('dyn-c', 'dyn-b', { startedAt: at(2), completedAt: at(2.5) }),
        ],
      }),
    );
    const page = await history.list(user(), id);
    expect(page.executions[0].agents.map((a) => [a.id, a.parentId, a.durationMs])).toEqual([
      ['dyn-a', null, 3000],
      ['dyn-b', 'dyn-a', 1000],
      ['dyn-c', 'dyn-b', 500],
    ]);
    const body = JSON.stringify(page);
    for (const secret of ['SECRET', 'costUsd', 'spentCostUsd', 'calls', 'budget']) expect(body).not.toContain(secret);
  });

  it('unauthorized: another user, even with the conversation id, gets 404 and no data', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    await executions().insertOne(record(uuid(40), id));
    await expect(history.list(user(OTHER_USER), id)).rejects.toBeInstanceOf(NotFoundException);
    // Records the other user owns in that conversation id are not shown to the owner either.
    await executions().insertOne(record(uuid(41), id, { userId: OTHER_USER }));
    expect((await history.list(user(), id)).executions.map((e) => e.requestId)).toEqual([uuid(40)]);
  });

  it('different organization: 404 for a token from another organization; records from another organization are never returned', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    await executions().insertMany([record(uuid(50), id), record(uuid(51), id, { organizationId: ORG_B })]);
    await expect(history.list(user(USER, ORG_B), id)).rejects.toBeInstanceOf(NotFoundException);
    // A token with no organization at all (a default parameter would hide this case).
    await expect(history.list({ sub: USER, roles: ['user'] } as any, id)).rejects.toBeInstanceOf(NotFoundException);
    expect((await history.list(user(), id)).executions.map((e) => e.requestId)).toEqual([uuid(50)]);
  });

  it('multiple executions and pagination: oldest first within a page, cursor goes back in time, nothing repeated or lost', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    for (let i = 0; i < 7; i += 1) await executions().insertOne(record(uuid(100 + i), id, { startedAt: at(i * 10) }));
    await executions().insertOne(record(uuid(199), new Types.ObjectId().toString()));
    const seen: string[] = [];
    let before: string | undefined;
    const pages: string[][] = [];
    do {
      const page = await history.list(user(), id, 3, before);
      pages.push(page.executions.map((e) => e.requestId));
      seen.push(...page.executions.map((e) => e.requestId));
      before = page.nextCursor ?? undefined;
    } while (before);
    expect(pages).toEqual([
      [uuid(104), uuid(105), uuid(106)],
      [uuid(101), uuid(102), uuid(103)],
      [uuid(100)],
    ]);
    expect(new Set(seen).size).toBe(7);
  });

  it('missing timestamps and running executions: nothing is invented', async () => {
    const conv = await conversation();
    const id = conv._id.toString();
    await executions().insertOne(
      record(uuid(60), id, {
        status: 'running',
        startedAt: at(0),
        completedAt: null,
        tasks: [
          task('root', null),
          task('no-times', 'root', { startedAt: null, completedAt: null }),
          task('running', 'root', { status: 'running', completedAt: at(9) }),
          task('no-end', 'root', { completedAt: undefined }),
          task('bad-date', 'root', { startedAt: 'not a date' }),
        ],
      }),
    );
    const [item] = (await history.list(user(), id)).executions;
    expect(item.completedAt).toBeNull();
    expect(item.durationMs).toBeNull();
    const by = Object.fromEntries(item.agents.map((a) => [a.id, a]));
    expect(by['no-times']).toMatchObject({ startedAt: null, completedAt: null, durationMs: null });
    expect(by.running).toMatchObject({ status: 'pending', completedAt: null, durationMs: null });
    expect(by['no-end']).toMatchObject({ completedAt: null, durationMs: null });
    expect(by['bad-date']).toMatchObject({ startedAt: null, completedAt: null, durationMs: null });
  });

  it('operator-shaped ids are refused before reaching Mongo', async () => {
    await expect(history.list(user(), '{"$ne":null}' as any)).rejects.toThrow('Invalid conversation id');
    await expect(history.list(user(), new Types.ObjectId().toString(), 5, '{"$gt":""}')).rejects.toThrow('Invalid cursor');
  });

  // ---- Indexes and query plan --------------------------------------------------

  it('the history query uses the compound index instead of a collection scan', async () => {
    const indexes = await executions().indexes();
    expect(indexes.find((i) => i.name === HISTORY_INDEX_NAME)?.key).toEqual({ organizationId: 1, userId: 1, conversationId: 1, _id: -1 });
    // Idempotent: creating it again (another app start) is not an error.
    await expect(history.onModuleInit()).resolves.toBeUndefined();

    const conv = new Types.ObjectId().toString();
    await executions().insertMany(Array.from({ length: 50 }, (_, i) => record(uuid(300 + i), i % 2 ? conv : new Types.ObjectId().toString())));
    const plan: any = await executions()
      .find({ organizationId: ORG_A, userId: USER, conversationId: conv })
      .sort({ _id: -1 })
      .limit(11)
      .explain('executionStats');
    const stages = JSON.stringify(plan.queryPlanner.winningPlan);
    expect(stages).toContain('IXSCAN');
    expect(stages).toContain(HISTORY_INDEX_NAME);
    expect(stages).not.toContain('COLLSCAN');
    expect(stages).not.toContain('"SORT"');
    expect(plan.executionStats.totalDocsExamined).toBe(11);
    // eslint-disable-next-line no-console
    console.log(
      `[phase8.2 explain] index=${HISTORY_INDEX_NAME} docsExamined=${plan.executionStats.totalDocsExamined} keysExamined=${plan.executionStats.totalKeysExamined} returned=${plan.executionStats.nReturned}`,
    );
  });
});
