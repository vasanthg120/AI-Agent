import { Readable } from 'stream';
import { of, throwError } from 'rxjs';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { toStreamEvent } from './stream-events';

// Phase 2.9's streaming additions through the real ChatService and ChatGateway
// over a faked HTTP response, database and socket: no Mongo, no python-agent.

const sse = (frame: unknown) => `data: ${JSON.stringify(frame)}\n\n`;
const DONE = { type: 'done', reply: 'final answer', tools_used: [], suggestions: [] };
const BUDGET = {
  type: 'agent_budget', percent_used: 42, tokens_used: 12345, token_limit: 500000, input_tokens: 12000,
  output_tokens: 345, model_calls: 7, model_call_limit: 40, elapsed_ms: 72000, exceeded: false,
};

function harness(frames: unknown[] | Error) {
  const conversation = {
    _id: { toString: () => 'conv-1' },
    userId: 'user-1',
    organizationId: 'org-1',
    agentId: undefined,
    messages: [] as { role: string; content: string }[],
    save: jest.fn().mockResolvedValue(undefined),
  };
  const post = jest.fn((url: string) => {
    if (url.endsWith('/cancel')) return of({ data: {} });
    return frames instanceof Error ? throwError(() => frames) : of({ data: Readable.from(frames.map((f) => Buffer.from(sse(f)))) });
  });
  const model = { create: jest.fn().mockResolvedValue(conversation), findOne: jest.fn().mockResolvedValue(null) };
  const service = new ChatService(
    model as any, {} as any, { post } as any, { get: () => 'http://agent.invalid' } as any,
    { del: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { attach: jest.fn().mockResolvedValue([]) } as any,
  );
  const gateway = new ChatGateway(service, {} as any, { socketAccess: jest.fn().mockResolvedValue({}) } as any, { describe: jest.fn().mockResolvedValue(undefined) } as any);
  const emitted: [string, any][] = [];
  const client = {
    data: { user: { sub: 'user-1', organizationId: 'org-1', roles: ['user'] }, token: 'jwt' },
    emit: (event: string, payload: unknown) => emitted.push([event, payload]),
  };
  const send = () => gateway.onMessage(client as any, { message: 'hello' });
  return { send, emitted, client, gateway, post, conversation, model };
}

const activity = (emitted: [string, any][]) => emitted.filter(([e]) => e === 'agentActivity').map(([, p]) => p);

describe('budget and execution report events', () => {
  it('relays a budget update with the conversation id and nothing else added', async () => {
    const h = harness([BUDGET, DONE]);
    await h.send();
    expect(activity(h.emitted)).toEqual([{ conversationId: 'conv-1', ...BUDGET }]);
  });

  it('never relays money or unknown fields', () => {
    const relayed = toStreamEvent({ ...BUDGET, spentCostUsd: 1.2, cost_usd: 1.2, organizationId: 'org-2', calls: [] });
    expect(Object.keys(relayed!).sort()).toEqual(Object.keys(BUDGET).sort());
  });

  it('drops figures that are not non-negative whole numbers', () => {
    expect(toStreamEvent({ type: 'agent_budget', tokens_used: -1, model_calls: 1.5, token_limit: 'lots', percent_used: 900, exceeded: 'yes' }))
      .toEqual({ type: 'agent_budget', exceeded: false });
  });

  it('relays a final report rebuilt from safe fields, as `agents`', async () => {
    const entry = { agent: 'Sales', agent_id: 'dyn-abc', status: 'failed', reason: 'budget_exceeded', attempt: 1 };
    const h = harness([
      { type: 'agent_report', agents: [{ ...entry, result: 'PRIVATE', error: 'PRIVATE' }, { agent: 'bad', agent_id: '../x', status: 'done' }, null, 'junk'] },
      DONE,
    ]);
    await h.send();
    expect(activity(h.emitted)).toEqual([{ conversationId: 'conv-1', type: 'agent_report', agents: [entry] }]);
  });

  it('drops a report that is not a list', () => {
    expect(toStreamEvent({ type: 'agent_report', agents: 'PRIVATE' })).toBeNull();
  });

  it('passes on only the known failure reasons, and only for a failure', () => {
    const base = { type: 'agent_progress', agent: 'a', status: 'failed' };
    expect(toStreamEvent({ ...base, reason: 'budget_exceeded' })).toMatchObject({ reason: 'budget_exceeded' });
    expect(toStreamEvent({ ...base, reason: 'Error: password=hunter2' })).not.toHaveProperty('reason');
    expect(toStreamEvent({ ...base, status: 'running', reason: 'budget_exceeded' })).not.toHaveProperty('reason');
  });
});

describe('billing, errors, duplicates and cancellation', () => {
  const lastMessage = (h: ReturnType<typeof harness>) => h.conversation.messages.at(-1)!.content;

  it("shows a billing_error frame's own message", async () => {
    const h = harness([{ type: 'billing_error', code: 'INSUFFICIENT_BALANCE', message: 'Your Haive Credits are exhausted.' }]);
    await h.send();
    expect(lastMessage(h)).toBe('Your Haive Credits are exhausted.');
  });

  it('keeps the events already relayed when the stream then fails', async () => {
    const h = harness([BUDGET, { type: 'error', message: 'Something failed' }]);
    await h.send();
    expect(activity(h.emitted)).toHaveLength(1);
    expect(lastMessage(h)).toBe('Something failed');
  });

  it('calls the agent once, and saves one reply, when frames are duplicated', async () => {
    const h = harness([BUDGET, BUDGET, DONE, DONE, { type: 'error', message: 'late' }]);
    await h.send();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.conversation.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(lastMessage(h)).toBe('final answer');
    expect(h.emitted.filter(([e]) => e === 'message')).toHaveLength(1);
  });

  it('does not call the agent again after a timeout', async () => {
    const h = harness(new Error('timeout of 0ms exceeded'));
    await h.send();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(lastMessage(h)).toContain("couldn't reach the AI agent service");
  });

  it("forwards a cancel with the caller's own token, so python-agent scopes it to them", async () => {
    const h = harness([DONE]);
    await h.gateway.onCancel(h.client as any, { conversationId: 'conv-1' });
    expect(h.post).toHaveBeenCalledWith(
      'http://agent.invalid/chat/stream/cancel', { conversation_id: 'conv-1' }, { headers: { Authorization: 'Bearer jwt' } },
    );
  });

  it('ignores a cancel from an unauthenticated socket', async () => {
    const h = harness([DONE]);
    await h.gateway.onCancel({ data: {} } as any, { conversationId: 'conv-1' });
    expect(h.post).not.toHaveBeenCalled();
  });
});
