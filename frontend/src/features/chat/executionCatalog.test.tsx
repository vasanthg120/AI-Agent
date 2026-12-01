import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ExecutionView } from '@/types';
import { AgentExecutionPanel } from './components/AgentExecutionPanel';
import { applyExecutionEvent, EMPTY_EXECUTION, hasExecution, isIncomplete } from './executionView';

const activity = (payload: Record<string, unknown>) => payload;
const build = (events: Record<string, unknown>[], from: ExecutionView = EMPTY_EXECUTION) =>
  events.reduce((view, payload) => applyExecutionEvent(view, 'agentActivity', payload), from);

const catalog = activity({
  type: 'agent_catalog',
  specialists: [{ name: 'Finance Specialist', capabilities: ['Quoted values'] }, { capabilities: ['x'] }, null],
});
const totals = activity({
  type: 'agent_created', agent_id: 'a', agent: 'Totals', specialist: 'Finance Specialist', selection: 'planner', confidence: 'high',
});
const report = activity({
  type: 'agent_created', agent_id: 'b', agent: 'Report', depends_on: ['a'], specialist: 'Document Specialist', selection: 'matched',
});

describe('specialists in the execution panel', () => {
  it('does not show a panel for the catalog alone', () => {
    const view = build([catalog]);
    expect(view.catalog).toEqual([{ name: 'Finance Specialist', capabilities: ['Quoted values'] }]);
    expect(hasExecution(view)).toBe(false);
  });

  it('shows the chosen specialists, how they were chosen, dependencies and what is available', () => {
    render(<AgentExecutionPanel execution={build([catalog, totals, report])} active />);
    expect(screen.getByText('Finance Specialist · high confidence')).toBeInTheDocument();
    expect(screen.getByText('Document Specialist · matched to the task')).toBeInTheDocument();
    expect(screen.getByText('Uses results from Totals')).toBeInTheDocument();
    expect(screen.getByText('Available specialists (1)')).toBeInTheDocument();
    expect(screen.getByText('Finance Specialist: Quoted values')).toBeInTheDocument();
  });

  it('shows what still needs attention in the finished result', () => {
    const view = build([
      totals,
      activity({ type: 'agent_verification', completed: 1, partial: 0, failed: 0, unresolved_conflicts: 1, approvals_pending: 2, unavailable: 1 }),
    ]);
    render(<AgentExecutionPanel execution={view} active={false} />);
    expect(screen.getByText('Needs attention: 1 unresolved conflicts · 2 awaiting your approval · 1 not available')).toBeInTheDocument();
  });

  it('rebuilds a specialist from the final report when its creation was missed, without duplicating rows', () => {
    const entry = { agent_id: 'a', agent: 'Totals', status: 'done', specialist: 'Finance Specialist', selection: 'planner' };
    const final = activity({ type: 'agent_report', agents: [entry] });
    const rebuilt = build([final, final]);
    expect(rebuilt.agents).toHaveLength(1);
    expect(rebuilt.agents[0].specialist?.name).toBe('Finance Specialist');
    expect(build([totals, totals, final]).agents).toHaveLength(1);
  });

  it('is unchanged for events without the new fields', () => {
    const view = build([
      activity({ type: 'agent_created', agent_id: 'a', agent: 'Totals' }),
      activity({ type: 'agent_created', agent_id: 'b', agent: 'Report', depends_on: ['a'] }),
      activity({ type: 'agent_progress', agent_id: 'a', agent: 'Totals', status: 'partial' }),
      activity({ type: 'agent_verification', completed: 1, partial: 1, failed: 0 }),
    ]);
    expect(view.verification).toEqual({ completed: 1, partial: 1, failed: 0 });
    expect(view.agents[0]).not.toHaveProperty('specialist');
    expect(isIncomplete(view)).toBe(true);
    render(<AgentExecutionPanel execution={view} active />);
    expect(screen.queryByText(/Uses results from|Available specialists|Needs attention/)).not.toBeInTheDocument();
  });
});
