// 7.1: the live list, one execution's tree and detail.

import { Injectable, NotFoundException } from '@nestjs/common';
import { ExecutionDetailQueryDto, ExecutionListQueryDto } from './dto/monitoring-query.dto';
import {
  FAILURES,
  MAX_COUNT,
  QUERY_TIMEOUT_MS,
  RUNS,
  SEGMENT_TYPES,
  staleAfterMs,
  WORKING_STATUSES,
} from './monitoring.constants';
import { between, Document, MonitoringData, paging, resolveRange } from './monitoring.data';

const LIST_FIELDS = { agents: 0, activity: 0, expireAt: 0, _id: 0 };
const MAX_CHILDREN = 100;
const MAX_FAILURES = 100;

export interface AgentNode extends Document {
  agentId: string;
  parentId: string | null;
  children: AgentNode[];
}

/** The sub-agents as a tree. One whose parent isn't recorded hangs off the
 * execution itself, and a cycle in bad data can't lose or repeat anyone. */
export function agentTree(agents: Record<string, Document> | undefined): AgentNode[] {
  const nodes = new Map<string, AgentNode>(
    Object.values(agents ?? {}).map((a) => [String(a.agentId), { ...(a as AgentNode), children: [] }]),
  );
  const reachesRoot = (node: AgentNode): boolean => {
    const seen = new Set<string>([node.agentId]);
    let parent = node.parentId ? nodes.get(node.parentId) : undefined;
    while (parent) {
      if (seen.has(parent.agentId)) return false;
      seen.add(parent.agentId);
      parent = parent.parentId ? nodes.get(parent.parentId) : undefined;
    }
    return true;
  };
  const roots: AgentNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent && reachesRoot(node)) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** A record as shown now. Silence while working is reported as interrupted;
 * nothing stored is changed. */
export function asShown<T extends Document>(run: T, now = Date.now()): T & { stale: boolean; durationMs: number | null } {
  const stale =
    !run.endedAt &&
    (WORKING_STATUSES as string[]).includes(run.status) &&
    now - new Date(run.lastEventAt ?? run.startedAt).getTime() > staleAfterMs();
  const until = run.endedAt ?? (stale ? run.lastEventAt : null) ?? now;
  return {
    ...run,
    status: stale ? 'interrupted' : run.status,
    stale,
    // Of a finished execution as recorded; of a running one, so far.
    durationMs: run.durationMs ?? (run.startedAt ? Math.max(new Date(until).getTime() - new Date(run.startedAt).getTime(), 0) : null),
  };
}

/** The stored query that matches a status as it is shown. */
export function statusFilter(status: string, now = Date.now()): Document {
  const staleBefore = new Date(now - staleAfterMs());
  if (status === 'interrupted') {
    return { $or: [{ status: 'interrupted' }, { status: { $in: WORKING_STATUSES }, endedAt: null, lastEventAt: { $lt: staleBefore } }] };
  }
  if ((WORKING_STATUSES as string[]).includes(status)) return { status, lastEventAt: { $gte: staleBefore } };
  return { status };
}

@Injectable()
export class ExecutionMonitorService {
  constructor(private readonly data: MonitoringData) {}

  private match(query: ExecutionListQueryDto): Document {
    const match: Document = { createdAt: between(resolveRange(query)) };
    for (const key of ['organizationId', 'agentId', 'userId', 'executionType'] as const) {
      if (query[key]) match[key] = query[key];
    }
    if (query.specialist) match.specialists = query.specialist;
    if (query.provider) match.providers = query.provider;
    if (query.search) {
      // Anchored and escaped, so it stays an index range.
      match.executionId = { $regex: `^${query.search.replace(/[.\-]/g, '\\$&')}` };
    }
    return match;
  }

  async list(query: ExecutionListQueryDto) {
    const { page, pageSize, skip } = paging(query);
    const match = { ...this.match(query), ...(query.status ? statusFilter(query.status) : {}) };
    const runs = this.data.collection(RUNS);
    const [rows, total] = await Promise.all([
      runs.find(match, { projection: LIST_FIELDS, maxTimeMS: QUERY_TIMEOUT_MS }).sort({ createdAt: -1 }).skip(skip).limit(pageSize).toArray(),
      runs.countDocuments(match, { limit: MAX_COUNT, maxTimeMS: QUERY_TIMEOUT_MS }),
    ]);
    const [organizations, users, agents] = await Promise.all([
      this.data.organizationNames(rows.map((r) => r.organizationId)),
      this.data.userNames(rows.map((r) => r.userId)),
      this.data.agentNames(rows.map((r) => r.agentId)),
    ]);
    return {
      page,
      pageSize,
      total,
      totalIsCapped: total >= MAX_COUNT,
      items: rows.map((r) => ({
        ...asShown(r),
        organizationName: organizations.get(r.organizationId) ?? '',
        userName: users.get(r.userId) ?? '',
        agentName: agents.get(r.agentId) ?? r.agentId,
      })),
    };
  }

  /** How many are in each status in the range, and what is happening now
   * whenever it started. */
  async overview(query: ExecutionListQueryDto) {
    const staleBefore = new Date(Date.now() - staleAfterMs());
    const match = this.match(query);
    const scope: Document = query.organizationId ? { organizationId: query.organizationId } : {};
    const runs = this.data.collection(RUNS);
    const [rows, working, waiting] = await Promise.all([
      this.data.aggregate<{ _id: string; count: number }>(RUNS, [
        { $match: match },
        {
          $group: {
            _id: {
              $cond: [
                { $and: [{ $in: ['$status', WORKING_STATUSES] }, { $eq: ['$endedAt', null] }, { $lt: ['$lastEventAt', staleBefore] }] },
                'interrupted',
                '$status',
              ],
            },
            count: { $sum: 1 },
          },
        },
      ]),
      runs.countDocuments({ ...scope, status: { $in: WORKING_STATUSES }, lastEventAt: { $gte: staleBefore }, executionType: { $nin: SEGMENT_TYPES } }, { limit: MAX_COUNT }),
      runs.countDocuments({ ...scope, status: 'waiting_for_approval' }, { limit: MAX_COUNT }),
    ]);
    return {
      byStatus: Object.fromEntries(rows.map((r) => [r._id, r.count])),
      now: { working, waitingForApproval: waiting },
    };
  }

  async detail(executionId: string, query: ExecutionDetailQueryDto): Promise<Record<string, any>> {
    const matches = await this.data
      .collection(RUNS)
      .find({ executionId, ...(query.organizationId ? { organizationId: query.organizationId } : {}) }, { projection: { _id: 0, expireAt: 0 } })
      .limit(2)
      .toArray();
    // Never guesses between two organizations' records.
    if (matches.length !== 1) throw new NotFoundException('Execution not found.');
    const run = matches[0];
    const organizationId = String(run.organizationId);
    // Every related read is held to this execution's own organization.
    const own = { organizationId, executionId };
    const [children, parent, failures, usage, reservation, approvals] = await Promise.all([
      this.data.collection(RUNS)
        .find({ organizationId, parentExecutionId: executionId }, { projection: LIST_FIELDS })
        .sort({ createdAt: 1 }).limit(MAX_CHILDREN).toArray(),
      run.parentExecutionId
        ? this.data.collection(RUNS).findOne({ organizationId, executionId: run.parentExecutionId }, { projection: LIST_FIELDS })
        : null,
      this.data.collection(FAILURES)
        .find(own, { projection: { _id: 0, eventIds: 0, expireAt: 0 } })
        .sort({ createdAt: 1 }).limit(MAX_FAILURES).toArray(),
      this.data.aggregate(Collections.usage, [
        { $match: { requestId: executionId, organizationId, kind: 'llm' } },
        {
          $group: {
            _id: { provider: '$provider', model: '$model' },
            calls: { $sum: 1 },
            failedCalls: { $sum: { $cond: [{ $eq: ['$success', false] }, 1, 0] } },
            inputTokens: { $sum: { $ifNull: ['$inputTokens', 0] } },
            outputTokens: { $sum: { $ifNull: ['$outputTokens', 0] } },
            providerCostUsd: { $sum: { $ifNull: ['$costUsd', 0] } },
          },
        },
      ]),
      this.data.collection(Collections.reservations).findOne(
        { requestId: executionId },
        { projection: { _id: 0, status: 1, estimatedCredits: 1, settledCredits: 1, createdAt: 1, settledAt: 1, releasedAt: 1 } },
      ),
      // Never the action's input: only what was asked about and what was decided.
      this.data.collection(Collections.approvals)
        .find(
          { organizationId, $or: [{ correlationId: executionId }, { workflowId: executionId }] },
          { projection: { _id: 0, tool: 1, category: 1, status: 1, createdAt: 1, decidedAt: 1, stepId: 1, approverLevel: 1 } },
        )
        .limit(50).toArray(),
    ]);
    const [organizations, users, agents] = await Promise.all([
      this.data.organizationNames([organizationId]),
      this.data.userNames([run.userId]),
      this.data.agentNames([run.agentId]),
    ]);
    const { agents: agentMap, activity, ...summary } = run;
    return {
      execution: {
        ...asShown(summary),
        organizationName: organizations.get(organizationId) ?? '',
        userName: users.get(run.userId) ?? '',
        agentName: agents.get(run.agentId) ?? run.agentId,
      },
      parent: parent ? asShown(parent) : null,
      children: children.map((c) => asShown(c)),
      agentTree: agentTree(agentMap),
      activity: activity ?? [],
      failures,
      usage: usage.map(({ _id, ...rest }) => ({ ...(_id as object), ...rest })),
      // Customer credits, from the billing record: held is not charged.
      credits: reservation
        ? {
            reservationStatus: reservation.status,
            heldCredits: reservation.estimatedCredits,
            chargedCredits: reservation.status === 'settled' ? (reservation.settledCredits ?? 0) : null,
          }
        : null,
      approvals,
    };
  }
}

const Collections = {
  usage: 'agent_executions',
  reservations: 'credit_reservations',
  approvals: 'agent_approvals',
};
