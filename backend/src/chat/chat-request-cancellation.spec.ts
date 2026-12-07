import { PassThrough } from 'stream';
import { of } from 'rxjs';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { toStreamEvent } from './stream-events';

// Phase 8.3: request-specific Stop. python-agent names each turn in its first
// frame (request_started); the gateway relays it as 'requestStarted', records
// the turn against the socket that started it, and forwards a cancel that
// names it only when that socket, user, organization and conversation match.
// Real ChatService and ChatGateway over faked HTTP, database and sockets.

const REQ_A = '11111111-1111-4111-8111-111111111111';
const REQ_B = '22222222-2222-4222-8222-222222222222';
const sse = (frame: unknown) => `data: ${JSON.stringify(frame)}\n\n`;
const flush = () => new Promise((resolve) => setImmediate(resolve));

interface Turn {
  stream: PassThrough;
  conversation: { _id: { toString: () => string }; messages: any[]; userId: string; organizationId: string; save: jest.Mock };
}

function harness() {
  const turns: Turn[] = [];
  const cancels: Record<string, unknown>[] = [];
  let cancelAnswer = true;
  let conversationCounter = 0;
  const conversations = new Map<string, Turn['conversation']>();

  const makeConversation = (id: string) => {
    const conversation = {
      _id: { toString: () => id },
      userId: 'user-1',
      organizationId: 'org-1',
      agentId: undefined,
      messages: [] as any[],
      save: jest.fn().mockResolvedValue(undefined),
    };
    conversations.set(id, conversation);
    return conversation;
  };

  const post = jest.fn((url: string, body: Record<string, unknown>) => {
    if (url.endsWith('/chat/stream/cancel')) {
      cancels.push(body);
      return of({ data: { cancelled: cancelAnswer } });
    }
    const stream = new PassThrough();
    const conversation = conversations.get(String(body.conversation_id))!;
    turns.push({ stream, conversation });
    return of({ data: stream });
  });

  const model = {
    create: jest.fn(async () => makeConversation(`conv-${++conversationCounter}`)),
    findOne: jest.fn(async (q: { _id: string }) => conversations.get(q._id) ?? null),
  };
  const service = new ChatService(
    model as any,
    {} as any,
    { post } as any,
    { get: () => 'http://agent.invalid' } as any,
    { del: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any,
    { attach: jest.fn().mockResolvedValue([]) } as any,
  );
  const gateway = new ChatGateway(service, {} as any, { socketAccess: jest.fn().mockResolvedValue({}) } as any, { describe: jest.fn().mockResolvedValue(undefined) } as any);

  const socket = (sub = 'user-1', organizationId = 'org-1') => {
    const emitted: [string, any][] = [];
    const client = { data: { user: { sub, organizationId, roles: ['user'] }, token: `jwt-${sub}` }, emit: (e: string, p: unknown) => emitted.push([e, p]) };
    return { client: client as any, emitted };
  };

  return {
    turns,
    cancels,
    post,
    gateway,
    socket,
    makeConversation,
    answerCancelWith: (value: boolean) => (cancelAnswer = value),
  };
}

/** Starts a turn on `client` and waits until python-agent's stream is open. */
async function startTurn(h: ReturnType<typeof harness>, client: any, conversationId?: string) {
  const before = h.turns.length;
  const done = h.gateway.onMessage(client, { message: 'hello', ...(conversationId ? { conversationId } : {}) });
  for (let i = 0; i < 20 && h.turns.length === before; i++) await flush();
  return { turn: h.turns[h.turns.length - 1], done };
}

describe('request_started frame', () => {
  it('is relayed with a safe id only', () => {
    expect(toStreamEvent({ type: 'request_started', request_id: REQ_A })).toEqual({ type: 'request_started', request_id: REQ_A });
    expect(toStreamEvent({ type: 'request_started', request_id: '{"$ne":null}' })).toBeNull();
    expect(toStreamEvent({ type: 'request_started', request_id: { $ne: null } })).toBeNull();
    expect(toStreamEvent({ type: 'request_started' })).toBeNull();
    // Nothing else from the frame is passed on.
    expect(toStreamEvent({ type: 'request_started', request_id: REQ_A, secret: 'x' })).toEqual({ type: 'request_started', request_id: REQ_A });
  });

  it('reaches the page as requestStarted before any text, naming its conversation', async () => {
    const h = harness();
    const { client, emitted } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.end(sse({ type: 'request_started', request_id: REQ_A }) + sse({ type: 'delta', text: 'Hi' }) + sse({ type: 'done', reply: 'Hi', request_id: REQ_A }));
    await done;
    const names = emitted.map(([e]) => e);
    expect(names).toEqual(['typing', 'conversationId', 'requestStarted', 'chunk', 'typing', 'message']);
    expect(emitted[2][1]).toEqual({ conversationId: 'conv-1', requestId: REQ_A });
  });

  it('a malformed or repeated one is ignored', async () => {
    const h = harness();
    const { client, emitted } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.end(
      sse({ type: 'request_started', request_id: 'bad id!' }) +
        sse({ type: 'request_started', request_id: REQ_A }) +
        sse({ type: 'request_started', request_id: REQ_B }) +
        sse({ type: 'done', reply: 'ok', request_id: REQ_A }),
    );
    await done;
    expect(emitted.filter(([e]) => e === 'requestStarted')).toEqual([['requestStarted', { conversationId: 'conv-1', requestId: REQ_A }]]);
  });

  it('an older python-agent without it still works: no requestStarted, legacy Stop only', async () => {
    const h = harness();
    const { client, emitted } = h.socket();
    const { turn, done } = await startTurn(h, client);
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1' })).toEqual({ cancelled: true });
    turn.stream.end(sse({ type: 'done', reply: 'ok' }));
    await done;
    expect(emitted.some(([e]) => e === 'requestStarted')).toBe(false);
    expect(h.cancels).toEqual([{ conversation_id: 'conv-1' }]);
  });
});

describe('request-specific cancel', () => {
  it('cancels request A while request B (same socket, another conversation) continues', async () => {
    const h = harness();
    const { client, emitted } = h.socket();
    const a = await startTurn(h, client);
    const b = await startTurn(h, client);
    a.turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    b.turn.stream.write(sse({ type: 'request_started', request_id: REQ_B }));
    await flush();

    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: true });
    expect(h.cancels).toEqual([{ conversation_id: 'conv-1', request_id: REQ_A }]);

    a.turn.stream.end(sse({ type: 'done', reply: 'partial', request_id: REQ_A, cancelled: true }));
    await a.done;
    b.turn.stream.write(sse({ type: 'delta', text: 'still going' }));
    b.turn.stream.end(sse({ type: 'done', reply: 'B finished', request_id: REQ_B }));
    await b.done;

    const replies = emitted.filter(([e]) => e === 'message').map(([, p]) => p);
    expect(replies).toEqual([
      { conversationId: 'conv-1', reply: 'partial', toolsUsed: [], suggestions: [], requestId: REQ_A, cancelled: true },
      { conversationId: 'conv-2', reply: 'B finished', toolsUsed: [], suggestions: [], requestId: REQ_B },
    ]);
    // Persisted: A is marked stopped, B is not.
    const savedA = a.turn.conversation.messages.find((m) => m.role === 'assistant');
    const savedB = b.turn.conversation.messages.find((m) => m.role === 'assistant');
    expect(savedA).toMatchObject({ requestId: REQ_A, cancelled: true, content: 'partial' });
    expect(savedB).toMatchObject({ requestId: REQ_B });
    expect(savedB).not.toHaveProperty('cancelled');
  });

  it('two tabs in the same conversation: each tab can stop only its own request', async () => {
    const h = harness();
    h.makeConversation('conv-x');
    const tab1 = h.socket();
    const tab2 = h.socket();
    const a = await startTurn(h, tab1.client, 'conv-x');
    const b = await startTurn(h, tab2.client, 'conv-x');
    a.turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    b.turn.stream.write(sse({ type: 'request_started', request_id: REQ_B }));
    await flush();

    // Tab 2 naming tab 1's request is refused without reaching python-agent.
    expect(await h.gateway.onCancel(tab2.client, { conversationId: 'conv-x', requestId: REQ_A })).toEqual({ cancelled: false });
    expect(h.cancels).toEqual([]);
    expect(await h.gateway.onCancel(tab2.client, { conversationId: 'conv-x', requestId: REQ_B })).toEqual({ cancelled: true });
    expect(h.cancels).toEqual([{ conversation_id: 'conv-x', request_id: REQ_B }]);

    a.turn.stream.end(sse({ type: 'done', reply: 'A', request_id: REQ_A }));
    b.turn.stream.end(sse({ type: 'done', reply: 'B', request_id: REQ_B, cancelled: true }));
    await Promise.all([a.done, b.done]);
  });

  it('refuses another user or organization, even with the right ids', async () => {
    const h = harness();
    const owner = h.socket();
    const { turn, done } = await startTurn(h, owner.client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();

    const otherUser = h.socket('user-2', 'org-1');
    const otherOrg = h.socket('user-1', 'org-2');
    expect(await h.gateway.onCancel(otherUser.client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    expect(await h.gateway.onCancel(otherOrg.client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });

    // The same socket whose token now names another organization (e.g. a switched session) is refused too.
    owner.client.data.user = { ...owner.client.data.user, organizationId: 'org-2' };
    expect(await h.gateway.onCancel(owner.client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    expect(h.cancels).toEqual([]);

    turn.stream.end(sse({ type: 'done', reply: 'ok', request_id: REQ_A }));
    await done;
  });

  it('refuses a request id named under the wrong conversation, an unknown id or a malformed one, without widening', async () => {
    const h = harness();
    const { client } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();

    for (const body of [
      { conversationId: 'conv-9', requestId: REQ_A },
      { conversationId: 'conv-1', requestId: REQ_B },
      { conversationId: 'conv-1', requestId: { $ne: null } },
      { conversationId: 'conv-1', requestId: '{"$ne":null}' },
      { conversationId: 'conv-1', requestId: '' },
      { conversationId: { $ne: null }, requestId: REQ_A },
    ]) {
      expect(await h.gateway.onCancel(client, body as any)).toEqual({ cancelled: false });
    }
    expect(await h.gateway.onCancel(client, null as any)).toEqual({ cancelled: false });
    expect(h.cancels).toEqual([]); // nothing reached python-agent, and no conversation-wide fallback

    turn.stream.end(sse({ type: 'done', reply: 'ok', request_id: REQ_A }));
    await done;
  });

  it('repeated Stop clicks are forwarded as the same targeted cancel; python-agent decides', async () => {
    const h = harness();
    const { client } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();
    await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A });
    await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A });
    expect(h.cancels).toEqual([
      { conversation_id: 'conv-1', request_id: REQ_A },
      { conversation_id: 'conv-1', request_id: REQ_A },
    ]);
    turn.stream.end(sse({ type: 'done', reply: 'ok', request_id: REQ_A, cancelled: true }));
    await done;
  });

  it('an already completed or failed request can no longer be stopped', async () => {
    const h = harness();
    const { client } = h.socket();
    const ok = await startTurn(h, client);
    ok.turn.stream.end(sse({ type: 'request_started', request_id: REQ_A }) + sse({ type: 'done', reply: 'ok', request_id: REQ_A }));
    await ok.done;
    const failed = await startTurn(h, client);
    failed.turn.stream.end(sse({ type: 'request_started', request_id: REQ_B }) + sse({ type: 'error', message: 'boom', request_id: REQ_B }));
    await failed.done;

    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-2', requestId: REQ_B })).toEqual({ cancelled: false });
    expect(h.cancels).toEqual([]);
    expect(client.data.activeTurns.size).toBe(0);
    // The failed reply is still linked to its execution.
    expect(failed.turn.conversation.messages.find((m) => m.role === 'assistant')).toMatchObject({ requestId: REQ_B, content: 'boom' });
  });

  it('a stream that breaks mid-turn also forgets the request', async () => {
    const h = harness();
    const { client } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();
    expect(client.data.activeTurns.has(REQ_A)).toBe(true);
    turn.stream.destroy(new Error('socket hang up'));
    await done;
    expect(client.data.activeTurns.size).toBe(0);
  });

  it('reports python-agent saying nothing was running, and survives python-agent being down', async () => {
    const h = harness();
    const { client } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();
    h.answerCancelWith(false);
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    h.post.mockImplementationOnce(() => {
      throw new Error('ECONNREFUSED');
    });
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1', requestId: REQ_A })).toEqual({ cancelled: false });
    turn.stream.end(sse({ type: 'done', reply: 'ok', request_id: REQ_A }));
    await done;
  });
});

describe('legacy Stop (no request id)', () => {
  it('is forwarded exactly as before: conversation only', async () => {
    const h = harness();
    const { client } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.write(sse({ type: 'request_started', request_id: REQ_A }));
    await flush();
    expect(await h.gateway.onCancel(client, { conversationId: 'conv-1' })).toEqual({ cancelled: true });
    expect(h.cancels).toEqual([{ conversation_id: 'conv-1' }]);
    turn.stream.end(sse({ type: 'done', reply: 'ok', request_id: REQ_A, cancelled: true }));
    await done;
  });

  it('a reply nobody stopped is saved exactly as in Phase 8.2: no cancelled key', async () => {
    const h = harness();
    const { client, emitted } = h.socket();
    const { turn, done } = await startTurn(h, client);
    turn.stream.end(sse({ type: 'request_started', request_id: REQ_A }) + sse({ type: 'done', reply: 'ok', request_id: REQ_A, cancelled: 'yes' }));
    await done;
    const saved = turn.conversation.messages.find((m) => m.role === 'assistant');
    expect(saved).not.toHaveProperty('cancelled'); // only a literal true counts
    expect(emitted.find(([e]) => e === 'message')![1]).not.toHaveProperty('cancelled');
  });
});
