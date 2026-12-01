// 7.2: how agents, specialists, providers and tools performed.
//
// "Success" here is EXECUTION success: the run ended as completed. It says
// nothing about whether an answer was correct. Task completion, the automated
// reviewer's verdict and people's own feedback are counted apart, and no
// quality score is derived from any of them.
//
// Agent and specialist figures come from monitoring records, so they start when
// monitoring was switched on. Provider and tool figures come from the existing
// agent_executions rows and cover earlier history too.

import { Injectable } from '@nestjs/common';
import { AnalyticsQueryDto } from './dto/monitoring-query.dto';
import { RUNS, SEGMENT_TYPES } from './monitoring.constants';
import { statusFilter } from './execution-monitor.service';
import { between, countIf, dayOf, Document, MonitoringData, percent, Range, resolveRange, round, sumOf } from './monitoring.data';

const USAGE = 'agent_executions';
const MAX_GROUPS = 200;

const is = (...statuses: string[]) => ({ $in: ['$status', statuses] });
const ENDED = { $ne: [{ $ifNull: ['$endedAt', null] }, null] };

/** The counts every grouping of executions shares. */
const OUTCOMES: Document = {
  total: { $sum: 1 },
  finished: countIf(ENDED),
  completed: countIf(is('completed')),
  partiallyCompleted: countIf(is('partially_completed')),
  failed: countIf(is('failed')),
  timedOut: countIf(is('timed_out')),
  cancelled: countIf(is('cancelled')),
  retries: sumOf('$retryCount'),
  replanned: countIf({ $gt: [{ $ifNull: ['$replanCount', 0] }, 0] }),
  totalDurationMs: { $sum: { $cond: [ENDED, { $ifNull: ['$durationMs', 0] }, 0] } },
  // Nulls (still running) are dropped below.
  durations: { $push: { $cond: [ENDED, '$durationMs', null] } },
};

/** Average and median over finished executions, worked out in the database. */
const DURATIONS: Document[] = [
  { $addFields: { durations: { $filter: { input: '$durations', cond: { $ne: ['$$this', null] } } } } },
  { $unwind: { path: '$durations', preserveNullAndEmptyArrays: true } },
  { $sort: { durations: 1 } },
  {
    $group: {
      _id: '$_id',
      doc: { $first: '$$ROOT' },
      sorted: { $push: '$durations' },
    },
  },
  {
    $addFields: {
      'doc.averageDurationMs': { $avg: '$sorted' },
      'doc.medianDurationMs': {
        $let: {
          vars: { n: { $size: '$sorted' } },
          in: {
            $cond: [
              { $eq: ['$$n', 0] },
              null,
              {
                $avg: [
                  { $arrayElemAt: ['$sorted', { $toInt: { $floor: { $divide: [{ $subtract: ['$$n', 1] }, 2] } } }] },
                  { $arrayElemAt: ['$sorted', { $toInt: { $floor: { $divide: ['$$n', 2] } } }] },
                ],
              },
            ],
          },
        },
      },
    },
  },
  { $replaceRoot: { newRoot: '$doc' } },
  { $project: { durations: 0 } },
];

export function rates(row: Document) {
  const finished = row.finished ?? 0;
  const failures = (row.failed ?? 0) + (row.timedOut ?? 0);
  return {
    successRate: percent(row.completed ?? 0, finished),
    failureRate: percent(failures, finished),
    averageRetries: row.total ? round((row.retries ?? 0) / row.total, 2) : null,
    replanningRate: percent(row.replanned ?? 0, row.total ?? 0),
  };
}

const ms = (value: unknown) => (typeof value === 'number' ? Math.round(value) : null);

@Injectable()
export class PerformanceAnalyticsService {
  constructor(private readonly data: MonitoringData) {}

  private runMatch(query: AnalyticsQueryDto, range: Range): Document {
    const match: Document = { createdAt: between(range), executionType: { $nin: SEGMENT_TYPES } };
    if (query.organizationId) match.organizationId = query.organizationId;
    if (query.agentId) match.agentId = query.agentId;
    if (query.specialist) match.specialists = query.specialist;
    if (query.provider) match.providers = query.provider;
    return query.status ? { $and: [match, statusFilter(query.status)] } : match;
  }

  private usageMatch(query: AnalyticsQueryDto, range: Range, kind: 'llm' | 'tool'): Document {
    const match: Document = { kind, occurredAt: between(range) };
    if (query.organizationId) match.organizationId = query.organizationId;
    if (query.provider && kind === 'llm') match.provider = query.provider;
    return match;
  }

  private grouped(match: Document, id: unknown, extra: Document[] = []): Promise<Document[]> {
    return this.data.aggregate(RUNS, [
      { $match: match },
      { $group: { _id: id, ...OUTCOMES } },
      ...DURATIONS,
      ...extra,
    ]);
  }

  private shape(row: Document) {
    const { _id, ...rest } = row;
    return {
      ...rest,
      averageDurationMs: ms(row.averageDurationMs),
      medianDurationMs: ms(row.medianDurationMs),
      ...rates(row),
    };
  }

  summary(query: AnalyticsQueryDto) {
    return this.data.cached('performance', query, () => this.load(query));
  }

  private async load(query: AnalyticsQueryDto) {
    const range = resolveRange(query);
    const match = this.runMatch(query, range);

    const [totalRows, agentRows, trendRows, specialistRows, typeRows, extra, providers, tools, approvalWait] = await Promise.all([
      this.grouped(match, null),
      this.grouped(match, '$agentId', [{ $sort: { total: -1 } }, { $limit: MAX_GROUPS }]),
      this.grouped(match, dayOf('$createdAt'), [{ $sort: { _id: 1 } }]),
      this.specialists(match, query.specialist),
      this.data.aggregate(RUNS, [
        { $match: match },
        {
          $group: {
            _id: { type: '$executionType', delegated: { $gt: [{ $ifNull: ['$delegationDepth', 0] }, 0] } },
            finished: countIf(ENDED),
            completed: countIf(is('completed')),
          },
        },
      ]),
      this.data.aggregate(RUNS, [
        { $match: match },
        {
          $group: {
            _id: null,
            reviewed: countIf({ $eq: ['$verification.performed', true] }),
            reviewObjectiveMet: countIf({ $and: [{ $eq: ['$verification.performed', true] }, { $eq: ['$verification.objectiveMet', true] }] }),
            tasksCompleted: sumOf('$verification.completed'),
            tasksPartial: sumOf('$verification.partial'),
            tasksFailed: { $sum: { $add: [{ $ifNull: ['$verification.failed', 0] }, { $ifNull: ['$verification.neverRun', 0] }] } },
            feedbackAccepted: countIf({ $eq: ['$feedback.accepted', true] }),
            feedbackRejected: countIf({ $eq: ['$feedback.accepted', false] }),
            runsThatWaited: countIf({ $gt: ['$approvalWaitMs', 0] }),
            totalWaitMs: sumOf('$approvalWaitMs'),
          },
        },
      ]),
      this.providers(query, range),
      this.tools(query, range),
      this.approvalDecisions(query, range),
    ]);

    const totals = totalRows[0] ? this.shape(totalRows[0]) : null;
    const agentNames = await this.data.agentNames(agentRows.map((r) => r._id));
    const totalBusy = agentRows.reduce((sum, r) => sum + (r.totalDurationMs ?? 0), 0);
    const totalExecutions = totals ? (totalRows[0].total as number) : 0;

    const sumTypes = (wanted: (row: Document) => boolean) =>
      typeRows.filter(wanted).reduce(
        (acc, r) => ({ finished: acc.finished + r.finished, completed: acc.completed + r.completed }),
        { finished: 0, completed: 0 },
      );
    const delegation = sumTypes((r) => r._id.delegated && r._id.type !== 'workflow');
    const workflows = sumTypes((r) => r._id.type === 'workflow');
    const quality = extra[0] ?? {};

    return {
      range,
      totals,
      agents: agentRows.map((r) => ({
        agentId: r._id,
        agentName: agentNames.get(r._id) ?? r._id,
        ...this.shape(r),
        // This agent's share of all the execution time in the range.
        utilizationShare: percent(r.totalDurationMs ?? 0, totalBusy),
        executionShare: percent(r.total, totalExecutions),
      })),
      specialists: specialistRows,
      trend: trendRows.map((r) => ({ date: r._id, ...this.shape(r) })),
      providers,
      tools,
      delegation: { ...delegation, successRate: percent(delegation.completed, delegation.finished) },
      workflows: { ...workflows, completionRate: percent(workflows.completed, workflows.finished) },
      approvals: {
        ...approvalWait,
        workflowsThatWaited: quality.runsThatWaited ?? 0,
        averageExecutionWaitMs: quality.runsThatWaited ? Math.round(quality.totalWaitMs / quality.runsThatWaited) : null,
      },
      // Three separate signals. None is evidence that a business answer was right.
      taskCompletion: {
        completed: quality.tasksCompleted ?? 0,
        partial: quality.tasksPartial ?? 0,
        failed: quality.tasksFailed ?? 0,
      },
      automatedVerification: {
        reviewed: quality.reviewed ?? 0,
        objectiveMet: quality.reviewObjectiveMet ?? 0,
        notReviewed: Math.max(totalExecutions - (quality.reviewed ?? 0), 0),
      },
      userFeedback: { accepted: quality.feedbackAccepted ?? 0, rejected: quality.feedbackRejected ?? 0 },
      filtersNotAppliedToProvidersAndTools: ['agentId', 'specialist', 'status'].filter(
        (k) => query[k as keyof AnalyticsQueryDto],
      ),
    };
  }

  private async specialists(match: Document, only?: string) {
    const rows = await this.data.aggregate(RUNS, [
      { $match: match },
      { $project: { entries: { $objectToArray: { $ifNull: ['$agents', {}] } } } },
      { $unwind: '$entries' },
      { $replaceRoot: { newRoot: '$entries.v' } },
      { $match: { specialist: only ? only : { $nin: ['', null] } } },
      {
        $group: {
          _id: '$specialist',
          tasks: { $sum: 1 },
          completed: countIf(is('completed')),
          partiallyCompleted: countIf(is('partially_completed')),
          failed: countIf(is('failed')),
          retries: sumOf('$attempt'),
          averageDurationMs: {
            $avg: {
              $ifNull: [
                '$durationMs',
                { $cond: [{ $and: ['$startedAt', '$endedAt'] }, { $subtract: ['$endedAt', '$startedAt'] }, null] },
              ],
            },
          },
        },
      },
      { $sort: { tasks: -1 } },
      { $limit: MAX_GROUPS },
    ]);
    return rows.map(({ _id, ...r }) => {
      const finished = r.completed + r.partiallyCompleted + r.failed;
      return {
        specialist: _id as string,
        ...(r as { tasks: number; completed: number; partiallyCompleted: number; failed: number; retries: number }),
        finished,
        averageDurationMs: ms(r.averageDurationMs),
        successRate: percent(r.completed, finished),
        failureRate: percent(r.failed, finished),
      };
    });
  }

  private async providers(query: AnalyticsQueryDto, range: Range) {
    const rows = await this.data.aggregate(USAGE, [
      { $match: this.usageMatch(query, range, 'llm') },
      {
        $group: {
          _id: { $ifNull: ['$provider', 'unknown'] },
          calls: { $sum: 1 },
          failed: countIf({ $eq: ['$success', false] }),
          averageLatencyMs: { $avg: '$latencyMs' },
        },
      },
      { $sort: { calls: -1 } },
      { $limit: MAX_GROUPS },
    ]);
    return rows.map((r) => ({
      provider: r._id as string,
      calls: r.calls,
      failed: r.failed,
      successRate: percent(r.calls - r.failed, r.calls),
      averageLatencyMs: ms(r.averageLatencyMs),
    }));
  }

  private async tools(query: AnalyticsQueryDto, range: Range) {
    const rows = await this.data.aggregate(USAGE, [
      { $match: this.usageMatch(query, range, 'tool') },
      {
        $group: {
          _id: '$name',
          calls: { $sum: 1 },
          blocked: countIf({ $eq: ['$blocked', true] }),
          failed: countIf({ $and: [{ $eq: ['$success', false] }, { $ne: ['$blocked', true] }] }),
          averageLatencyMs: { $avg: '$latencyMs' },
        },
      },
      { $sort: { calls: -1 } },
      { $limit: MAX_GROUPS },
    ]);
    // A refused call never ran, so it is neither a success nor a failure.
    return rows.map((r) => ({
      tool: r._id as string,
      calls: r.calls,
      blocked: r.blocked,
      failed: r.failed,
      successRate: percent(r.calls - r.blocked - r.failed, r.calls - r.blocked),
      averageLatencyMs: ms(r.averageLatencyMs),
    }));
  }

  /** How long central approval requests waited for a person's decision. */
  private async approvalDecisions(query: AnalyticsQueryDto, range: Range) {
    const [row] = await this.data.aggregate('agent_approvals', [
      {
        $match: {
          ...(query.organizationId ? { organizationId: query.organizationId } : {}),
          createdAt: between(range),
          decidedAt: { $ne: null },
        },
      },
      { $group: { _id: null, decided: { $sum: 1 }, averageMs: { $avg: { $subtract: ['$decidedAt', '$createdAt'] } } } },
    ]);
    return { decidedRequests: (row?.decided as number) ?? 0, averageDecisionMs: ms(row?.averageMs) };
  }
}
