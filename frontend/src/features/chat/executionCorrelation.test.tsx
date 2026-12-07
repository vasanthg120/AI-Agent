// Phase 8.2: a saved agent hierarchy is linked to its reply by the turn's
// request id. Overlapping requests in one conversation each keep their own
// hierarchy; older replies without an id keep the Phase 8.1 matching; nothing
// is ever duplicated by reloads, reconnects or repeated records.
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatService, type StreamCallbacks } from '@/services/chatService';
import { useChatStore } from '@/stores/chatStore';
import type { ChatMessage, ExecutionHistoryItem, ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import { applyExecutionEvent, attachHistory, EMPTY_EXECUTION } from './executionView';

vi.mock('@/services/chatService', () => ({
  chatService: { streamReply: vi.fn(), getMessages: vi.fn(), getExecutionHistory: vi.fn() },
}));

const BASE = Date.UTC(2026, 11, 1, 10, 0, 0);
const T = (s: number) => new Date(BASE + s * 1000).toISOString();
const REQ_A = '00000000-0000-4000-8000-00000000000a';
const REQ_B = '00000000-0000-4000-8000-00000000000b';
const REQ_OLD = '00000000-0000-4000-8000-0000000000f0';

const agent = (id: string, extra: Partial<ExecutionHistoryItem['agents'][number]> = {}) => ({
  id, name: `Agent ${id}`, parentId: null, dependsOn: [], status: 'completed' as const, reason: null, attempt: 0,
  startedAt: T(1), completedAt: T(4), durationMs: 3000, ...extra,
});

const record = (requestId: string, agents: ExecutionHistoryItem['agents'], startedAt: number, completedAt: number): ExecutionHistoryItem => ({
  requestId, status: 'completed', startedAt: T(startedAt), completedAt: T(completedAt),
  durationMs: (completedAt - startedAt) * 1000, truncated: false, agents,
});

let n = 0;
const msg = (role: 'user' | 'assistant', at: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${(n += 1)}`, conversationId: 'c1', role, content: role, status: 'complete', createdAt: T(at), ...extra,
});

const ids = (m: ChatMessage) => m.execution?.agents.map((a) => a.id);
const assistants = (list: ChatMessage[]) => list.filter((m) => m.role === 'assistant');

const live = (events: [string, unknown][]): ExecutionView => events.reduce((v, [e, p]) => applyExecutionEvent(v, e, p), EMPTY_EXECUTION);

// Two requests sent close together from two tabs. A started first but finished
// LAST, within a second of B, so both replies were written inside the clock
// rule's tolerance: exactly the case a time match gets wrong.
const recordA = record(REQ_A, [agent('dyn-a1'), agent('dyn-a2', { parentId: 'dyn-a1' })], 0, 10);
const recordB = record(REQ_B, [agent('dyn-b1')], 2, 9);
const shifted = (r: ExecutionHistoryItem, offset: number): ExecutionHistoryItem => ({
  ...r, startedAt: T(Date.parse(r.startedAt!) / 1000 - BASE / 1000 + offset), completedAt: T(Date.parse(r.completedAt!) / 1000 - BASE / 1000 + offset),
});
const overlapping = (offset = 0) => [
  msg('user', offset, { content: 'question A' }),
  msg('user', offset + 2, { content: 'question B' }),
  msg('assistant', offset + 9.5, { content: 'reply B', requestId: REQ_B }),
  msg('assistant', offset + 10.5, { content: 'reply A', requestId: REQ_A }),
];

describe('request id linking (Part 1)', () => {
  it('two overlapping requests: each hierarchy lands on its own reply', () => {
    const out = assistants(attachHistory(overlapping(), [recordA, recordB]));
    expect(out.map((m) => [m.content, ids(m)])).toEqual([
      ['reply B', ['dyn-b1']],
      ['reply A', ['dyn-a1', 'dyn-a2']],
    ]);
  });

  it('the same messages WITHOUT request ids show why the clock alone was not enough', () => {
    const legacy = overlapping().map((m) => ({ ...m, requestId: undefined }));
    const out = assistants(attachHistory(legacy, [recordA, recordB]));
    // Phase 8.1 behaviour, now kept only for old replies: A started first, so it
    // takes the first reply written near its end, which is B's. Swapped.
    expect(out.map((m) => [m.content, ids(m)])).toEqual([
      ['reply B', ['dyn-a1', 'dyn-a2']],
      ['reply A', ['dyn-b1']],
    ]);
  });

  it('is independent of the order the records arrive in, and of page order', () => {
    const out = assistants(attachHistory(overlapping(), [recordB, recordA]));
    expect(out.map(ids)).toEqual([['dyn-b1'], ['dyn-a1', 'dyn-a2']]);
  });

  it('a reply whose record is missing gets nothing: never a neighbour’s record by time', () => {
    const out = assistants(attachHistory(overlapping(), [recordA]));
    expect(out.map(ids)).toEqual([undefined, ['dyn-a1', 'dyn-a2']]);
  });

  it('a record named by a reply is never given to another reply, even one showing the same agent ids live', () => {
    const messages = overlapping();
    // A stray live view on reply B that happens to mention A's agent id.
    messages[2] = { ...messages[2], execution: live([['agentActivity', { type: 'agent_created', agent_id: 'dyn-a1', agent: 'x' }]]) };
    const out = assistants(attachHistory(messages, [recordA]));
    expect(ids(out[0])).toEqual(['dyn-a1']); // unchanged live view, no saved agents added
    expect(out[0].execution?.agents[0].durationMs).toBeUndefined();
    expect(ids(out[1])).toEqual(['dyn-a1', 'dyn-a2']);
  });

  it('a reply saved with an empty record keeps nothing and takes nothing else', () => {
    const empty = record(REQ_B, [], 2, 10);
    const out = assistants(attachHistory(overlapping(), [empty, record(REQ_OLD, [agent('dyn-old')], 0, 5)]));
    expect(out.map(ids)).toEqual([undefined, undefined]);
  });

  it('accepts ids only from the record it was given: a reply cannot pull in a record the server did not return', () => {
    const messages = [msg('user', 0), msg('assistant', 5, { requestId: 'someone-elses-request-id' })];
    expect(assistants(attachHistory(messages, [recordA])).map(ids)).toEqual([undefined]);
  });
});

describe('backward compatibility with replies saved before Phase 8.2 (Part 2)', () => {
  it('older replies without an id are still matched by time', () => {
    const messages = [msg('user', 0), msg('assistant', 11)];
    const out = assistants(attachHistory(messages, [record(REQ_OLD, [agent('dyn-old')], 0, 10)]));
    expect(out.map(ids)).toEqual([['dyn-old']]);
  });

  it('a mixed conversation: old replies by time, new replies by id, no crossover', () => {
    const messages = [msg('user', 0), msg('assistant', 11), ...overlapping(100)];
    const old = record(REQ_OLD, [agent('dyn-old')], 0, 10);
    const a = shifted(recordA, 100);
    const b = shifted(recordB, 100);
    const out = assistants(attachHistory(messages, [a, old, b]));
    expect(out.map((m) => [m.content, ids(m)])).toEqual([
      ['assistant', ['dyn-old']],
      ['reply B', ['dyn-b1']],
      ['reply A', ['dyn-a1', 'dyn-a2']],
    ]);
  });

  it('the time rule never reaches past the first reply that has an id', () => {
    // A reply without an id AFTER linked ones (python-agent unreachable): an
    // unclaimed record must not be pinned on it by time.
    const messages = [...overlapping(), msg('user', 50), msg('assistant', 61, { content: 'could not reach the agent' })];
    const stray = record(REQ_OLD, [agent('dyn-stray')], 50, 60);
    const out = assistants(attachHistory(messages, [recordA, recordB, stray]));
    expect(out.map(ids)).toEqual([['dyn-b1'], ['dyn-a1', 'dyn-a2'], undefined]);
  });

  it('a reply stopped on this page (no id yet) is still linked by its live agent ids', () => {
    const stopped = msg('assistant', 61, {
      status: 'stopped',
      execution: live([['agentActivity', { type: 'agent_created', agent_id: 'dyn-s', agent: 'S' }]]),
    });
    const messages = [...overlapping(), msg('user', 50), stopped];
    const out = assistants(attachHistory(messages, [recordA, recordB, record(REQ_OLD, [agent('dyn-s', { status: 'failed', reason: 'cancelled' })], 50, 55)]));
    expect(out[2].execution?.agents).toMatchObject([{ id: 'dyn-s', status: 'failed', reason: 'cancelled', durationMs: 3000 }]);
  });
});

describe('no duplicates (Part 1.9, Part 4.12)', () => {
  it('a record repeated in the response is applied once', () => {
    const out = assistants(attachHistory(overlapping(), [recordA, recordA, recordB, { ...recordB }]));
    expect(out.map(ids)).toEqual([['dyn-b1'], ['dyn-a1', 'dyn-a2']]);
  });

  it('applying history again (reload, reconnect, completion refresh) never adds a second copy', () => {
    let messages = overlapping();
    for (let i = 0; i < 4; i += 1) messages = attachHistory(messages, [recordA, recordB]);
    messages = attachHistory(messages, [recordA, recordB], { idsOnly: true });
    expect(assistants(messages).map(ids)).toEqual([['dyn-b1'], ['dyn-a1', 'dyn-a2']]);
  });

  it('a record with an agent listed twice shows it once', () => {
    const twice = record(REQ_A, [agent('dyn-a1'), agent('dyn-a1'), agent('dyn-a2')], 0, 40);
    expect(assistants(attachHistory(overlapping(), [twice]))[1].execution?.agents.map((a) => a.id)).toEqual(['dyn-a1', 'dyn-a2']);
  });
});

// ---- Through the store: reload and live completion ---------------------------

let callbacks: StreamCallbacks;
const stop = vi.fn();

beforeEach(() => {
  vi.mocked(chatService.streamReply).mockImplementation((_id, _prompt, given) => {
    callbacks = given;
    return { stop };
  });
  vi.mocked(chatService.getMessages).mockReset();
  vi.mocked(chatService.getExecutionHistory).mockReset();
  useChatStore.setState({
    conversations: [], messages: {}, activeConversationId: null, streamingConversationId: null, streamController: null, executionHistory: {},
  });
});

const replies = () => useChatStore.getState().messages.c1.filter((m) => m.role === 'assistant');

describe('store: reload restores each hierarchy under its own reply (Part 4.4, 4.5, 4.8)', () => {
  it('after a reload, overlapping requests are each shown on the correct reply with their times', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: overlapping(), agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([recordA, recordB]);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('loaded'));
    expect(replies().map((m) => [m.content, ids(m)])).toEqual([
      ['reply B', ['dyn-b1']],
      ['reply A', ['dyn-a1', 'dyn-a2']],
    ]);
    render(<AgentExecutionPanel execution={replies()[1].execution!} active={false} defaultOpen />);
    expect(screen.getAllByText('Completed')).toHaveLength(2);
  });

  it('a just-finished reply carries its request id, and the refresh links its record by it', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    callbacks.onExecution?.(live([['agentActivity', { type: 'agent_created', agent_id: 'dyn-b1', agent: 'Agent dyn-b1' }]]));
    // The refresh returns the OTHER overlapping request first; it must not be taken.
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([recordA, recordB]);
    callbacks.onComplete({ ...msg('assistant', 12), content: 'done', requestId: REQ_B }, 'c1');
    await waitFor(() => expect(replies()[0].execution?.agents[0].durationMs).toBe(3000));
    expect(replies()[0]).toMatchObject({ requestId: REQ_B, status: 'complete' });
    expect(ids(replies()[0])).toEqual(['dyn-b1']);
  });

  it('Stop is unchanged: the stopped reply keeps its live panel and asks nothing extra', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    useChatStore.getState().stopGeneration();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
