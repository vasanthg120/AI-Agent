import { useState } from 'react';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Badge } from '@/components/ui';
import type { ExecutionAgentStatus, ExecutionView } from '@/types';
import { agentTree, formatDuration, isFinished, isIncomplete, progressSummary } from '../executionView';
import { toolLabel } from '../toolLabels';
import styles from './AgentExecutionPanel.module.css';

const STATUS: Record<ExecutionAgentStatus | 'stopped', { label: string; variant: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }> = {
  pending: { label: 'Queued', variant: 'neutral' },
  waiting: { label: 'Waiting', variant: 'neutral' },
  running: { label: 'Running', variant: 'info' },
  retrying: { label: 'Retrying', variant: 'warning' },
  completed: { label: 'Completed', variant: 'success' },
  partial: { label: 'Partial result', variant: 'warning' },
  failed: { label: 'Failed', variant: 'danger' },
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
  const rows = agentTree(execution);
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
            const status = agent.badge ?? STATUS[!active && !isFinished(agent.status) ? 'stopped' : agent.status];
            const waitingOn =
              active && agent.status === 'waiting'
                ? agent.dependsOn.map((id) => names.get(id)).filter(Boolean).join(', ')
                : '';
            return (
              <li key={agent.id} className={clsx(styles.agent, level > 0 && styles.child)} style={{ marginLeft: `${level}rem` }}>
                <div className={styles.row}>
                  <span className={styles.name}>{agent.name}</span>
                  <Badge variant={status.variant}>{status.label}</Badge>
                </div>
                {agent.specialist && (
                  <div className={styles.detail}>
                    {agent.specialist.name}
                    {agent.specialist.matched
                      ? ' · matched to the task'
                      : agent.specialist.confidence && ` · ${agent.specialist.confidence} confidence`}
                  </div>
                )}
                {agent.summary && <div className={styles.detail}>{agent.summary}</div>}
                {(catalog || showDependencies) && !waitingOn && agent.dependsOn.length > 0 && (
                  <div className={styles.detail}>
                    Uses results from {agent.dependsOn.map((id) => names.get(id)).filter(Boolean).join(', ')}
                  </div>
                )}
                {agent.status === 'failed' && agent.reason && <div className={styles.detail}>{FAILURE_LABELS[agent.reason]}</div>}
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
