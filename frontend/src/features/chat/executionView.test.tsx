import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import socketContractJson from '@/test/chatSocketContract.json?raw';
import { chatService } from '@/services/chatService';
import type { ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import { agentTree, applyExecutionEvent, EMPTY_EXECUTION, hasExecution, progressSummary } from './executionView';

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
    deliver(event: string, payload: unknown) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
  };
});

vi.mock('@/api/socketClient', () => ({ getSocket: () => socket }));

const CONTRACT = JSON.parse(socketContractJson) as [string, unknown][];

const activity = (payload: Record<string, unknown>): [string, unknown] => ['agentActivity', payload];
const created = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  activity({ type: 'agent_created', agent_id: id, agent: name, parent_id: 'dyn-root', ...extra });
const progress = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  activity({ type: 'agent_progress', agent_id: id, agent: id, status, ...extra });

const build = (events: [string, unknown][], from: ExecutionView = EMPTY_EXECUTION) =>
  events.reduce((view, [event, payload]) => applyExecutionEvent(view, event, payload), from);

describe('execution view', () => {
  it('is built from the real socket contract, through the real chat service', () => {
    const views: ExecutionView[] = [];
    chatService.streamReply(
      'conv-1',
      'hello',
      { onChunk: () => undefined, onComplete: () => undefined, onError: () => undefined, onExecution: (v) => views.push(v) },
      false,
    );
    CONTRACT.forEach(([event, payload]) => socket.deliver(event, payload));

    const last = views.at(-1)!;
    expect(last.agents.map((a) => [a.name, a.status, a.tools, a.attempt, a.validation])).toEqual([
      ['CRM lookup', 'completed', ['crm_deal'], 1, 'passed'],
      ['Copy [redacted]', 'failed', [], undefined, undefined],
    ]);
    expect(last.agents[0].summary).toBe('Reviews the pipeline [redacted]');
    expect(last.stage).toBe('verifying');
    expect(last.verification).toEqual({ completed: 1, partial: 0, failed: 0 });
    expect([...socket.listeners.values()].reduce((n, set) => n + set.size, 0)).toBe(0);
  });

  it('shows nothing for a request that was never delegated', () => {
    const view = build([
      activity({ type: 'agent_stage', stage: 'planning' }),
      ['agentDone', { agent: 'crm' }],
      ['progress', { tool: 'crm_deal' }],
    ]);
    expect(hasExecution(view)).toBe(false);
  });

  it('keeps the parent-child hierarchy and counts parallel progress', () => {
    const view = build([
      created('a', 'Sales'),
      created('b', 'Payments'),
      created('c', 'Follow-up', { depends_on: ['a', 'b'] }),
      created('a1', 'Revenue', { parent_id: 'a' }),
      progress('a', 'running'),
      progress('b', 'running'),
      progress('c', 'waiting'),
      progress('a1', 'partial'),
    ]);
    expect(agentTree(view).map((r) => [r.agent.name, r.level])).toEqual([
      ['Sales', 0],
      ['Revenue', 1],
      ['Payments', 0],
      ['Follow-up', 0],
    ]);
    expect(progressSummary(view)).toBe('1 of 4 finished, 2 running');
  });

  it('records collaboration and the restricted fallback', () => {
    const view = build([
      created('a', 'Sales'),
      activity({ type: 'agent_collaboration', agent_id: 'a', agent: 'Sales', kind: 'specialist', status: 'granted' }),
      activity({ type: 'agent_stage', stage: 'restricted_fallback' }),
    ]);
    expect(view.agents[0].notes).toEqual(['Asked for a specialist: granted']);
    expect(view.restricted).toBe(true);
  });

  it('returns the same object for unknown or malformed events', () => {
    const view = build([created('a', 'Sales')]);
    const junk: [string, unknown][] = [
      ['agentActivity', null],
      ['agentActivity', 'text'],
      activity({ type: 'agent_progress', agent_id: 'a', status: 'toString' }),
      progress('missing', 'running'),
      activity({ type: 'agent_created', agent: 'no id' }),
      activity({ type: 'agent_stage', stage: 'secret thoughts' }),
      activity({ type: 'agent_collaboration', agent_id: 'a', kind: 'x', status: 'granted' }),
      ['somethingElse', { agent_id: 'a' }],
      created('a', 'Sales again'),
    ];
    junk.forEach(([event, payload]) => expect(applyExecutionEvent(view, event, payload)).toBe(view));
  });
});

describe('AgentExecutionPanel', () => {
  const view = build([
    created('a', 'Sales analysis', { summary: 'Reviews sales' }),
    created('b', 'Follow-up plan', { depends_on: ['a'] }),
    progress('a', 'running'),
    progress('b', 'waiting'),
    ['progress', { agent_id: 'a', tool: 'crm_deal' }],
    progress('a', 'retrying', { attempt: 1 }),
  ]);

  it('shows each agent, its responsibility, state, dependency and retries while running', () => {
    render(<AgentExecutionPanel execution={view} active />);
    expect(screen.getByText('Master agent')).toBeInTheDocument();
    expect(screen.getByText('Sales analysis')).toBeInTheDocument();
    expect(screen.getByText('Reviews sales')).toBeInTheDocument();
    expect(screen.getByText('Retrying')).toBeInTheDocument();
    expect(screen.getByText('Waiting for Sales analysis')).toBeInTheDocument();
    expect(screen.getByText('Retries: 1')).toBeInTheDocument();
  });

  it('collapses once the reply ends, and never shows an unfinished agent as running', () => {
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.queryByText('Sales analysis')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Master agent/ }));
    expect(screen.getAllByText('Not finished')).toHaveLength(2);
    expect(screen.queryByText('Retrying')).not.toBeInTheDocument();
  });
});
