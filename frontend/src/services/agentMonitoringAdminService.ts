// Agent monitoring and analytics (HaiVE platform admins only). Read-only.

import { adminAxiosClient } from '@/api/adminAxiosClient';

export type MonitoringFilters = Record<string, string | number | undefined>;

export const EXECUTION_STATUSES = [
  'queued', 'running', 'planning', 'delegating', 'waiting_for_approval', 'verifying',
  'completed', 'partially_completed', 'failed', 'cancelled', 'timed_out', 'interrupted',
] as const;

export const FAILURE_CATEGORIES = [
  'llm_provider', 'model_timeout', 'rate_limit', 'tool', 'integration', 'permission_denied', 'approval',
  'budget_exhausted', 'delegation', 'specialist', 'workflow', 'planning', 'replanning', 'verification', 'database',
  'redis', 'streaming', 'cancellation', 'background_task', 'scheduled_task', 'internal',
] as const;

export interface Page<T> {
  page: number;
  pageSize: number;
  total: number;
  totalIsCapped: boolean;
  items: T[];
}

export interface ExecutionBudget {
  unit: string;
  limit: number | null;
  consumed: number | null;
  remaining: number | null;
  tokensUsed?: number | null;
  modelCalls?: number | null;
}

export interface ExecutionRow {
  executionId: string;
  parentExecutionId: string | null;
  organizationId: string;
  organizationName: string;
  userId: string;
  userName: string;
  agentId: string;
  agentName: string;
  executionType: string;
  status: string;
  stale: boolean;
  statusReason: string | null;
  currentTask: string | null;
  progress: { done: number; total: number; unit: string } | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  provider: string | null;
  model: string | null;
  lastTool: string | null;
  retryCount: number;
  replanCount: number;
  delegationDepth: number;
  approvalStatus: string | null;
  approvalWaitMs: number;
  budget: ExecutionBudget | null;
  error: { category: string; errorCode: string; message: string } | null;
  langfuseTraceId: string | null;
  langfuseTraceUrl: string | null;
}

export interface AgentNode {
  agentId: string;
  name: string;
  specialist?: string;
  status: string;
  task?: string;
  attempt?: number;
  failureReason?: string | null;
  children: AgentNode[];
}

export interface FailureRow {
  errorId: string;
  executionId: string;
  organizationId: string;
  organizationName?: string;
  agentId: string;
  agentName: string;
  specialist: string;
  provider: string;
  model: string;
  tool: string;
  category: string;
  errorType: string;
  errorCode: string;
  statusCode: number | null;
  message: string;
  occurrences: number;
  retryCount: number;
  recoveryStatus: string;
  taskCompleted: boolean | null;
  /** Where it was caught. */
  source?: string;
  createdAt: string;
  lastSeenAt: string;
  langfuseTraceId: string | null;
}

export interface ExecutionDetail {
  execution: ExecutionRow;
  parent: ExecutionRow | null;
  children: ExecutionRow[];
  agentTree: AgentNode[];
  activity: {
    at: string; kind: string; name: string; status: string; provider?: string; model?: string; latencyMs?: number;
  }[];
  failures: FailureRow[];
  usage: {
    provider: string; model: string; calls: number; failedCalls: number; inputTokens: number; outputTokens: number;
    providerCostUsd: number;
  }[];
  credits: { reservationStatus: string; heldCredits: number; chargedCredits: number | null } | null;
  approvals: { tool: string; category?: string; status: string; createdAt: string; decidedAt: string | null }[];
}

export interface Outcomes {
  total: number;
  finished: number;
  completed: number;
  partiallyCompleted: number;
  failed: number;
  timedOut: number;
  cancelled: number;
  successRate: number | null;
  failureRate: number | null;
  averageDurationMs: number | null;
  medianDurationMs: number | null;
  averageRetries: number | null;
  replanningRate: number | null;
}

export interface PerformanceSummary {
  totals: Outcomes | null;
  agents: (Outcomes & { agentId: string; agentName: string; utilizationShare: number | null })[];
  specialists: {
    specialist: string; tasks: number; completed: number; partiallyCompleted: number; failed: number; retries: number;
    successRate: number | null; failureRate: number | null; averageDurationMs: number | null;
  }[];
  trend: (Outcomes & { date: string })[];
  providers: { provider: string; calls: number; failed: number; successRate: number | null; averageLatencyMs: number | null }[];
  tools: { tool: string; calls: number; blocked: number; failed: number; successRate: number | null; averageLatencyMs: number | null }[];
  delegation: { finished: number; completed: number; successRate: number | null };
  workflows: { finished: number; completed: number; completionRate: number | null };
  approvals: { decidedRequests: number; averageDecisionMs: number | null; workflowsThatWaited: number; averageExecutionWaitMs: number | null };
  taskCompletion: { completed: number; partial: number; failed: number };
  automatedVerification: { reviewed: number; objectiveMet: number; notReviewed: number };
  userFeedback: { accepted: number; rejected: number };
  filtersNotAppliedToProvidersAndTools: string[];
}

export interface UsageRow {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  providerCostUsd: number;
  unpricedCalls: number;
  callsWithoutUsage: number;
}

export interface CostSummary {
  totals: UsageRow | null;
  byProvider: (UsageRow & { provider: string })[];
  byModel: (UsageRow & { provider: string; model: string })[];
  byOrganization: (UsageRow & { organizationId: string; organizationName: string })[];
  byUser: (UsageRow & { userId: string; userName: string })[];
  byAgent: (UsageRow & { agentId: string | null; agentName: string })[];
  bySpecialist: (UsageRow & { specialist: string })[];
  byWorkflow: (UsageRow & { workflowId: string; status: string })[];
  byExecutionLevel: (UsageRow & { level: string })[];
  daily: (UsageRow & { date: string })[];
  monthly: (UsageRow & { month: string })[];
  failedCallUsage: UsageRow | null;
  retryUsage: { retriedCalls: number; retries: number; costOfRetriedCallsUsd: number; unconfirmedUpperBoundUsd: number };
  billingCoverage: (UsageRow & { bucket: string; label: string; billed: string; requests: number | null })[];
  customerCredits: {
    charged: { credits: number; transactions: number };
    chargedDaily: { date: string; credits: number }[];
    reserved: { openHolds: number; openHeldCredits: number };
    settled: { reservations: number; settledCredits: number };
    released: { reservations: number; releasedHeldCredits: number };
  };
  providerCostComparison: {
    providers: { provider: string; estimatedCostUsd: number; actualCostUsd: number | null; actualAsOf: string | null; differenceUsd: number | null }[];
  } | null;
  notes: string[];
}

export interface Reconciliation {
  requestsCompared: number;
  truncated: boolean;
  counts: Record<string, number>;
  issues: { type: string; requestId: string; organizationId: string; detail: Record<string, unknown> }[];
  issuesPerTypeLimit: number;
}

export interface FailureCounts {
  records: number;
  occurrences: number;
  recovered: number;
  unresolved: number;
  pending: number;
  recoveryRate: number | null;
}

export interface FailureSummary {
  totals: FailureCounts | null;
  affectedExecutions: number;
  byCategory: (FailureCounts & { category: string })[];
  byProvider: (FailureCounts & { provider: string })[];
  byAgent: (FailureCounts & { agentId: string; agentName: string })[];
  byTool: (FailureCounts & { tool: string })[];
  repeated: (FailureCounts & { category: string; errorCode: string; provider: string; tool: string; executions: number })[];
  daily: (FailureCounts & { date: string })[];
  monthly: (FailureCounts & { month: string })[];
  notes: string[];
}

export interface FailureDetail {
  failure: FailureRow;
  execution: { executionId: string; executionType: string; status: string; startedAt: string; langfuseTraceUrl: string | null } | null;
  related: FailureRow[];
}

export interface ObservabilitySummary {
  configuration: {
    enabled: boolean;
    configured: boolean;
    baseUrl: string;
    environment: string;
    samplingRate: number;
    captureInputOutput: boolean;
    connectionStatus: string;
    lastTestedAt: string | null;
    lastError: string | null;
  };
  availability: { modelCalls: number; tracedCalls: number; tracedShare: number | null; daily: { date: string; calls: number; traced: number }[] };
}

export interface TraceRow {
  executionId: string;
  organizationId: string;
  organizationName: string;
  executionType: string;
  status: string;
  createdAt: string;
  langfuseTraceId: string;
  langfuseTraceUrl: string | null;
}

const BASE = '/agent-monitoring/admin';

async function get<T>(path: string, params?: MonitoringFilters): Promise<T> {
  return (await adminAxiosClient.get<T>(`${BASE}${path}`, { params })).data;
}

export const agentMonitoringAdminService = {
  status: () => get<{ enabled: boolean }>('/status'),
  executions: (filters: MonitoringFilters) => get<Page<ExecutionRow>>('/executions', filters),
  overview: (filters: MonitoringFilters) =>
    get<{ byStatus: Record<string, number>; now: { working: number; waitingForApproval: number } }>('/executions/overview', filters),
  execution: (executionId: string, organizationId: string) =>
    get<ExecutionDetail>(`/executions/${encodeURIComponent(executionId)}`, { organizationId }),
  performance: (filters: MonitoringFilters) => get<PerformanceSummary>('/performance', filters),
  costs: (filters: MonitoringFilters) => get<CostSummary>('/costs', filters),
  reconciliation: (filters: MonitoringFilters) => get<Reconciliation>('/costs/reconciliation', filters),
  failureSummary: (filters: MonitoringFilters) => get<FailureSummary>('/failures/summary', filters),
  failures: (filters: MonitoringFilters) => get<Page<FailureRow>>('/failures', filters),
  failure: (errorId: string) => get<FailureDetail>(`/failures/${encodeURIComponent(errorId)}`),
  observability: (filters: MonitoringFilters) => get<ObservabilitySummary>('/observability', filters),
  traces: (filters: MonitoringFilters) => get<Page<TraceRow>>('/observability/traces', filters),
};
