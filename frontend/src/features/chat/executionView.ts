// What the chat shows about a delegated request, built only from the safe
// events the server sends (python-agent/app/agent/dynamic/stream_events.py).
// Payloads come off the socket, so nothing about them is assumed, and an event
// that changes nothing returns the same object.
import type {
  ChatMessage,
  ExecutionAgent,
  ExecutionAgentStatus,
  ExecutionBudget,
  ExecutionFailureReason,
  ExecutionHistoryAgent,
  ExecutionHistoryItem,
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

/** An agent's own run time. Sub-second runs say so instead of reading "0s". */
export const formatAgentDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : formatDuration(ms));

/** A saved time for display, or null when it is missing or not a real date. */
export function formatClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;
}

const FINISHED: readonly ExecutionAgentStatus[] = ['completed', 'partial', 'failed'];

export const isFinished = (status: ExecutionAgentStatus): boolean => FINISHED.includes(status);

// ---- Saved history (Phase 8.1) ----------------------------------------------
// GET /chat/conversations/:id/executions returns each finished request's agents
// with persisted times. These helpers turn that into the same ExecutionView the
// live events build, and merge the two, so there is one view per reply.

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const timeOrNull = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(new Date(value).getTime()) ? value : null);

const HISTORY_STATUSES: readonly string[] = ['completed', 'partial', 'failed'];

function historyAgent(raw: ExecutionHistoryAgent): ExecutionAgent | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  const status: ExecutionAgentStatus = HISTORY_STATUSES.includes(raw.status) ? raw.status : 'pending';
  return {
    id: raw.id,
    name: raw.name,
    parentId: text(raw.parentId),
    dependsOn: idList(raw.dependsOn),
    status,
    reason: status === 'failed' ? reasonOf(raw.reason) : undefined,
    attempt: count(raw.attempt) || undefined,
    tools: [],
    notes: [],
    startedAt: timeOrNull(raw.startedAt),
    completedAt: timeOrNull(raw.completedAt),
    durationMs: numberOrNull(raw.durationMs),
  };
}

/** A saved execution as a view. Agents that never finished stay unfinished: the
 * panel then reads "Not finished", never "Running". */
export function viewFromHistory(item: ExecutionHistoryItem): ExecutionView {
  const seen = new Set<string>();
  const agents = (Array.isArray(item?.agents) ? item.agents : []).flatMap((raw) => {
    const agent = historyAgent(raw);
    if (!agent || seen.has(agent.id)) return [];
    seen.add(agent.id);
    return [agent];
  });
  return {
    agents,
    startedAt: timeOrNull(item?.startedAt),
    completedAt: timeOrNull(item?.completedAt),
    durationMs: numberOrNull(item?.durationMs),
  };
}

/** Live events and a saved record for the same reply, one agent per id.
 * - A status that has finished is never taken back by the other side; an
 *   unfinished one yields to the saved final state (a saved record only exists
 *   once the request has ended).
 * - The saved record supplies times; live events never carry any, so a null
 *   never overwrites a time already known.
 * - Everything only the live stream knows (lookups, notes, checks, specialist)
 *   is kept. */
export function mergeExecution(live: ExecutionView | undefined, saved: ExecutionView): ExecutionView {
  if (!live || live.agents.length === 0) return { ...live, ...saved };
  const savedById = new Map(saved.agents.map((a) => [a.id, a]));
  const merged = live.agents.map((agent) => {
    const old = savedById.get(agent.id);
    if (!old) return agent;
    savedById.delete(agent.id);
    const useSaved = !isFinished(agent.status) && old.status !== 'pending';
    return {
      ...agent,
      parentId: agent.parentId ?? old.parentId,
      dependsOn: agent.dependsOn.length > 0 ? agent.dependsOn : old.dependsOn,
      attempt: agent.attempt ?? old.attempt,
      ...(useSaved ? { status: old.status, reason: old.reason } : {}),
      startedAt: old.startedAt ?? agent.startedAt ?? null,
      completedAt: old.completedAt ?? agent.completedAt ?? null,
      durationMs: old.durationMs ?? agent.durationMs ?? null,
    };
  });
  return {
    ...live,
    agents: [...merged, ...savedById.values()],
    startedAt: saved.startedAt ?? live.startedAt ?? null,
    completedAt: saved.completedAt ?? live.completedAt ?? null,
    durationMs: saved.durationMs ?? live.durationMs ?? null,
  };
}

/** Which message a saved execution belongs to.
 *
 * 1. The request id (Phase 8.2): a reply saved with one is linked to the record
 *    with that id and no other. This is exact, so overlapping requests in one
 *    conversation each keep their own hierarchy.
 * 2. Only for what is left (replies saved before Phase 8.2, or a reply stopped
 *    before its id arrived) the older rules, in order: an agent id the reply's
 *    own view already has (ids are unique per run), then the clock: the first
 *    unclaimed reply written after the request ended. A reply that has a request
 *    id never takes a record by these rules, and a record whose id names a reply
 *    is never given to another one.
 *
 * The request id only selects among records the server has already authorized
 * for this user and conversation; it grants nothing. */
const CLOCK_SKEW_MS = 2000;

export function attachHistory(messages: ChatMessage[], items: ExecutionHistoryItem[], options: { idsOnly?: boolean } = {}): ChatMessage[] {
  const out = [...messages];
  const claimed = new Set<number>();
  const attach = (index: number, view: ExecutionView) => {
    claimed.add(index);
    out[index] = { ...out[index], execution: mergeExecution(out[index].execution, view) };
  };

  // One record per request id, even if pages or retries repeat it.
  const unique = new Map<string, ExecutionHistoryItem>();
  const anonymous: ExecutionHistoryItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = text(item.requestId);
    if (id) unique.set(id, item);
    else anonymous.push(item);
  }

  const byRequest = new Map<string, number>();
  out.forEach((m, i) => {
    if (m.role === 'assistant' && m.requestId && !byRequest.has(m.requestId)) byRequest.set(m.requestId, i);
  });

  // Replies are saved with an id from Phase 8.2 on, so only replies before the
  // first one that has an id can be older replies the clock rule is for. A later
  // reply without one never had a record linked (python-agent wasn't reached),
  // or was stopped on this page, and that one is matched by its agent ids.
  const firstLinked = out.findIndex((m) => m.role === 'assistant' && !!m.requestId);
  const clockLimit = firstLinked < 0 ? out.length : firstLinked;

  const leftover: ExecutionHistoryItem[] = [...anonymous];
  for (const [id, item] of unique) {
    const index = byRequest.get(id);
    if (index === undefined) {
      leftover.push(item);
      continue;
    }
    const view = viewFromHistory(item);
    if (view.agents.length > 0) attach(index, view);
    // Even an empty record is this reply's: it gets nothing else.
    claimed.add(index);
  }

  const ordered = leftover.sort((a, b) => (timeOf(a.startedAt) ?? 0) - (timeOf(b.startedAt) ?? 0));
  for (const item of ordered) {
    const view = viewFromHistory(item);
    if (view.agents.length === 0) continue;
    const ids = new Set(view.agents.map((a) => a.id));
    let index = out.findIndex(
      (m, i) => m.role === 'assistant' && !m.requestId && !claimed.has(i) && !!m.execution?.agents.some((a) => ids.has(a.id)),
    );
    if (index < 0 && !options.idsOnly) {
      // Replies that already carry their own view are never given another one.
      const end = timeOf(item.completedAt) ?? timeOf(item.startedAt);
      if (end === null) continue;
      index = out.findIndex(
        (m, i) =>
          i < clockLimit &&
          m.role === 'assistant' &&
          !m.requestId &&
          !claimed.has(i) &&
          !m.execution &&
          m.status !== 'streaming' &&
          (timeOf(m.createdAt) ?? -1) >= end - CLOCK_SKEW_MS,
      );
    }
    if (index < 0) continue;
    attach(index, view);
  }
  return out;
}

function timeOf(value: string | null | undefined): number | null {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}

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

/** What the user sees for an agent: a task stopped on purpose reads as
 * "cancelled", not as a failure. */
export type AgentDisplayStatus = ExecutionAgentStatus | 'cancelled';

export const displayStatus = (agent: ExecutionAgent): AgentDisplayStatus =>
  agent.status === 'failed' && agent.reason === 'cancelled' ? 'cancelled' : agent.status;

export const childrenOf = (view: ExecutionView, agentId: string): ExecutionAgent[] =>
  view.agents.filter((a) => a.parentId === agentId);

/** Every agent below `agentId`, so a count covers nested agents too. */
export function descendantsOf(view: ExecutionView, agentId: string): ExecutionAgent[] {
  const out: ExecutionAgent[] = [];
  const seen = new Set<string>([agentId]);
  const walk = (id: string) =>
    childrenOf(view, id).forEach((child) => {
      if (seen.has(child.id)) return;
      seen.add(child.id);
      out.push(child);
      walk(child.id);
    });
  walk(agentId);
  return out;
}

/** The tree rows left once the agents in `collapsed` hide what is below them. */
export function visibleRows(
  rows: { agent: ExecutionAgent; level: number }[],
  collapsed: ReadonlySet<string>,
): { agent: ExecutionAgent; level: number }[] {
  if (collapsed.size === 0) return rows;
  const out: { agent: ExecutionAgent; level: number }[] = [];
  let hiddenBelow: number | null = null;
  for (const row of rows) {
    if (hiddenBelow !== null && row.level > hiddenBelow) continue;
    hiddenBelow = null;
    out.push(row);
    if (collapsed.has(row.agent.id)) hiddenBelow = row.level;
  }
  return out;
}
