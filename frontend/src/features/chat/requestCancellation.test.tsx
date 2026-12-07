// Phase 8.3: request-specific Stop through the store. The running reply knows
// its turn's id from the start; Stop goes to that turn's controller only; a
// stopped or failed request's saved hierarchy is restored on its own reply,
// by id, after a reload, with its agents shown as cancelled or failed.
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
const REQ_A = '11111111-1111-4111-8111-111111111111';
const REQ_B = '22222222-2222-4222-8222-222222222222';

const agent = (id: string, extra: Partial<ExecutionHistoryItem['agents'][number]> = {}) => ({
  id, name: `Agent ${id}`, parentId: null, dependsOn: [], status: 'completed' as const, reason: null, attempt: 0,
  startedAt: T(1), completedAt: T(4), durationMs: 3000, ...extra,
});

// A was stopped: its parent finished, its child was cancelled before running.
const cancelledA: ExecutionHistoryItem = {
  requestId: REQ_A, status: 'cancelled', startedAt: T(0), completedAt: T(5), durationMs: 5000, truncated: false,
  agents: [
    agent('dyn-a1'),
    agent('dyn-a2', { parentId: 'dyn-a1', status: 'failed', reason: 'cancelled', startedAt: null, completedAt: null, durationMs: null }),
  ],
};
// B, overlapping in the same conversation, finished normally.
const completedB: ExecutionHistoryItem = {
  requestId: REQ_B, status: 'completed', startedAt: T(1), completedAt: T(8), durationMs: 7000, truncated: false,
  agents: [agent('dyn-b1')],
};

let n = 0;
const msg = (role: 'user' | 'assistant', at: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${(n += 1)}`, conversationId: 'c1', role, content: role, status: 'complete', createdAt: T(at), ...extra,
});
const ids = (m: ChatMessage) => m.execution?.agents.map((a) => a.id);
const live = (events: [string, unknown][]): ExecutionView => events.reduce((v, [e, p]) => applyExecutionEvent(v, e, p), EMPTY_EXECUTION);

const controllers: { callbacks: StreamCallbacks; stop: ReturnType<typeof vi.fn> }[] = [];

beforeEach(() => {
  controllers.length = 0;
  vi.mocked(chatService.streamReply).mockImplementation((_id, _prompt, callbacks) => {
    const stop = vi.fn();
    controllers.push({ callbacks, stop });
    return { stop };
  });
  vi.mocked(chatService.getMessages).mockReset();
  vi.mocked(chatService.getExecutionHistory).mockReset();
  useChatStore.setState({
    conversations: [], messages: {}, activeConversationId: null, streamingConversationId: null, streamController: null, executionHistory: {},
  });
});

const replies = (id = 'c1') => (useChatStore.getState().messages[id] ?? []).filter((m) => m.role === 'assistant');

describe('store: the running reply and Stop', () => {
  it('the running reply carries its request id as soon as the turn starts', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    expect(replies()[0]).toMatchObject({ status: 'streaming' });
    expect(replies()[0].requestId).toBeUndefined();
    controllers[0].callbacks.onRequestStarted?.(REQ_A);
    expect(replies()[0]).toMatchObject({ status: 'streaming', requestId: REQ_A });
  });

  it('Stop goes to the active turn’s own controller only', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    useChatStore.getState().stopGeneration();
    expect(controllers).toHaveLength(1);
    expect(controllers[0].stop).toHaveBeenCalledTimes(1);
  });

  it('the stopped reply keeps its id, so the saved hierarchy is linked by it, not by time', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    const { callbacks } = controllers[0];
    callbacks.onRequestStarted?.(REQ_A);
    callbacks.onExecution?.(live([['agentActivity', { type: 'agent_created', agent_id: 'dyn-a1', agent: 'Agent dyn-a1' }]]));
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([completedB, cancelledA]);
    callbacks.onComplete({ ...msg('assistant', 6), content: '', status: 'stopped', requestId: REQ_A }, 'c1');
    await waitFor(() => expect(ids(replies()[0])).toEqual(['dyn-a1', 'dyn-a2']));
    expect(replies()[0]).toMatchObject({ status: 'stopped', requestId: REQ_A });
  });
});

describe('reload after cancellation', () => {
  it('the stopped request and the overlapping one each get their own hierarchy; the stopped child reads Cancelled', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({
      messages: [
        msg('user', 0, { content: 'question A' }),
        msg('user', 1, { content: 'question B' }),
        // Saved in completion order; within the clock rule's tolerance of each other.
        msg('assistant', 5.5, { content: 'partial A', requestId: REQ_A, status: 'stopped' }),
        msg('assistant', 8.5, { content: 'reply B', requestId: REQ_B }),
      ],
      agentId: undefined,
    });
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([completedB, cancelledA]);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('loaded'));
    expect(replies().map((m) => [m.content, m.status, ids(m)])).toEqual([
      ['partial A', 'stopped', ['dyn-a1', 'dyn-a2']],
      ['reply B', 'complete', ['dyn-b1']],
    ]);
    render(<AgentExecutionPanel execution={replies()[0].execution!} active={false} defaultOpen />);
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
  });

  it('a failed request’s hierarchy is restored on its reply with its failed agents', () => {
    const failed: ExecutionHistoryItem = {
      requestId: REQ_B, status: 'failed', startedAt: T(0), completedAt: T(3), durationMs: 3000, truncated: false,
      agents: [agent('dyn-f1', { status: 'failed', reason: 'timed_out' })],
    };
    const out = attachHistory([msg('user', 0), msg('assistant', 3.2, { content: 'error text', requestId: REQ_B })], [failed]);
    expect(ids(out[1])).toEqual(['dyn-f1']);
    render(<AgentExecutionPanel execution={out[1].execution!} active={false} defaultOpen />);
    expect(screen.getByText('Failed')).toBeTruthy();
  });

  it('a stopped reply whose record was never saved shows no hierarchy, and takes no neighbour’s', () => {
    const out = attachHistory(
      [msg('user', 0), msg('assistant', 2, { requestId: REQ_A, status: 'stopped' }), msg('user', 3), msg('assistant', 8.5, { requestId: REQ_B })],
      [completedB],
    );
    expect(ids(out[1])).toBeUndefined();
    expect(ids(out[3])).toEqual(['dyn-b1']);
  });

  it('legacy replies without an id are unaffected (Phase 8.1 time rule still applies to them)', () => {
    const legacyRecord: ExecutionHistoryItem = { ...completedB, requestId: '33333333-3333-4333-8333-333333333333' };
    const out = attachHistory([msg('user', 0), msg('assistant', 8.4, { content: 'old reply' })], [legacyRecord]);
    expect(ids(out[1])).toEqual(['dyn-b1']);
    expect(out[1].status).toBe('complete');
  });
});
