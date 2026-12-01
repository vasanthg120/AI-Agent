// A saved workflow in the shape the existing Agent Panel draws.
import type { ExecutionAgent, ExecutionAgentStatus, ExecutionView } from '@/types';
import type { Workflow, WorkflowStatus, WorkflowStep, WorkflowStepStatus } from '@/types/workflow';

type Badge = NonNullable<ExecutionAgent['badge']>;

export const WORKFLOW_STATUS: Record<WorkflowStatus, Badge> = {
  planning: { label: 'Planning', variant: 'info' },
  needs_input: { label: 'Needs your answer', variant: 'warning' },
  planned: { label: 'Ready to start', variant: 'neutral' },
  running: { label: 'Running', variant: 'info' },
  awaiting_approval: { label: 'Waiting for your approval', variant: 'warning' },
  paused: { label: 'Paused', variant: 'warning' },
  completed: { label: 'Completed', variant: 'success' },
  partially_completed: { label: 'Partly completed', variant: 'warning' },
  failed: { label: 'Not completed', variant: 'danger' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
};

const STEP: Record<WorkflowStepStatus, { status: ExecutionAgentStatus; badge: Badge }> = {
  pending: { status: 'pending', badge: { label: 'Queued', variant: 'neutral' } },
  approved: { status: 'pending', badge: { label: 'Approved', variant: 'info' } },
  running: { status: 'running', badge: { label: 'Running', variant: 'info' } },
  awaiting_approval: { status: 'waiting', badge: { label: 'Needs approval', variant: 'warning' } },
  needs_input: { status: 'waiting', badge: { label: 'Needs your answer', variant: 'warning' } },
  completed: { status: 'completed', badge: { label: 'Completed', variant: 'success' } },
  partial: { status: 'partial', badge: { label: 'Partial result', variant: 'warning' } },
  failed: { status: 'failed', badge: { label: 'Failed', variant: 'danger' } },
  blocked: { status: 'failed', badge: { label: 'Blocked', variant: 'danger' } },
  rejected: { status: 'failed', badge: { label: 'Rejected', variant: 'neutral' } },
  cancelled: { status: 'failed', badge: { label: 'Cancelled', variant: 'neutral' } },
  // Never shown as done, and never as simply failed.
  unknown: { status: 'partial', badge: { label: 'Outcome unknown', variant: 'danger' } },
};

const FALLBACK = { status: 'pending' as const, badge: { label: 'Unknown state', variant: 'neutral' as const } };

function toAgent(step: WorkflowStep): ExecutionAgent {
  const { status, badge } = STEP[step.status] ?? FALLBACK;
  const notes: string[] = [];
  if (step.requiresApproval) notes.push('Changes something outside HaiVE: needs your approval');
  if (step.status === 'completed' && !step.verified) notes.push('Not backed by a data lookup');
  return {
    id: step.id,
    name: step.title,
    summary: step.completionCriteria ? `Done when: ${step.completionCriteria}` : undefined,
    dependsOn: step.dependsOn,
    status,
    badge,
    attempt: step.attempts > 1 ? step.attempts - 1 : undefined,
    tools: step.tools,
    notes,
    ...(step.specialist ? { specialist: { name: step.specialist, matched: step.selection === 'matched' } } : {}),
  };
}

export function toExecutionView(workflow: Workflow): ExecutionView {
  return { agents: workflow.steps.map(toAgent) };
}

/** Changes on its own, so it has to be read again. */
export const isMoving = (status: WorkflowStatus | undefined): boolean => status === 'running' || status === 'planning';
