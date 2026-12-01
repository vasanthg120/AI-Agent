// Phase 2.9: budget, failure reasons, partial completion, the final report and
// reconnects. Events are written here by hand in the shape the gateway emits.
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatService, type StreamCallbacks } from '@/services/chatService';
import type { ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import { applyExecutionEvent, EMPTY_EXECUTION, formatDuration, hasExecution, isIncomplete } from './executionView';

const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    connected: true,
    listeners,
    connect: () => undefined,
    on(event: string, fn: (payload: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    off(event: string, fn: (payload: unknown) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit: () => undefined,
    deliver(event: string, payload?: unknown) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
  };
});

vi.mock('@/api/socketClient', () => ({ getSocket: () => socket }));

beforeEach(() => socket.listeners.clear());

const activity = (payload: Record<string, unknown>): [string, unknown] => ['agentActivity', payload];
const created = (id: string, name: string) => activity({ type: 'agent_created', agent_id: id, agent: name });
const progress = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  activity({ type: 'agent_progress', agent_id: id, agent: id, status, ...extra });
const budget = (extra: Record<string, unknown> = {}) =>
  activity({
    type: 'agent_budget', percent_used: 42, tokens_used: 12345, token_limit: 500000, input_tokens: 12000,
    output_tokens: 345, model_calls: 7, model_call_limit: 40, elapsed_ms: 72000, exceeded: false, ...extra,
  });

const build = (events: [string, unknown][], from: ExecutionView = EMPTY_EXECUTION) =>
  events.reduce((view, [event, payload]) => applyExecutionEvent(view, event, payload), from);

const done = (id: string): [string, unknown] => ['agentDone', { agent_id: id }];
const open = () => fireEvent.click(screen.getByRole('button', { name: /Master agent/ }));

describe('budget display', () => {
  it('shows the share used and remaining, tokens, model calls and duration, and no money', () => {
    const view = build([created('a', 'Sales'), budget()]);
    const { container } = render(<AgentExecutionPanel execution={view} active />);
    expect(container).toHaveTextContent('Budget: 42% used, 58% remaining');
    expect(container).toHaveTextContent('12,345 of 500,000 tokens (12,000 in, 345 out)');
    expect(container).toHaveTextContent('7 of 40 model calls · 1m 12s');
    expect(container.textContent).not.toMatch(/[$₹]|USD|cost/i);
  });

  it('updates as later events arrive and ignores out-of-range figures', () => {
    const view = build([created('a', 'Sales'), budget(), budget({ percent_used: 250, tokens_used: -4 })]);
    expect(view.budget).toMatchObject({ percentUsed: 100, tokensUsed: 0 });
  });

  it('says a limit was reached, even when it stopped the request before any agent existed', () => {
    const view = build([budget({ exceeded: true, percent_used: 100 })]);
    expect(hasExecution(view)).toBe(true);
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText(/limit was reached/)).toBeInTheDocument();
    expect(screen.getByText('Finished with incomplete tasks')).toBeInTheDocument();
  });

  it('shows no panel for a delegated request that created no agents and stayed within budget', () => {
    expect(hasExecution(build([budget()]))).toBe(false);
  });

  it('formats short and long durations', () => {
    expect([formatDuration(900), formatDuration(59000), formatDuration(125000)]).toEqual(['1s', '59s', '2m 5s']);
  });
});

describe('failed and partial results', () => {
  it('never reports plain success when a task failed', () => {
    const view = build([
      created('a', 'Sales'),
      created('b', 'Payments'),
      done('a'),
      progress('b', 'failed', { reason: 'budget_exceeded' }),
      activity({ type: 'agent_verification', completed: 1, partial: 0, failed: 1 }),
    ]);
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText('Finished with incomplete tasks')).toBeInTheDocument();
    expect(screen.queryByText('Finished')).not.toBeInTheDocument();
    open();
    expect(screen.getByText('Budget limit reached')).toBeInTheDocument();
    expect(screen.getByText('Results: 1 completed, 0 partial, 1 not completed')).toBeInTheDocument();
  });

  it('counts a partial result, and an unfinished agent, as incomplete', () => {
    expect(isIncomplete(build([created('a', 'A'), progress('a', 'partial')]))).toBe(true);
    expect(isIncomplete(build([created('a', 'A'), progress('a', 'running')]))).toBe(true);
  });

  it('says plainly Finished when everything completed', () => {
    const view = build([created('a', 'A'), done('a'), activity({ type: 'agent_verification', completed: 1, partial: 0, failed: 0 })]);
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText('Finished')).toBeInTheDocument();
  });

  it('keeps only the known failure reasons', () => {
    const view = build([created('a', 'A'), progress('a', 'failed', { reason: 'something private' })]);
    expect(view.agents[0].reason).toBeUndefined();
  });
});

describe('missed events', () => {
  const report = activity({
    type: 'agent_report',
    agents: [
      { agent_id: 'a', agent: 'Sales', status: 'done', attempt: 1 },
      { agent_id: 'b', agent: 'Payments', status: 'failed', reason: 'timed_out', depends_on: ['a'] },
      { agent_id: 'c', status: 'done' },
      { agent: 'no id', status: 'done' },
      null,
    ],
  });

  it('the final report corrects stale states and adds an agent that was never announced', () => {
    const view = build([created('a', 'Sales'), progress('a', 'running'), report]);
    expect(view.agents.map((a) => [a.name, a.status, a.reason, a.attempt])).toEqual([
      ['Sales', 'completed', undefined, 1],
      ['Payments', 'failed', 'timed_out', undefined],
    ]);
    expect(view.agents[1].dependsOn).toEqual(['a']);
  });

  it('applying the same report again, or duplicate events, changes nothing visible', () => {
    const once = build([created('a', 'Sales'), report]);
    expect(build([created('a', 'Sales'), report, done('a')], once).agents).toEqual(once.agents);
  });

  it('ignores a malformed report', () => {
    const view = build([created('a', 'Sales')]);
    expect(applyExecutionEvent(view, ...activity({ type: 'agent_report', agents: 'x' }))).toBe(view);
  });
});

const listenerCount = () => [...socket.listeners.values()].reduce((n, set) => n + set.size, 0);

describe('reconnects', () => {
  function start() {
    const views: ExecutionView[] = [];
    const completed: string[] = [];
    const errors: string[] = [];
    const callbacks: StreamCallbacks = {
      onChunk: () => undefined,
      onExecution: (v) => views.push(v),
      onComplete: (m) => completed.push(m.content),
      onError: (e) => errors.push(e.message),
    };
    chatService.streamReply('conv-1', 'hello', callbacks, false);
    return { views, completed, errors };
  }

  it('marks the panel as possibly incomplete when the socket drops, without ending the reply', () => {
    const { views, completed, errors } = start();
    socket.deliver(...created('a', 'Sales'));
    socket.deliver('disconnect', 'transport close');
    expect(views.at(-1)!.connectionLost).toBe(true);
    expect([completed, errors]).toEqual([[], []]);
    socket.deliver(...done('a'));
    expect(views.at(-1)!.connectionLost).toBe(true);
    socket.deliver('message', { conversationId: 'conv-1', reply: 'all done', toolsUsed: [] });
    expect(completed).toEqual(['all done']);
    expect([...socket.listeners.values()].reduce((n, set) => n + set.size, 0)).toBe(0);
  });

  it('adds no panel to a normal chat reply whose socket drops', () => {
    const { views } = start();
    socket.deliver('disconnect', 'transport close');
    expect(views).toEqual([]);
  });

  // The gateway keeps no state across connections, so once the socket is back
  // the old reply can never arrive on it.
  it('ends a delegated reply once the socket reconnects, instead of leaving it running', () => {
    const { views, completed, errors } = start();
    socket.deliver(...created('a', 'Sales'));
    socket.deliver('chunk', { delta: 'partial text' });
    socket.deliver('disconnect', 'transport close');
    socket.deliver('connect');
    expect(completed).toEqual(['partial text']);
    expect(errors).toEqual([]);
    expect(views.at(-1)).toMatchObject({ connectionLost: true, interrupted: true });
    expect(listenerCount()).toBe(0); // the next reply's events can't reach this one
  });

  it('says what happened when nothing had arrived before the drop', () => {
    const { completed } = start();
    socket.deliver(...created('a', 'Sales'));
    socket.deliver('disconnect', 'transport close');
    socket.deliver('connect');
    expect(completed[0]).toMatch(/connection dropped.*Reload this conversation/i);
  });

  it('is not ended by a connect that follows no drop, and leaves normal chat alone', () => {
    const delegated = start();
    socket.deliver(...created('a', 'Sales'));
    socket.deliver('connect');
    expect(delegated.completed).toEqual([]);
    socket.listeners.clear();

    const plain = start();
    socket.deliver('disconnect', 'transport close');
    socket.deliver('connect');
    expect(plain.completed).toEqual([]);
  });

  it('marks a delegated reply interrupted when the server reports an error', () => {
    const { views, errors } = start();
    socket.deliver(...created('a', 'Sales'));
    socket.deliver(...progress('a', 'running'));
    socket.deliver('error', { message: 'boom' });
    expect(errors).toEqual(['boom']);
    expect(views.at(-1)!.interrupted).toBe(true);
  });

  it('never calls an interrupted run finished, even when every agent had completed', () => {
    const view = { ...build([created('a', 'Sales'), done('a')]), interrupted: true };
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText('Interrupted')).toBeInTheDocument();
    expect(screen.queryByText('Finished')).not.toBeInTheDocument();
  });

  it('tells the reader to reload once a lost reply has ended', () => {
    const view = { ...build([created('a', 'Sales')]), connectionLost: true, interrupted: true };
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText(/Reload this conversation/)).toBeInTheDocument();
  });

  it('shows the notice', () => {
    render(<AgentExecutionPanel execution={{ ...build([created('a', 'Sales')]), connectionLost: true }} active />);
    expect(screen.getByText(/connection dropped/)).toBeInTheDocument();
  });
});
