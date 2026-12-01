// What the chat shows about a delegated request, built only from the safe
// events the server sends (python-agent/app/agent/dynamic/stream_events.py).
// Payloads come off the socket, so nothing about them is assumed, and an event
// that changes nothing returns the same object.
import type {
  ExecutionAgent,
  ExecutionAgentStatus,
  ExecutionBudget,
  ExecutionFailureReason,
  ExecutionSpecialist,
  ExecutionStage,
  ExecutionView,
} from '@/types';

export const EMPTY_EXECUTION: ExecutionView = { agents: [] };

const PROGRESS: Record<string, ExecutionAgentStatus> = {
  waiting: 'waiting',
  running: 'running',
  retrying: 'retrying',
  partial: 'partial',
  failed: 'failed',
};

const STAGES: readonly string[] = ['planning', 'verifying', 'synthesizing'];

const REASONS: readonly string[] = ['budget_exceeded', 'timed_out', 'cancelled', 'dependency_failed'];

const REPORT_STATUS: Record<string, ExecutionAgentStatus> = { done: 'completed', partial: 'partial', failed: 'failed' };

const COLLABORATION_LABELS: Record<string, string> = {
  specialist: 'a specialist',
  additional_context: 'more context',
  retry: 'another try',
  resolve_conflict: 'a conflict to be resolved',
};

const COLLABORATION_OUTCOMES: Record<string, string> = {
  granted: 'granted',
  declined: 'declined',
  escalated: 'passed to the coordinator',
};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const count = (value: unknown): number => (typeof value === 'number' && value >= 0 ? value : 0);

const reasonOf = (value: unknown): ExecutionFailureReason | undefined =>
  typeof value === 'string' && REASONS.includes(value) ? (value as ExecutionFailureReason) : undefined;

const idList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((d): d is string => typeof d === 'string') : []);

function specialistOf(payload: Record<string, unknown>): Pick<ExecutionAgent, 'specialist'> {
  const name = text(payload.specialist);
  if (!name) return {};
  const confidence = payload.confidence;
  return {
    specialist: {
      name,
      matched: payload.selection === 'matched',
      confidence: confidence === 'high' || confidence === 'medium' || confidence === 'low' ? confidence : undefined,
    },
  };
}

function toCatalog(entries: unknown): ExecutionSpecialist[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((raw) => {
    const name = raw && typeof raw === 'object' ? text((raw as Record<string, unknown>).name) : undefined;
    if (!name) return [];
    return [{ name, capabilities: idList((raw as Record<string, unknown>).capabilities) }];
  });
}

/** The extra result counts, only the ones the server sent. */
function aggregationCounts(payload: Record<string, unknown>) {
  const out: { unresolvedConflicts?: number; approvalsPending?: number; unavailable?: number } = {};
  if (typeof payload.unresolved_conflicts === 'number') out.unresolvedConflicts = count(payload.unresolved_conflicts);
  if (typeof payload.approvals_pending === 'number') out.approvalsPending = count(payload.approvals_pending);
  if (typeof payload.unavailable === 'number') out.unavailable = count(payload.unavailable);
  return out;
}

function toBudget(payload: Record<string, unknown>): ExecutionBudget {
  return {
    percentUsed: Math.min(count(payload.percent_used), 100),
    tokensUsed: count(payload.tokens_used),
    tokenLimit: count(payload.token_limit),
    inputTokens: count(payload.input_tokens),
    outputTokens: count(payload.output_tokens),
    modelCalls: count(payload.model_calls),
    modelCallLimit: count(payload.model_call_limit),
    elapsedMs: count(payload.elapsed_ms),
    exceeded: payload.exceeded === true,
  };
}

/** The server's final state of every sub-agent. It overrides what the live
 * events showed, and adds any agent whose creation was never received. */
function applyReport(view: ExecutionView, entries: unknown): ExecutionView {
  if (!Array.isArray(entries)) return view;
  let agents = view.agents;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const id = text(entry.agent_id);
    const status = REPORT_STATUS[String(entry.status)];
    if (!id || !status) continue;
    const final = {
      status,
      reason: status === 'failed' ? reasonOf(entry.reason) : undefined,
    };
    const attempt = count(entry.attempt) || undefined;
    if (agents.some((a) => a.id === id)) {
      agents = agents.map((a) => (a.id === id ? { ...a, ...final, attempt: attempt ?? a.attempt } : a));
      continue;
    }
    const name = text(entry.agent);
    if (!name) continue;
    agents = [
      ...agents,
      {
        id,
        name,
        parentId: text(entry.parent_id),
        summary: text(entry.summary),
        dependsOn: idList(entry.depends_on),
        attempt,
        tools: [],
        notes: [],
        ...specialistOf(entry),
        ...final,
      },
    ];
  }
  return agents === view.agents ? view : { ...view, agents };
}

function update(view: ExecutionView, id: unknown, change: (agent: ExecutionAgent) => ExecutionAgent): ExecutionView {
  if (!view.agents.some((a) => a.id === id)) return view;
  return { ...view, agents: view.agents.map((a) => (a.id === id ? change(a) : a)) };
}

function applyActivity(view: ExecutionView, payload: Record<string, unknown>): ExecutionView {
  const { type, agent_id: id, status } = payload;
  if (type === 'agent_created') {
    const name = text(payload.agent);
    const agentId = text(id);
    if (!name || !agentId || view.agents.some((a) => a.id === agentId)) return view;
    const dependsOn = idList(payload.depends_on);
    return {
      ...view,
      agents: [
        ...view.agents,
        {
          id: agentId,
          name,
          parentId: text(payload.parent_id),
          summary: text(payload.summary),
          dependsOn,
          status: 'pending',
          tools: [],
          notes: [],
          ...specialistOf(payload),
        },
      ],
    };
  }
  if (type === 'agent_progress' && typeof status === 'string' && Object.prototype.hasOwnProperty.call(PROGRESS, status)) {
    return update(view, id, (agent) => ({
      ...agent,
      status: PROGRESS[status],
      reason: status === 'failed' ? reasonOf(payload.reason) : undefined,
      attempt: typeof payload.attempt === 'number' ? payload.attempt : agent.attempt,
    }));
  }
  if (type === 'validation' && (status === 'passed' || status === 'failed')) {
    return update(view, id, (agent) => ({ ...agent, validation: status }));
  }
  if (type === 'agent_collaboration') {
    const asked = COLLABORATION_LABELS[String(payload.kind)];
    const outcome = COLLABORATION_OUTCOMES[String(status)];
    if (!asked || !outcome) return view;
    return update(view, id, (agent) => ({ ...agent, notes: [...agent.notes, `Asked for ${asked}: ${outcome}`] }));
  }
  if (type === 'agent_stage') {
    if (payload.stage === 'restricted_fallback') return { ...view, restricted: true };
    const stage = text(payload.stage);
    return stage && STAGES.includes(stage) ? { ...view, stage: stage as ExecutionStage } : view;
  }
  if (type === 'agent_budget') return { ...view, budget: toBudget(payload) };
  if (type === 'agent_catalog') {
    const catalog = toCatalog(payload.specialists);
    return catalog.length > 0 ? { ...view, catalog } : view;
  }
  if (type === 'agent_report') return applyReport(view, payload.agents);
  if (type === 'agent_verification') {
    return {
      ...view,
      verification: {
        completed: count(payload.completed),
        partial: count(payload.partial),
        failed: count(payload.failed),
        ...aggregationCounts(payload),
      },
    };
  }
  return view;
}

/** `event` is the socket event name: agentActivity, agentDone or progress. */
export function applyExecutionEvent(view: ExecutionView, event: string, payload: unknown): ExecutionView {
  if (!payload || typeof payload !== 'object') return view;
  const data = payload as Record<string, unknown>;
  if (event === 'agentActivity') return applyActivity(view, data);
  if (event === 'agentDone') return update(view, data.agent_id, (agent) => ({ ...agent, status: 'completed' }));
  if (event === 'progress') {
    const tool = text(data.tool);
    if (!tool) return view;
    return update(view, data.agent_id, (agent) => (agent.tools.includes(tool) ? agent : { ...agent, tools: [...agent.tools, tool] }));
  }
  return view;
}

/** There is nothing to show for a request that was never delegated, unless a
 * spending limit stopped it before any sub-agent existed. */
export const hasExecution = (view: ExecutionView | undefined): view is ExecutionView =>
  !!view && (view.agents.length > 0 || !!view.restricted || !!view.budget?.exceeded);

/** For a finished reply: did any part of the request end without a complete
 * result? The server's verification counts decide when there are any (they
 * leave out a duplicate another task covered); otherwise the agent states do. */
export function isIncomplete(view: ExecutionView): boolean {
  if (view.budget?.exceeded) return true;
  if (view.verification) return view.verification.partial + view.verification.failed > 0;
  return view.agents.some((a) => a.status !== 'completed');
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const FINISHED: readonly ExecutionAgentStatus[] = ['completed', 'partial', 'failed'];

export const isFinished = (status: ExecutionAgentStatus): boolean => FINISHED.includes(status);

export function progressSummary(view: ExecutionView): string {
  const finished = view.agents.filter((a) => isFinished(a.status)).length;
  const running = view.agents.filter((a) => a.status === 'running' || a.status === 'retrying').length;
  const parts = [`${finished} of ${view.agents.length} finished`];
  if (running > 0) parts.push(`${running} running`);
  return parts.join(', ');
}

/** Agents in tree order, each with its nesting level under the master agent. */
export function agentTree(view: ExecutionView): { agent: ExecutionAgent; level: number }[] {
  const ids = new Set(view.agents.map((a) => a.id));
  const rows: { agent: ExecutionAgent; level: number }[] = [];
  const seen = new Set<string>();
  const visit = (agent: ExecutionAgent, level: number) => {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    rows.push({ agent, level });
    view.agents.filter((a) => a.parentId === agent.id).forEach((child) => visit(child, level + 1));
  };
  // The master agent has no entry of its own, so its children are the roots.
  view.agents.filter((a) => !a.parentId || !ids.has(a.parentId)).forEach((a) => visit(a, 0));
  return rows;
}
