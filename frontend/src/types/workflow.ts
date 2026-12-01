// A saved multi-step workflow, as python-agent/app/agent/autonomy/views.py sends
// it. No money is ever included.

export type WorkflowStatus =
  | 'planning'
  | 'needs_input'
  | 'planned'
  | 'running'
  | 'awaiting_approval'
  | 'paused'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

export type WorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'blocked'
  | 'awaiting_approval'
  | 'approved'
  | 'needs_input'
  | 'rejected'
  | 'cancelled'
  | 'unknown';

export interface WorkflowAction {
  tool: string;
  label: string;
  /** Exactly what will be sent. Null until it has been prepared. */
  input: Record<string, unknown> | null;
  payloadHash: string | null;
  warnings: string[];
  outcome: 'succeeded' | 'not_performed' | 'unknown' | null;
  repeatRequired: boolean;
}

export interface WorkflowStep {
  id: string;
  title: string;
  task: string;
  kind: 'read' | 'action';
  status: WorkflowStepStatus;
  specialist: string | null;
  selection: string | null;
  tools: string[];
  dependsOn: string[];
  requiresApproval: boolean;
  completionCriteria: string;
  result: string;
  failure: { category: string; message: string } | null;
  attempts: number;
  verified: boolean;
  action: WorkflowAction | null;
  approval: { decision: 'approve' | 'reject' | null; expiresAt: number; expired: boolean } | null;
  blockers: string[];
}

export interface WorkflowSummary {
  id: string;
  goal: string;
  status: WorkflowStatus;
  progress: { done: number; total: number };
  createdAt: number;
  updatedAt: number;
}

export interface Workflow extends WorkflowSummary {
  statusText: string;
  understanding: {
    objectives: string[];
    expectedOutcomes: string[];
    constraints: string[];
    deadline: string | null;
    deadlinePassed: boolean;
    priority: string;
  } | null;
  requirements: { unmetCapabilities: { id: string; name: string; reason: string }[] } | null;
  estimate: { modelCalls: number; tokens: number; percentOfBudget: number; withinBudget: boolean } | null;
  questions: { index: number; question: string; blocking: boolean; answer: string | null }[];
  steps: WorkflowStep[];
  revisions: { at: number; reason: string; detail: string }[];
  recovery: { at: number; stepId: string | null; kind: string; detail: string }[];
  budget: { percentUsed: number; tokensUsed: number; modelCalls: number; runsUsed: number; runLimit: number };
  finalResult: string;
  feedback: { accepted: boolean } | null;
  cancelRequested: boolean;
  can: { start: boolean; retry: boolean; cancel: boolean; feedback: boolean };
}
