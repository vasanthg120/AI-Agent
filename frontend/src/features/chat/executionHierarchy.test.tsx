// Phase 8: the hierarchy view in chat: nesting, collapse, per-agent detail,
// cancelled state, and resilience to duplicate or malformed events.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import {
  agentTree, applyExecutionEvent, descendantsOf, displayStatus, EMPTY_EXECUTION, hasExecution, visibleRows,
} from './executionView';

const activity = (payload: Record<string, unknown>): [string, unknown] => ['agentActivity', payload];
const created = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  activity({ type: 'agent_created', agent_id: id, agent: name, ...extra });
const progress = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  activity({ type: 'agent_progress', agent_id: id, agent: id, status, ...extra });
const build = (events: [string, unknown][], from: ExecutionView = EMPTY_EXECUTION) =>
  events.reduce((view, [event, payload]) => applyExecutionEvent(view, event, payload), from);

const recursive = build([
  created('r', 'Research', { summary: 'Finds market data' }),
  created('m', 'Market research', { parent_id: 'r' }),
  created('c', 'Competitor analysis', { parent_id: 'm', depends_on: ['m'] }),
  created('crm', 'CRM lookup', { specialist: 'CRM Specialist', selection: 'matched' }),
  created('rep', 'Report', { depends_on: ['r', 'crm'] }),
  progress('r', 'running'),
  progress('m', 'running'),
  progress('c', 'waiting'),
  progress('crm', 'running'),
  progress('rep', 'waiting'),
  ['agentDone', { agent_id: 'm' }],
]);

describe('hierarchy model', () => {
  it('nests recursive children and counts every descendant', () => {
    expect(agentTree(recursive).map((r) => [r.agent.name, r.level])).toEqual([
      ['Research', 0], ['Market research', 1], ['Competitor analysis', 2], ['CRM lookup', 0], ['Report', 0],
    ]);
    expect(descendantsOf(recursive, 'r').map((a) => a.id)).toEqual(['m', 'c']);
  });

  it('hides everything below a collapsed agent and nothing else', () => {
    const rows = agentTree(recursive);
    expect(visibleRows(rows, new Set(['r'])).map((r) => r.agent.id)).toEqual(['r', 'crm', 'rep']);
    expect(visibleRows(rows, new Set(['m'])).map((r) => r.agent.id)).toEqual(['r', 'm', 'crm', 'rep']);
    expect(visibleRows(rows, new Set())).toBe(rows);
  });

  it('survives a parent cycle without looping', () => {
    const cyclic = build([created('a', 'A', { parent_id: 'b' }), created('b', 'B', { parent_id: 'a' })]);
    expect(descendantsOf(cyclic, 'a').length).toBeLessThanOrEqual(2);
    expect(agentTree(cyclic).length).toBeLessThanOrEqual(2);
  });

  it('shows a task stopped on purpose as cancelled, not failed', () => {
    const view = build([created('a', 'A'), progress('a', 'failed', { reason: 'cancelled' })]);
    expect(displayStatus(view.agents[0])).toBe('cancelled');
    const other = build([created('a', 'A'), progress('a', 'failed', { reason: 'timed_out' })]);
    expect(displayStatus(other.agents[0])).toBe('failed');
  });

  it('ignores duplicate creation and replayed progress', () => {
    const once = build([created('a', 'A'), progress('a', 'running')]);
    const twice = build([created('a', 'A'), progress('a', 'running'), created('a', 'A'), progress('a', 'running')]);
    expect(twice.agents).toEqual(once.agents);
    expect(twice.agents).toHaveLength(1);
  });

  it('treats empty and malformed data as nothing to show', () => {
    expect(hasExecution(EMPTY_EXECUTION)).toBe(false);
    const view = build([
      ['agentActivity', { type: 'agent_created', agent_id: 5, agent: {} }],
      ['agentActivity', { type: 'agent_report', agents: 'nope' }],
      ['agentActivity', { type: 'agent_report', agents: [null, 3, { agent_id: 'x', status: 'weird' }] }],
    ]);
    expect(view.agents).toEqual([]);
  });
});

describe('hierarchy panel', () => {
  it('collapses and expands a parent, with a subtask count', () => {
    render(<AgentExecutionPanel execution={recursive} active />);
    expect(screen.getByText('Competitor analysis')).toBeInTheDocument();
    expect(screen.getByText('2 subtasks, 1 finished')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Research' }));
    expect(screen.queryByText('Market research')).not.toBeInTheDocument();
    expect(screen.queryByText('Competitor analysis')).not.toBeInTheDocument();
    expect(screen.getByText('CRM lookup')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Research' }));
    expect(screen.getByText('Competitor analysis')).toBeInTheDocument();
  });

  it('opens one agent detail with parent, dependency and subtasks, and no raw output', () => {
    render(<AgentExecutionPanel execution={recursive} active />);
    fireEvent.click(screen.getByRole('button', { name: 'Details for Research' }));
    const detail = screen.getByRole('group', { name: 'Details of Research' });
    expect(within(detail).getByText('Finds market data')).toBeInTheDocument();
    expect(within(detail).getByText('Master agent')).toBeInTheDocument();
    expect(within(detail).getByText('1 of 2: Market research')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details for Competitor analysis' }));
    const nested = screen.getByRole('group', { name: 'Details of Competitor analysis' });
    // Parent and prerequisite are both Market research.
    expect(within(nested).getAllByText('Market research', { selector: 'dd' })).toHaveLength(2);
    expect(screen.queryByRole('group', { name: 'Details of Research' })).not.toBeInTheDocument();
  });

  it('labels a cancelled task and says how the master agent combined results', () => {
    const view = build([
      created('a', 'Alpha'), created('b', 'Beta'),
      ['agentDone', { agent_id: 'a' }],
      progress('b', 'failed', { reason: 'cancelled' }),
    ]);
    render(<AgentExecutionPanel execution={view} active={false} defaultOpen />);
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    expect(screen.getByText(/combined the results of 1 of 2 agents/)).toBeInTheDocument();
  });

  it('renders an empty hierarchy without rows or a combined-results note', () => {
    render(<AgentExecutionPanel execution={EMPTY_EXECUTION} active={false} defaultOpen />);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText(/combined the results/)).not.toBeInTheDocument();
  });

  it('renders a long agent list as plain list items that wrap on narrow screens', () => {
    const many = build(Array.from({ length: 30 }, (_, i) => created(`x${i}`, `Agent ${i}`)));
    const { container } = render(<AgentExecutionPanel execution={many} active />);
    expect(container.querySelectorAll('li')).toHaveLength(30);
  });
});
