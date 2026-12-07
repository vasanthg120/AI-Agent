// Frames python-agent's /chat/stream sends before its terminal done/error frame.
// The dynamic-agent ones are defined (and already sanitised) in
// python-agent/app/agent/dynamic/stream_events.py; they are rebuilt here from
// the same safe fields, so nothing else can reach a browser through them.

export type AgentActivityType = 'agent_created' | 'agent_progress' | 'validation' | 'agent_collaboration';

// Events about the whole delegated request rather than one sub-agent.
export type RequestActivityType = 'agent_stage' | 'agent_verification' | 'agent_budget' | 'agent_report' | 'agent_catalog';

/** A specialist available to this user for this request: names only. */
export interface CatalogSpecialist {
  name: string;
  capabilities: string[];
}

/** One sub-agent's final state in an agent_report. */
export interface AgentReportEntry {
  agent: string;
  agent_id: string;
  status: string;
  reason?: string;
  attempt?: number;
  parent_id?: string;
  depends_on?: string[];
  summary?: string;
  specialist?: string;
  selection?: string;
  confidence?: string;
}

/** python-agent's request ids are uuid4 strings. Anything else is dropped
 * rather than stored, so a malformed value can never reach a query or a page. */
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

export function safeRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && REQUEST_ID.test(value) ? value : undefined;
}

export interface StreamEvent {
  // request_started (Phase 8.3): python-agent's first frame, naming the turn.
  type: 'delta' | 'progress' | 'reasoning' | 'plan' | 'agent_done' | 'reflecting' | 'request_started' | AgentActivityType | RequestActivityType;
  request_id?: string;
  text?: string;
  tool?: string;
  agents?: string[];
  agent?: string;
  reason?: string;
  agent_id?: string;
  status?: string;
  depth?: number;
  attempt?: number;
  parent_id?: string;
  depends_on?: string[];
  summary?: string;
  kind?: string;
  stage?: string;
  completed?: number;
  partial?: number;
  failed?: number;
  // agent_budget: shares and counts only, never money.
  percent_used?: number;
  tokens_used?: number;
  token_limit?: number;
  model_calls?: number;
  model_call_limit?: number;
  input_tokens?: number;
  output_tokens?: number;
  elapsed_ms?: number;
  exceeded?: boolean;
  report?: AgentReportEntry[];
  // Present only when the capability registry and specialists are on.
  specialist?: string;
  selection?: string;
  confidence?: string;
  specialists?: CatalogSpecialist[];
  conflicts?: number;
  unresolved_conflicts?: number;
  approvals_pending?: number;
  unavailable?: number;
}

// Existing event types are relayed exactly as received.
const LEGACY_TYPES = new Set(['delta', 'progress', 'reasoning', 'plan', 'agent_done', 'reflecting']);

const ACTIVITY_STATUSES: Record<AgentActivityType, readonly string[]> = {
  agent_created: [],
  agent_progress: ['waiting', 'running', 'retrying', 'partial', 'failed'],
  validation: ['passed', 'failed'],
  agent_collaboration: ['granted', 'declined', 'escalated'],
};

const FAILURE_REASONS: readonly string[] = ['budget_exceeded', 'timed_out', 'cancelled', 'dependency_failed'];
const REPORT_STATUSES: readonly string[] = ['done', 'partial', 'failed'];
const BUDGET_COUNTS = ['tokens_used', 'token_limit', 'model_calls', 'model_call_limit', 'input_tokens', 'output_tokens', 'elapsed_ms'] as const;
const MAX_REPORT_AGENTS = 100;
const COLLABORATION_KINDS: readonly string[] = ['specialist', 'additional_context', 'retry', 'resolve_conflict'];
const STAGES: readonly string[] = ['planning', 'verifying', 'synthesizing', 'restricted_fallback'];
const MAX_DEPENDENCIES = 20;
const SELECTION_KINDS: readonly string[] = ['planner', 'matched'];
const CONFIDENCE_LABELS: readonly string[] = ['high', 'medium', 'low'];
const MAX_SPECIALISTS = 30;
const MAX_CAPABILITIES = 12;
const VERIFICATION_COUNTS = ['completed', 'partial', 'failed', 'conflicts', 'unresolved_conflicts', 'approvals_pending', 'unavailable'] as const;

const isLabel = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** The specialist chosen for an agent (a registry name) and how it was chosen. */
function selectionFields(raw: Record<string, unknown>): Pick<StreamEvent, 'specialist' | 'selection' | 'confidence'> {
  if (!isLabel(raw.specialist)) return {};
  const out: Pick<StreamEvent, 'specialist' | 'selection' | 'confidence'> = { specialist: raw.specialist.slice(0, 80) };
  if (typeof raw.selection === 'string' && SELECTION_KINDS.includes(raw.selection)) out.selection = raw.selection;
  if (typeof raw.confidence === 'string' && CONFIDENCE_LABELS.includes(raw.confidence)) out.confidence = raw.confidence;
  return out;
}

function catalogEntry(value: unknown): CatalogSpecialist | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (!isLabel(raw.name)) return null;
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities.filter(isLabel).slice(0, MAX_CAPABILITIES) : [];
  return { name: raw.name.slice(0, 80), capabilities: capabilities.map((c) => c.slice(0, 80)) };
}

const isAgentId = (value: unknown): value is string => typeof value === 'string' && /^dyn-[0-9a-f]{1,32}$/.test(value);

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100;

const isTotal = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const isReason = (value: unknown): value is string => typeof value === 'string' && FAILURE_REASONS.includes(value);

/** Where an agent sits in the plan, from the fields allowed to describe it. */
function planFields(
  raw: Record<string, unknown>,
): Pick<StreamEvent, 'parent_id' | 'depends_on' | 'summary' | 'specialist' | 'selection' | 'confidence'> {
  const out: Pick<StreamEvent, 'parent_id' | 'depends_on' | 'summary'> = {};
  if (isAgentId(raw.parent_id)) out.parent_id = raw.parent_id;
  const dependsOn = Array.isArray(raw.depends_on) ? raw.depends_on.filter(isAgentId).slice(0, MAX_DEPENDENCIES) : [];
  if (dependsOn.length > 0) out.depends_on = dependsOn;
  if (typeof raw.summary === 'string' && raw.summary) out.summary = raw.summary.slice(0, 160);
  return { ...out, ...selectionFields(raw) };
}

function reportEntry(value: unknown): AgentReportEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.agent !== 'string' || !isAgentId(raw.agent_id)) return null;
  if (typeof raw.status !== 'string' || !REPORT_STATUSES.includes(raw.status)) return null;
  const entry: AgentReportEntry = { agent: raw.agent.slice(0, 80), agent_id: raw.agent_id, status: raw.status, ...planFields(raw) };
  if (isCount(raw.attempt)) entry.attempt = raw.attempt;
  if (raw.status === 'failed' && isReason(raw.reason)) entry.reason = raw.reason;
  return entry;
}

/** The event to relay for one parsed frame, or null to drop it: an unknown or
 * future type, a malformed frame, or a terminal frame (handled by the caller). */
export function toStreamEvent(frame: unknown): StreamEvent | null {
  if (!frame || typeof frame !== 'object') return null;
  const raw = frame as Record<string, unknown>;
  const type = raw.type;
  if (typeof type !== 'string') return null;
  if (LEGACY_TYPES.has(type)) return raw as unknown as StreamEvent;
  if (type === 'request_started') {
    const requestId = safeRequestId(raw.request_id);
    return requestId ? { type, request_id: requestId } : null;
  }
  if (type === 'agent_stage') {
    return typeof raw.stage === 'string' && STAGES.includes(raw.stage) ? { type, stage: raw.stage } : null;
  }
  if (type === 'agent_verification') {
    const summary: StreamEvent = { type };
    for (const key of VERIFICATION_COUNTS) {
      if (isCount(raw[key])) summary[key] = raw[key] as number;
    }
    return summary;
  }
  if (type === 'agent_budget') {
    const budget: StreamEvent = { type, exceeded: raw.exceeded === true };
    if (isCount(raw.percent_used)) budget.percent_used = raw.percent_used;
    for (const key of BUDGET_COUNTS) {
      if (isTotal(raw[key])) budget[key] = raw[key] as number;
    }
    return budget;
  }
  if (type === 'agent_catalog') {
    if (!Array.isArray(raw.specialists)) return null;
    const specialists = raw.specialists.slice(0, MAX_SPECIALISTS).map(catalogEntry);
    return { type, specialists: specialists.filter((e): e is CatalogSpecialist => e !== null) };
  }
  if (type === 'agent_report') {
    if (!Array.isArray(raw.agents)) return null;
    const entries = raw.agents.slice(0, MAX_REPORT_AGENTS).map(reportEntry);
    return { type, report: entries.filter((e): e is AgentReportEntry => e !== null) };
  }
  if (!Object.prototype.hasOwnProperty.call(ACTIVITY_STATUSES, type)) return null;

  const activity = type as AgentActivityType;
  if (typeof raw.agent !== 'string') return null;
  const event: StreamEvent = { type: activity, agent: raw.agent.slice(0, 80) };
  if (isAgentId(raw.agent_id)) event.agent_id = raw.agent_id;
  const statuses = ACTIVITY_STATUSES[activity];
  if (statuses.length > 0) {
    if (typeof raw.status !== 'string' || !statuses.includes(raw.status)) return null;
    event.status = raw.status;
  }
  if (activity === 'agent_created') {
    if (isCount(raw.depth)) event.depth = raw.depth;
    Object.assign(event, planFields(raw));
  }
  if (activity === 'agent_collaboration') {
    if (typeof raw.kind !== 'string' || !COLLABORATION_KINDS.includes(raw.kind)) return null;
    event.kind = raw.kind;
  }
  if (activity === 'agent_progress' && isCount(raw.attempt)) event.attempt = raw.attempt;
  if (activity === 'agent_progress' && event.status === 'failed' && isReason(raw.reason)) event.reason = raw.reason;
  return event;
}
