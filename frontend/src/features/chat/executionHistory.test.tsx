// Phase 8.1: the saved agent hierarchy and per-agent timing. Reload and reopen
// restore the panel, history and live events merge without duplicates, and
// nothing about Stop or the normal chat flow changes.
import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatService, type StreamCallbacks } from '@/services/chatService';
import { useChatStore } from '@/stores/chatStore';
import type { ChatMessage, ExecutionHistoryItem, ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import { attachHistory, applyExecutionEvent, EMPTY_EXECUTION, formatAgentDuration, mergeExecution, viewFromHistory } from './executionView';

vi.mock('@/services/chatService', () => ({
  chatService: { streamReply: vi.fn(), getMessages: vi.fn(), getExecutionHistory: vi.fn() },
}));

const T = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();

const savedAgent = (id: string, extra: Partial<ExecutionHistoryItem['agents'][number]> = {}) => ({
  id, name: `Agent ${id}`, parentId: null, dependsOn: [], status: 'completed' as const, reason: null, attempt: 0,
  startedAt: T(1), completedAt: T(4), durationMs: 3000, ...extra,
});

const item = (agents: ExecutionHistoryItem['agents'], extra: Partial<ExecutionHistoryItem> = {}): ExecutionHistoryItem => ({
  requestId: 'req-1', status: 'completed', startedAt: T(0), completedAt: T(10), durationMs: 10_000, truncated: false, agents, ...extra,
});

const nested = item([
  savedAgent('dyn-a'),
  savedAgent('dyn-b', { parentId: 'dyn-a', startedAt: T(2), completedAt: T(3), durationMs: 1000, dependsOn: ['dyn-a'] }),
]);

const message = (role: 'user' | 'assistant', createdAt: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m-${role}-${createdAt}`, conversationId: 'c1', role, content: role, status: 'complete', createdAt, ...extra,
});

const turn = (userAt: number, replyAt: number) => [message('user', T(userAt)), message('assistant', T(replyAt))];

const live = (events: [string, unknown][]): ExecutionView => events.reduce((v, [e, p]) => applyExecutionEvent(v, e, p), EMPTY_EXECUTION);
const act = (payload: Record<string, unknown>): [string, unknown] => ['agentActivity', payload];

let callbacks: StreamCallbacks;
const stop = vi.fn();

beforeEach(() => {
  vi.mocked(chatService.streamReply).mockImplementation((_id, _prompt, given) => {
    callbacks = given;
    return { stop };
  });
  vi.mocked(chatService.getMessages).mockReset();
  vi.mocked(chatService.getExecutionHistory).mockReset();
  stop.mockReset();
  useChatStore.setState({
    conversations: [], messages: {}, activeConversationId: null, streamingConversationId: null, streamController: null, executionHistory: {},
  });
});

const replies = (id = 'c1') => useChatStore.getState().messages[id].filter((m) => m.role === 'assistant');

describe('live hierarchy is unchanged (1)', () => {
  it('still builds and renders nested agents from socket events alone', () => {
    const view = live([
      act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'Research' }),
      act({ type: 'agent_created', agent_id: 'dyn-b', agent: 'Market', parent_id: 'dyn-a' }),
      act({ type: 'agent_progress', agent_id: 'dyn-a', agent: 'Research', status: 'running' }),
    ]);
    render(<AgentExecutionPanel execution={view} active />);
    expect(screen.getByText('Research')).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByText(/Started/)).not.toBeInTheDocument(); // no times are invented for live agents
  });
});

describe('reload and reopen restore the hierarchy (2, 3, 6)', () => {
  it('restores nested agents onto the right reply after a reload', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: [...turn(0, 11), ...turn(20, 21)], agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([nested]);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('loaded'));
    const [first, second] = replies();
    expect(first.execution?.agents.map((a) => [a.id, a.parentId])).toEqual([['dyn-a', undefined], ['dyn-b', 'dyn-a']]);
    expect(second.execution).toBeUndefined(); // an ordinary reply gets nothing
    render(<AgentExecutionPanel execution={first.execution!} active={false} defaultOpen />);
    expect(screen.getByRole('button', { name: 'Collapse Agent dyn-a' })).toBeInTheDocument();
    expect(screen.getAllByText('Completed')).toHaveLength(2);
  });

  it('restores it again when the conversation is reopened', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: turn(0, 11), agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([nested]);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(replies()[0].execution).toBeDefined());
    await useChatStore.getState().selectConversation('c2').catch(() => undefined);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(replies()[0].execution?.agents).toHaveLength(2));
  });

  it('shows no panel when a conversation has no saved executions', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: turn(0, 11), agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([]);
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('loaded'));
    expect(replies()[0].execution).toBeUndefined();
  });

  it('keeps the conversation usable and flags the error when history fails', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: turn(0, 11), agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockRejectedValue(new Error('403'));
    await useChatStore.getState().selectConversation('c1');
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('error'));
    expect(replies()).toHaveLength(1);
  });

  it('matches by time without ever giving one record to two replies', () => {
    const two = [...turn(0, 11), ...turn(20, 31)];
    const second = item([savedAgent('dyn-z')], { requestId: 'req-2', startedAt: T(20), completedAt: T(30) });
    const out = attachHistory(two, [nested, second]).filter((m) => m.role === 'assistant');
    expect(out.map((m) => m.execution?.agents.map((a) => a.id))).toEqual([['dyn-a', 'dyn-b'], ['dyn-z']]);
  });
});

describe('history and live events merge (4, 5, 8, 9)', () => {
  it('adds saved times to a finished live view without duplicating agents', () => {
    const view = live([
      act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'Agent dyn-a' }),
      act({ type: 'agent_created', agent_id: 'dyn-b', agent: 'Agent dyn-b', parent_id: 'dyn-a' }),
      ['progress', { agent_id: 'dyn-a', tool: 'crm_deal' }],
      ['agentDone', { agent_id: 'dyn-a' }],
      ['agentDone', { agent_id: 'dyn-b' }],
    ]);
    const merged = mergeExecution(view, viewFromHistory(nested));
    expect(merged.agents.map((a) => a.id)).toEqual(['dyn-a', 'dyn-b']);
    expect(merged.agents[0]).toMatchObject({ tools: ['crm_deal'], startedAt: T(1), durationMs: 3000 }); // live lookups kept
    expect(merged.durationMs).toBe(10_000);
    expect(mergeExecution(merged, viewFromHistory(nested)).agents).toHaveLength(2); // idempotent
  });

  it('adds agents only the history knows, and keeps agents only the live view knows', () => {
    const view = live([act({ type: 'agent_created', agent_id: 'dyn-live', agent: 'Live only' })]);
    const merged = mergeExecution(view, viewFromHistory(nested));
    expect(merged.agents.map((a) => a.id).sort()).toEqual(['dyn-a', 'dyn-b', 'dyn-live']);
  });

  it('keeps a running agent running: history never says otherwise and has no end for it', () => {
    const view = live([
      act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'A' }),
      act({ type: 'agent_progress', agent_id: 'dyn-a', agent: 'A', status: 'running' }),
    ]);
    const merged = mergeExecution(view, viewFromHistory(item([savedAgent('dyn-a', { status: 'pending', completedAt: null, durationMs: null })])));
    expect(merged.agents[0]).toMatchObject({ status: 'running', completedAt: null, durationMs: null });
    // ...and the next live event still updates it.
    const next = applyExecutionEvent(merged, 'agentDone', { agent_id: 'dyn-a' });
    expect(next.agents[0].status).toBe('completed');
  });

  it('lets the saved final state settle an agent whose live events were missed', () => {
    const view = live([act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'A' }), act({ type: 'agent_progress', agent_id: 'dyn-a', agent: 'A', status: 'running' })]);
    expect(mergeExecution(view, viewFromHistory(nested)).agents[0].status).toBe('completed');
  });

  it('keeps a cancelled agent cancelled, live or saved', () => {
    const cancelledSaved = item([savedAgent('dyn-a', { status: 'failed', reason: 'cancelled', completedAt: T(6), durationMs: 5000 })]);
    const fromSaved = viewFromHistory(cancelledSaved);
    render(<AgentExecutionPanel execution={fromSaved} active={false} defaultOpen />);
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();

    const liveCancelled = live([
      act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'A' }),
      act({ type: 'agent_progress', agent_id: 'dyn-a', agent: 'A', status: 'failed', reason: 'cancelled' }),
    ]);
    const merged = mergeExecution(liveCancelled, viewFromHistory(item([savedAgent('dyn-a', { status: 'failed', reason: 'timed_out' })])));
    expect(merged.agents[0]).toMatchObject({ status: 'failed', reason: 'cancelled', completedAt: T(4) });
  });

  it('never replaces a known time with an unknown one', () => {
    const known = mergeExecution(undefined, viewFromHistory(nested));
    const blank = viewFromHistory(item([savedAgent('dyn-a', { startedAt: null, completedAt: null, durationMs: null })], { startedAt: null, completedAt: null, durationMs: null }));
    const merged = mergeExecution(known, blank);
    expect(merged.agents[0]).toMatchObject({ startedAt: T(1), completedAt: T(4), durationMs: 3000 });
  });

  it('a socket event arriving while history is loading is not lost, and gets no second copy', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: turn(0, 11), agentId: undefined });
    let release: (items: ExecutionHistoryItem[]) => void = () => undefined;
    vi.mocked(chatService.getExecutionHistory).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    await useChatStore.getState().selectConversation('c1');
    await useChatStore.getState().sendMessage('again');
    callbacks.onExecution?.(live([act({ type: 'agent_created', agent_id: 'dyn-new', agent: 'Newest' })]));
    release([nested]);
    await waitFor(() => expect(useChatStore.getState().executionHistory.c1).toBe('loaded'));
    const [old, current] = replies();
    expect(old.execution?.agents.map((a) => a.id)).toEqual(['dyn-a', 'dyn-b']);
    expect(current.status).toBe('streaming');
    expect(current.execution?.agents.map((a) => a.id)).toEqual(['dyn-new']);
  });

  it('fills in the times of a reply that just finished, by agent id', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    callbacks.onExecution?.(live([
      act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'Agent dyn-a' }),
      ['agentDone', { agent_id: 'dyn-a' }],
    ]));
    vi.mocked(chatService.getExecutionHistory).mockResolvedValue([nested]);
    callbacks.onComplete({ ...message('assistant', T(12)), content: 'done' }, 'c1');
    await waitFor(() => expect(replies()[0].execution?.agents[0].durationMs).toBe(3000));
    expect(replies()[0].execution?.agents.map((a) => a.id)).toEqual(['dyn-a', 'dyn-b']);
  });

  it('a failing refresh leaves the finished reply as it was', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('go');
    callbacks.onExecution?.(live([act({ type: 'agent_created', agent_id: 'dyn-a', agent: 'A' })]));
    vi.mocked(chatService.getExecutionHistory).mockRejectedValue(new Error('down'));
    callbacks.onComplete({ ...message('assistant', T(12)), content: 'done' }, 'c1');
    await Promise.resolve();
    expect(replies()[0]).toMatchObject({ status: 'complete', content: 'done' });
    expect(replies()[0].execution?.agents).toHaveLength(1);
  });
});

describe('per-agent timing display (7, 8)', () => {
  it('shows start, end and duration for finished agents, from saved times', () => {
    render(<AgentExecutionPanel execution={viewFromHistory(nested)} active={false} defaultOpen />);
    const row = screen.getByLabelText('Timing for Agent dyn-a');
    expect(row.textContent).toMatch(/^Started \d{1,2}:\d{2}:\d{2}.* · Ended \d{1,2}:\d{2}:\d{2}.* · 3s$/);
    expect(screen.getByLabelText('Timing for Agent dyn-b').textContent).toMatch(/ · 1s$/);
    expect(screen.getByLabelText('Whole request timing').textContent).toMatch(/ · 10s$/);
  });

  it('shows nothing, not zeros or guesses, for legacy agents without times', () => {
    const legacy = viewFromHistory(item([savedAgent('dyn-a', { startedAt: null, completedAt: null, durationMs: null })], { startedAt: null, completedAt: null, durationMs: null }));
    render(<AgentExecutionPanel execution={legacy} active={false} defaultOpen />);
    expect(screen.queryByLabelText(/Timing for/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Whole request timing')).not.toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();
  });

  it('shows a start but no end for an unfinished agent, and reads "Not finished", not "Running"', () => {
    const view = viewFromHistory(item([savedAgent('dyn-a', { status: 'pending', completedAt: null, durationMs: null })]));
    render(<AgentExecutionPanel execution={view} active={false} defaultOpen />);
    const text = screen.getByLabelText('Timing for Agent dyn-a').textContent ?? '';
    expect(text).toMatch(/^Started /);
    expect(text).not.toMatch(/Ended|\ds$/);
    expect(screen.getByText('Not finished')).toBeInTheDocument();
  });

  it('lists the times in the details view too', () => {
    render(<AgentExecutionPanel execution={viewFromHistory(nested)} active={false} defaultOpen />);
    screen.getByRole('button', { name: 'Details for Agent dyn-a' }).click();
    return waitFor(() => {
      const group = screen.getByRole('group', { name: 'Details of Agent dyn-a' });
      expect(within(group).getByText('Duration').nextSibling?.textContent).toBe('3s');
      expect(within(group).getByText('Started')).toBeInTheDocument();
    });
  });

  it('formats short runs in milliseconds', () => {
    expect(formatAgentDuration(450)).toBe('450 ms');
    expect(formatAgentDuration(65_000)).toBe('1m 5s');
  });

  it('ignores malformed saved values without throwing', () => {
    const bad = { requestId: 'x', status: 'completed', startedAt: 'nope', completedAt: 7, durationMs: -5, truncated: false, agents: [null, { id: 3 }, savedAgent('dyn-a', { durationMs: Number.NaN }), savedAgent('dyn-a')] } as unknown as ExecutionHistoryItem;
    const view = viewFromHistory(bad);
    expect(view.agents).toHaveLength(1);
    expect(view).toMatchObject({ startedAt: null, completedAt: null, durationMs: null });
  });
});

describe('chat and Stop are unchanged (10)', () => {
  it('Stop still stops the stream while history loads', async () => {
    vi.mocked(chatService.getMessages).mockResolvedValue({ messages: turn(0, 11), agentId: undefined });
    vi.mocked(chatService.getExecutionHistory).mockReturnValue(new Promise(() => undefined));
    await useChatStore.getState().selectConversation('c1');
    await useChatStore.getState().sendMessage('again');
    useChatStore.getState().stopGeneration();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a plain chat reply never asks for history', async () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: { c1: [] } });
    await useChatStore.getState().sendMessage('hello');
    callbacks.onComplete({ ...message('assistant', T(2)), content: 'hi' }, 'c1');
    expect(chatService.getExecutionHistory).not.toHaveBeenCalled();
  });

  it('a placeholder conversation is not looked up', async () => {
    await useChatStore.getState().loadExecutionHistory('pending_1');
    expect(chatService.getExecutionHistory).not.toHaveBeenCalled();
  });
});

describe('mobile layout (11)', () => {
  it('keeps rows wrapping and detail labels stacking under 600px, with no fixed widths for timing', async () => {
    // Read from disk: the test runner strips CSS, and this project's TS config has no Node types.
    const { readFileSync } = (await import(/* @vite-ignore */ 'node:' + 'fs')) as { readFileSync: (path: string, encoding: string) => string };
    const cssText = readFileSync('src/features/chat/components/AgentExecutionPanel.module.css', 'utf8') // vitest runs from frontend/;
    expect(cssText).toMatch(/@media \(max-width: 600px\)/);
    expect(cssText).toMatch(/flex-wrap:\s*wrap/);
    const mobile = cssText.slice(cssText.indexOf('@media (max-width: 600px)'));
    expect(mobile).toMatch(/\.fact dt/);
    expect(cssText).not.toMatch(/(?<![-\w])width:\s*\d+px/);
  });
});
