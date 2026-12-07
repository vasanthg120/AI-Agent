import { useState } from 'react';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Badge } from '@/components/ui';
import type { ExecutionAgent, ExecutionView } from '@/types';
import {
  agentTree, childrenOf, descendantsOf, displayStatus, formatAgentDuration, formatClock, formatDuration, isFinished, isIncomplete,
  progressSummary, visibleRows, type AgentDisplayStatus,
} from '../executionView';
import { toolLabel } from '../toolLabels';
import styles from './AgentExecutionPanel.module.css';

const STATUS: Record<AgentDisplayStatus | 'stopped', { label: string; variant: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }> = {
  pending: { label: 'Queued', variant: 'neutral' },
  waiting: { label: 'Waiting', variant: 'neutral' },
  running: { label: 'Running', variant: 'info' },
  retrying: { label: 'Retrying', variant: 'warning' },
  completed: { label: 'Completed', variant: 'success' },
  partial: { label: 'Partial result', variant: 'warning' },
  failed: { label: 'Failed', variant: 'danger' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
  stopped: { label: 'Not finished', variant: 'neutral' },
};

const FAILURE_LABELS = {
  budget_exceeded: 'Budget limit reached',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
  dependency_failed: 'Not run: a prerequisite failed',
};

const attention = (verification: NonNullable<ExecutionView['verification']>): string =>
  [
    verification.unresolvedConflicts ? `${verification.unresolvedConflicts} unresolved conflicts` : '',
    verification.approvalsPending ? `${verification.approvalsPending} awaiting your approval` : '',
    verification.unavailable ? `${verification.unavailable} not available` : '',
  ]
    .filter(Boolean)
    .join(' · ');

/** "Started 10:00:01 · Ended 10:00:04 · 3s", from the saved times only. Whatever
 * is unknown is left out, so a running agent never shows an end. */
function timingParts(times: { startedAt?: string | null; completedAt?: string | null; durationMs?: number | null }): string[] {
  const started = formatClock(times.startedAt);
  const ended = formatClock(times.completedAt);
  return [
    started ? `Started ${started}` : '',
    ended ? `Ended ${ended}` : '',
    typeof times.durationMs === 'number' ? formatAgentDuration(times.durationMs) : '',
  ].filter(Boolean);
}

/** The safe facts the stream carries about one agent, for its detail view. */
function AgentDetail({ agent, execution, label }: { agent: ExecutionAgent; execution: ExecutionView; label: string }) {
  const parent = execution.agents.find((a) => a.id === agent.parentId);
  const names = (list: ExecutionAgent[]) => list.map((a) => a.name).join(', ');
  const nested = descendantsOf(execution, agent.id);
  const done = nested.filter((a) => a.status === 'completed');
  const waitingOn = agent.dependsOn.map((id) => execution.agents.find((a) => a.id === id)).filter((a): a is ExecutionAgent => !!a);
  const facts: [string, string][] = [
    ['Role', agent.specialist?.name ?? 'Task agent'],
    ['Task', agent.summary ?? 'No description was shared'],
    ['Delegated by', parent ? parent.name : 'Master agent'],
    ['Status', STATUS[displayStatus(agent)].label],
  ];
  const started = formatClock(agent.startedAt);
  const ended = formatClock(agent.completedAt);
  if (started) facts.push(['Started', started]);
  if (ended) facts.push(['Ended', ended]);
  if (typeof agent.durationMs === 'number') facts.push(['Duration', formatAgentDuration(agent.durationMs)]);
  if (waitingOn.length > 0) facts.push(['Depends on', names(waitingOn)]);
  if (agent.attempt) facts.push(['Retries', String(agent.attempt)]);
  if (agent.tools.length > 0) facts.push(['Lookups used', agent.tools.map((t) => toolLabel(t)).join(' · ')]);
  if (agent.validation) facts.push(['Output format check', agent.validation]);
  if (agent.status === 'failed' && agent.reason) facts.push(['Why it stopped', FAILURE_LABELS[agent.reason]]);
  if (nested.length > 0) facts.push(['Subtasks completed', `${done.length} of ${nested.length}${done.length ? `: ${names(done)}` : ''}`]);
  return (
    <div className={styles.facts} role="group" aria-label={label}>
      <dl className={styles.factList}>
        {facts.map(([term, value]) => (
          <div key={term} className={styles.fact}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className={styles.detail}>The agent&apos;s own output is not streamed here; the master agent combines it into the reply.</p>
    </div>
  );
}

const number = (value: number) => value.toLocaleString('en-US');

const STAGE_LABELS = {
  planning: 'Planning and running tasks',
  verifying: 'Checking the results',
  synthesizing: 'Writing the final answer',
};

export interface AgentExecutionPanelProps {
  execution: ExecutionView;
  /** True while the reply is still being produced. */
  active: boolean;
  // The rest are for a saved workflow shown in the same panel. A chat reply
  // passes none of them.
  title?: string;
  /** Shown instead of the stage worked out from the reply. */
  stageText?: string;
  /** Open until the user closes it, even when nothing is running. */
  defaultOpen?: boolean;
  /** Name what each task depends on, with or without a specialist catalog. */
  showDependencies?: boolean;
  /** More about one task, under its row. */
  renderDetail?: (agentId: string) => ReactNode;
}

export function AgentExecutionPanel({
  execution,
  active,
  title = 'Master agent',
  stageText,
  defaultOpen,
  showDependencies,
  renderDetail,
}: AgentExecutionPanelProps) {
  // Follows the reply (open while it runs) until the user chooses otherwise.
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? (defaultOpen || active);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [inspected, setInspected] = useState<string | null>(null);
  const toggle = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const allRows = agentTree(execution);
  const rows = visibleRows(allRows, collapsed);
  const names = new Map(execution.agents.map((a) => [a.id, a.name]));
  const { verification, budget, catalog } = execution;
  const needsAttention = verification ? attention(verification) : '';
  const finished = isIncomplete(execution) ? 'Finished with incomplete tasks' : 'Finished';
  const ended = execution.interrupted ? 'Interrupted' : finished;
  const stage = active ? STAGE_LABELS[execution.stage ?? 'planning'] : ended;

  return (
    <section className={styles.panel} aria-label="Agent activity">
      <button type="button" className={styles.header} aria-expanded={open} onClick={() => setChoice(!open)}>
        <span className={styles.title}>{title}</span>
        <span className={styles.stage}>{stageText ?? stage}</span>
        {execution.agents.length > 0 && <span className={styles.progress}>{progressSummary(execution)}</span>}
        <span className={styles.toggle}>{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && timingParts(execution).length > 0 && (
        <p className={styles.detail} aria-label="Whole request timing">
          Request: {timingParts(execution).join(' · ')}
        </p>
      )}

      {execution.restricted && (
        <p className={styles.notice}>Agent delegation was unavailable, so this reply uses limited tools.</p>
      )}

      {execution.connectionLost && (
        <p className={styles.notice} role="status">
          The connection dropped, so some updates may be missing.
          {execution.interrupted && ' Reload this conversation to see whether it finished.'}
        </p>
      )}

      {budget?.exceeded && (
        <p className={styles.notice} role="status">
          A spending or usage limit was reached, so some work may not have run.
        </p>
      )}

      {open && rows.length > 0 && (
        <ul className={styles.list}>
          {rows.map(({ agent, level }) => {
            // Once the reply has ended, nothing is still running or waiting.
            const shown = displayStatus(agent);
            const status = agent.badge ?? STATUS[!active && !isFinished(agent.status) ? 'stopped' : shown];
            const subtasks = descendantsOf(execution, agent.id);
            const hasChildren = childrenOf(execution, agent.id).length > 0;
            const isCollapsed = collapsed.has(agent.id);
            const waitingOn =
              active && agent.status === 'waiting'
                ? agent.dependsOn.map((id) => names.get(id)).filter(Boolean).join(', ')
                : '';
            return (
              <li key={agent.id} className={clsx(styles.agent, level > 0 && styles.child)} style={{ marginLeft: `${level}rem` }}>
                <div className={styles.row}>
                  {hasChildren && (
                    <button
                      type="button"
                      className={styles.control}
                      aria-expanded={!isCollapsed}
                      aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${agent.name}`}
                      onClick={() => toggle(agent.id)}
                    >
                      {isCollapsed ? '▸' : '▾'}
                    </button>
                  )}
                  <span className={styles.name}>{agent.name}</span>
                  <Badge variant={status.variant}>{status.label}</Badge>
                  <button
                    type="button"
                    className={styles.control}
                    aria-expanded={inspected === agent.id}
                    aria-label={`Details for ${agent.name}`}
                    onClick={() => setInspected(inspected === agent.id ? null : agent.id)}
                  >
                    Details
                  </button>
                </div>
                {subtasks.length > 0 && (
                  <div className={styles.detail}>
                    {subtasks.length} {subtasks.length === 1 ? 'subtask' : 'subtasks'},{' '}
                    {subtasks.filter((a) => isFinished(a.status)).length} finished
                  </div>
                )}
                {inspected === agent.id && (
                  <AgentDetail agent={agent} execution={execution} label={`Details of ${agent.name}`} />
                )}
                {agent.specialist && (
                  <div className={styles.detail}>
                    {agent.specialist.name}
                    {agent.specialist.matched
                      ? ' · matched to the task'
                      : agent.specialist.confidence && ` · ${agent.specialist.confidence} confidence`}
                  </div>
                )}
                {agent.summary && <div className={styles.detail}>{agent.summary}</div>}
                {timingParts(agent).length > 0 && (
                  <div className={styles.detail} aria-label={`Timing for ${agent.name}`}>
                    {timingParts(agent).join(' · ')}
                  </div>
                )}
                {(catalog || showDependencies) && !waitingOn && agent.dependsOn.length > 0 && (
                  <div className={styles.detail}>
                    Uses results from {agent.dependsOn.map((id) => names.get(id)).filter(Boolean).join(', ')}
                  </div>
                )}
                {agent.status === 'failed' && agent.reason && shown !== 'cancelled' && <div className={styles.detail}>{FAILURE_LABELS[agent.reason]}</div>}
                {waitingOn && <div className={styles.detail}>Waiting for {waitingOn}</div>}
                {!!agent.attempt && <div className={styles.detail}>Retries: {agent.attempt}</div>}
                {agent.tools.length > 0 && <div className={styles.detail}>{agent.tools.map((t) => toolLabel(t)).join(' · ')}</div>}
                {agent.validation && <div className={styles.detail}>Output format check {agent.validation}</div>}
                {agent.notes.map((note, i) => (
                  <div key={i} className={styles.detail}>
                    {note}
                  </div>
                ))}
                {renderDetail?.(agent.id)}
              </li>
            );
          })}
        </ul>
      )}

      {open && !active && !execution.interrupted && execution.agents.length > 0 && (
        <p className={styles.summary}>
          The master agent combined the results of {execution.agents.filter((a) => a.status === 'completed' || a.status === 'partial').length} of{' '}
          {execution.agents.length} agents into the reply.
        </p>
      )}

      {open && catalog && (
        <details className={styles.summary}>
          <summary>Available specialists ({catalog.length})</summary>
          <ul>
            {catalog.map((specialist) => (
              <li key={specialist.name}>
                {specialist.name}: {specialist.capabilities.join(', ')}
              </li>
            ))}
          </ul>
        </details>
      )}

      {budget && (
        <p className={styles.summary}>
          Budget: {budget.percentUsed}% used, {100 - budget.percentUsed}% remaining · {number(budget.tokensUsed)} of{' '}
          {number(budget.tokenLimit)} tokens ({number(budget.inputTokens)} in, {number(budget.outputTokens)} out) ·{' '}
          {budget.modelCalls} of {budget.modelCallLimit} model calls · {formatDuration(budget.elapsedMs)}
        </p>
      )}

      {verification && (
        <p className={styles.summary}>
          Results: {verification.completed} completed, {verification.partial} partial, {verification.failed} not completed
        </p>
      )}

      {needsAttention && <p className={styles.summary}>Needs attention: {needsAttention}</p>}
    </section>
  );
}
