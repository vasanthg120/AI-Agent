import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Badge, Button } from '@/components/ui';
import type { Workflow, WorkflowStep } from '@/types/workflow';
import { toExecutionView, WORKFLOW_STATUS } from '../workflowView';
import { AgentExecutionPanel } from './AgentExecutionPanel';
import styles from './Workflow.module.css';

export interface WorkflowActions {
  start: () => void;
  cancel: () => void;
  retry: (stepId?: string, confirmNotPerformed?: boolean) => void;
  answer: (answers: { index: number; answer: string }[]) => void;
  decide: (stepId: string, decision: 'approve' | 'reject', payloadHash: string, allowRepeat: boolean) => void;
  feedback: (accepted: boolean) => void;
}

interface Props {
  workflow: Workflow;
  actions: WorkflowActions;
  /** A request is in flight: nothing can be pressed twice. */
  busy: boolean;
}

const show = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** Everything that will be sent, in full. Approving it sends exactly this. */
function Approval({ step, actions, busy }: { step: WorkflowStep } & Omit<Props, 'workflow'>) {
  const [allowRepeat, setAllowRepeat] = useState(false);
  const action = step.action!;
  const expired = step.approval?.expired === true;
  return (
    <div className={styles.approval} role="group" aria-label={`Approval for ${step.title}`}>
      <strong>{action.label}</strong>
      <dl className={styles.payload}>
        {Object.entries(action.input ?? {}).map(([name, value]) => (
          <div key={name}>
            <dt>{name.replace(/_/g, ' ')}</dt>
            <dd>{show(value)}</dd>
          </div>
        ))}
      </dl>
      {action.warnings.map((warning) => (
        <p key={warning} className={styles.warning}>
          {warning}
        </p>
      ))}
      {action.repeatRequired && (
        <label className={styles.repeat}>
          <input type="checkbox" checked={allowRepeat} onChange={(e) => setAllowRepeat(e.target.checked)} />
          Yes, do it again
        </label>
      )}
      {expired && <p className={styles.warning}>This request expired. Approving it asks you to review it again.</p>}
      <div className={styles.buttons}>
        <Button
          size="sm"
          disabled={busy || !action.payloadHash || (action.repeatRequired && !allowRepeat)}
          onClick={() => actions.decide(step.id, 'approve', action.payloadHash!, allowRepeat)}
        >
          Approve
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !action.payloadHash}
          onClick={() => actions.decide(step.id, 'reject', action.payloadHash!, false)}
        >
          Reject
        </Button>
      </div>
    </div>
  );
}

function StepDetail({ step, actions, busy }: { step: WorkflowStep } & Omit<Props, 'workflow'>) {
  return (
    <>
      {step.failure && step.status !== 'completed' && <p className={styles.warning}>{step.failure.message}</p>}
      {step.blockers.map((blocker) => (
        <p key={blocker} className={styles.muted}>
          Reported: {blocker}
        </p>
      ))}
      {step.status === 'awaiting_approval' && step.action && <Approval step={step} actions={actions} busy={busy} />}
      {step.status === 'unknown' && (
        <div className={styles.buttons}>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => actions.retry(step.id, true)}>
            I checked: it didn’t happen. Prepare it again
          </Button>
        </div>
      )}
      {step.result && (
        <details className={styles.result}>
          <summary>Result</summary>
          <div className={styles.markdown}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{step.result}</ReactMarkdown>
          </div>
        </details>
      )}
    </>
  );
}

function Questions({ workflow, actions, busy }: Props) {
  const open = workflow.questions.filter((q) => q.blocking && q.answer === null);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  if (open.length === 0) return null;
  const ready = open.every((q) => drafts[q.index]?.trim());
  return (
    <form
      className={styles.block}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) actions.answer(open.map((q) => ({ index: q.index, answer: drafts[q.index].trim() })));
      }}
    >
      {open.map((q) => (
        <label key={q.index} className={styles.question}>
          {q.question}
          <textarea
            rows={2}
            maxLength={2000}
            value={drafts[q.index] ?? ''}
            onChange={(e) => setDrafts((current) => ({ ...current, [q.index]: e.target.value }))}
          />
        </label>
      ))}
      <Button size="sm" type="submit" disabled={busy || !ready}>
        Send answers
      </Button>
    </form>
  );
}

function Plan({ workflow }: { workflow: Workflow }) {
  const { understanding, requirements, estimate } = workflow;
  const unmet = requirements?.unmetCapabilities ?? [];
  return (
    <>
      {understanding && understanding.objectives.length > 0 && (
        <details className={styles.block}>
          <summary>What was understood</summary>
          <ul>
            {understanding.objectives.map((objective) => (
              <li key={objective}>{objective}</li>
            ))}
          </ul>
          {understanding.expectedOutcomes.length > 0 && <p>Expected: {understanding.expectedOutcomes.join('; ')}</p>}
          {understanding.constraints.length > 0 && <p>Constraints: {understanding.constraints.join('; ')}</p>}
          <p>Priority: {understanding.priority}</p>
          {understanding.deadline && (
            <p>
              Deadline: {understanding.deadline}
              {understanding.deadlinePassed && ' (already passed)'}
            </p>
          )}
        </details>
      )}
      {unmet.length > 0 && (
        <p className={styles.warning}>Not available: {unmet.map((u) => `${u.name} (${u.reason})`).join('; ')}</p>
      )}
      {estimate && workflow.status === 'planned' && (
        <p className={estimate.withinBudget ? styles.muted : styles.warning}>
          Estimate: about {estimate.modelCalls} model calls and {estimate.tokens.toLocaleString('en-US')} tokens,{' '}
          {estimate.percentOfBudget}% of this workflow’s budget.
          {!estimate.withinBudget && ' It may stop before finishing.'}
        </p>
      )}
    </>
  );
}

export function WorkflowDetail({ workflow, actions, busy }: Props) {
  const status = WORKFLOW_STATUS[workflow.status] ?? { label: workflow.status, variant: 'neutral' as const };
  const steps = new Map(workflow.steps.map((s) => [s.id, s]));
  const current = workflow.steps.filter((s) => s.status === 'running').map((s) => s.title);
  const { budget, progress } = workflow;
  return (
    <div className={styles.detail}>
      <p className={styles.goal}>{workflow.goal}</p>
      <div className={styles.statusRow}>
        <Badge variant={status.variant}>{status.label}</Badge>
        {progress.total > 0 && (
          <span className={styles.muted}>
            {progress.done} of {progress.total} steps done
          </span>
        )}
      </div>
      {workflow.statusText && <p role="status">{workflow.statusText}</p>}
      {current.length > 0 && <p className={styles.muted}>Now: {current.join(', ')}</p>}
      {workflow.cancelRequested && <p role="status">Stopping…</p>}

      <Plan workflow={workflow} />
      <Questions workflow={workflow} actions={actions} busy={busy} />

      {workflow.steps.length > 0 && (
        <AgentExecutionPanel
          execution={toExecutionView(workflow)}
          active={workflow.status === 'running'}
          title="Execution plan"
          stageText={status.label}
          defaultOpen
          showDependencies
          renderDetail={(id) => {
            const step = steps.get(id);
            return step ? <StepDetail step={step} actions={actions} busy={busy} /> : null;
          }}
        />
      )}

      <div className={styles.buttons}>
        {workflow.can.start && (
          <Button size="sm" disabled={busy} onClick={actions.start}>
            {workflow.status === 'paused' ? 'Resume' : 'Start'}
          </Button>
        )}
        {workflow.can.retry && workflow.status !== 'paused' && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => actions.retry()}>
            Retry what failed
          </Button>
        )}
        {workflow.can.cancel && (
          <Button size="sm" variant="ghost" disabled={busy || workflow.cancelRequested} onClick={actions.cancel}>
            Cancel
          </Button>
        )}
      </div>

      {budget.runsUsed > 0 && (
        <p className={styles.muted}>
          Budget: {budget.percentUsed}% used · {budget.tokensUsed.toLocaleString('en-US')} tokens · {budget.modelCalls} model
          calls · {budget.runsUsed} of {budget.runLimit} runs
        </p>
      )}

      {workflow.revisions.length > 0 && (
        <details className={styles.block}>
          <summary>Plan changes ({workflow.revisions.length})</summary>
          <ul>
            {workflow.revisions.map((revision, i) => (
              <li key={i}>{revision.detail}</li>
            ))}
          </ul>
        </details>
      )}

      {workflow.recovery.length > 0 && (
        <details className={styles.block}>
          <summary>Recovery history ({workflow.recovery.length})</summary>
          <ul>
            {workflow.recovery.map((entry, i) => (
              <li key={i}>
                {entry.stepId && steps.get(entry.stepId) ? `${steps.get(entry.stepId)!.title}: ` : ''}
                {entry.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      {workflow.finalResult && (
        <section aria-label="Final result" className={styles.final}>
          <div className={styles.markdown}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{workflow.finalResult}</ReactMarkdown>
          </div>
        </section>
      )}

      {workflow.can.feedback && (
        <div className={styles.buttons}>
          <span className={styles.muted}>Is this result right?</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => actions.feedback(true)}>
            Yes
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => actions.feedback(false)}>
            No
          </Button>
        </div>
      )}
    </div>
  );
}
