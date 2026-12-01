// Phase 7: agent monitoring and analytics. python-agent
// (app/observability/monitoring) is the only writer of the two monitoring
// collections. Everything here is read-only, over those and over the existing
// execution, billing and approval records.

export const RUNS = 'agent_monitor_runs';
export const FAILURES = 'agent_monitor_failures';

export const EXECUTION_STATUSES = [
  'queued', 'running', 'planning', 'delegating', 'waiting_for_approval', 'verifying',
  'completed', 'partially_completed', 'failed', 'cancelled', 'timed_out', 'interrupted',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

/** Statuses in which work is happening, so silence means something went wrong.
 * Waiting for a person, or not started, is not silence. */
export const WORKING_STATUSES: ExecutionStatus[] = ['running', 'planning', 'delegating', 'verifying'];

export const EXECUTION_TYPES = [
  'chat', 'delegated_chat', 'workflow', 'planner', 'workflow_run', 'background_workflow', 'scheduled_report',
] as const;

/** One run of a workflow. The workflow itself is the execution, so these are
 * left out of execution counts. */
export const SEGMENT_TYPES = ['planner', 'workflow_run'];

export const FAILURE_CATEGORIES = [
  'llm_provider', 'model_timeout', 'rate_limit', 'tool', 'integration', 'permission_denied', 'approval',
  'budget_exhausted', 'delegation', 'specialist', 'workflow', 'planning', 'replanning', 'verification', 'database',
  'redis', 'streaming', 'cancellation', 'background_task', 'scheduled_task', 'internal',
] as const;

export const RECOVERY_STATUSES = ['pending', 'recovered', 'unresolved', 'unknown'] as const;

export const MAX_RANGE_DAYS = 93;
export const DEFAULT_RANGE_DAYS = 7;
export const MAX_PAGE = 1000;
export const MAX_PAGE_SIZE = 100;
/** A list's total is counted only this far. */
export const MAX_COUNT = 10_000;
export const QUERY_TIMEOUT_MS = 20_000;
export const BUILT_IN_AGENT_NAMES: Record<string, string> = {
  default: 'General assistant',
  store_manager: 'Store Manager',
  sales_consultant: 'Sales Consultant',
};

/** The platform switch, read each time so a test can set it. With it off the
 * monitoring routes don't exist (only the status route answers). */
export function monitoringEnabled(): boolean {
  return ['1', 'true', 'yes'].includes((process.env.AGENT_MONITORING_ENABLED ?? '').trim().toLowerCase());
}

/** How long a working execution may be silent before it is shown as
 * interrupted: its process most likely stopped. */
export function staleAfterMs(): number {
  const minutes = Number(process.env.AGENT_MONITORING_STALE_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 5 ? minutes : 15) * 60_000;
}
