// 7.4: the failure records. Nothing here retries anything or changes how an
// execution ended.

import { Injectable, NotFoundException } from '@nestjs/common';
import { FailureQueryDto } from './dto/monitoring-query.dto';
import { FAILURES, MAX_COUNT, QUERY_TIMEOUT_MS, RUNS } from './monitoring.constants';
import { between, countIf, dayOf, Document, monthOf, MonitoringData, paging, percent, resolveRange } from './monitoring.data';

const PUBLIC_FIELDS = { _id: 0, eventIds: 0, expireAt: 0 };
const TOP = 50;
const REPEATED_FROM = 3;

const OCCURRENCES = { $sum: { $ifNull: ['$occurrences', 1] } };
const recovery = (status: string) => countIf({ $eq: ['$recoveryStatus', status] });
const COUNTS: Document = {
  records: { $sum: 1 },
  occurrences: OCCURRENCES,
  recovered: recovery('recovered'),
  unresolved: recovery('unresolved'),
  pending: recovery('pending'),
  unknown: recovery('unknown'),
};

/** Of the failures whose execution has ended, the share it completed despite. */
const recoveryRate = (row: Document) => percent(row.recovered ?? 0, (row.recovered ?? 0) + (row.unresolved ?? 0));

@Injectable()
export class FailureAnalyticsService {
  constructor(private readonly data: MonitoringData) {}

  private match(query: FailureQueryDto): Document {
    const match: Document = { createdAt: between(resolveRange(query)) };
    const keys = ['organizationId', 'agentId', 'specialist', 'provider', 'model', 'tool', 'category', 'recoveryStatus', 'executionId'] as const;
    for (const key of keys) if (query[key]) match[key] = query[key];
    return match;
  }

  summary(query: FailureQueryDto) {
    const { page: _page, pageSize: _pageSize, ...filters } = query;
    return this.data.cached('failures', filters, () => this.load(filters));
  }

  private group(match: Document, id: unknown, only: Document = {}, sort: Document = { occurrences: -1 }, limit = TOP) {
    return this.data.aggregate(FAILURES, [
      { $match: { $and: [match, only] } },
      { $group: { _id: id, ...COUNTS, lastSeenAt: { $max: '$lastSeenAt' } } },
      { $sort: sort },
      { $limit: limit },
    ]);
  }

  private async load(query: FailureQueryDto) {
    const match = this.match(query);
    const has = (field: string) => ({ [field]: { $nin: ['', null] } });
    const [totals, categories, providers, agents, tools, repeated, daily, monthly, executions] = await Promise.all([
      this.group(match, null),
      this.group(match, '$category'),
      this.group(match, '$provider', has('provider')),
      this.group(match, '$agentId', has('agentId')),
      this.group(match, '$tool', has('tool')),
      // The same failure, across executions.
      this.data.aggregate(FAILURES, [
        { $match: match },
        {
          $group: {
            _id: { category: '$category', errorCode: '$errorCode', provider: '$provider', tool: '$tool' },
            ...COUNTS,
            // A failure with no execution has an empty id, which isn't one.
            executions: { $addToSet: '$executionId' },
            lastSeenAt: { $max: '$lastSeenAt' },
          },
        },
        { $match: { occurrences: { $gte: REPEATED_FROM } } },
        { $sort: { occurrences: -1 } },
        { $limit: TOP },
        { $addFields: { executions: { $size: { $setDifference: ['$executions', ['']] } } } },
      ]),
      this.group(match, dayOf('$createdAt'), {}, { _id: 1 }, 100),
      this.group(match, monthOf('$createdAt'), {}, { _id: 1 }, 12),
      this.data.aggregate(FAILURES, [
        { $match: { $and: [match, { executionId: { $ne: '' } }] } },
        { $group: { _id: { o: '$organizationId', e: '$executionId' }, completed: { $min: { $cond: [{ $eq: ['$taskCompleted', true] }, 1, 0] } } } },
        { $group: { _id: null, affected: { $sum: 1 }, allRecovered: { $sum: '$completed' } } },
      ]),
    ]);
    const names = await this.data.agentNames(agents.map((r) => r._id));
    const shape = (key: string) => (r: Document) => {
      const { _id, ...rest } = r;
      return { [key]: _id ?? '', ...rest, recoveryRate: recoveryRate(rest) };
    };
    return {
      totals: totals[0] ? { ...shape('key')(totals[0]) } : null,
      affectedExecutions: executions[0]?.affected ?? 0,
      byCategory: categories.map(shape('category')),
      byProvider: providers.map(shape('provider')),
      byAgent: agents.map((r) => ({ agentName: names.get(r._id) ?? r._id, ...shape('agentId')(r) })),
      byTool: tools.map(shape('tool')),
      repeated: repeated.map(({ _id, ...r }) => ({ ..._id, ...r, recoveryRate: recoveryRate(r) })),
      daily: daily.map(shape('date')),
      monthly: monthly.map(shape('month')),
      notes: [
        'Failures are recorded from when monitoring was switched on.',
        '"Recovered" means the execution (or the failing sub-agent) went on to complete. It does not mean the answer was verified.',
        `One record counts at most ${50} repeats of the same failure within one execution.`,
      ],
    };
  }

  async list(query: FailureQueryDto) {
    const { page, pageSize, skip } = paging(query);
    const match = this.match(query);
    const failures = this.data.collection(FAILURES);
    const [rows, total] = await Promise.all([
      failures.find(match, { projection: PUBLIC_FIELDS, maxTimeMS: QUERY_TIMEOUT_MS }).sort({ createdAt: -1 }).skip(skip).limit(pageSize).toArray(),
      failures.countDocuments(match, { limit: MAX_COUNT, maxTimeMS: QUERY_TIMEOUT_MS }),
    ]);
    const organizations = await this.data.organizationNames(rows.map((r) => r.organizationId));
    return {
      page,
      pageSize,
      total,
      totalIsCapped: total >= MAX_COUNT,
      items: rows.map((r) => ({ ...r, organizationName: organizations.get(r.organizationId) ?? '' })),
    };
  }

  async detail(errorId: string): Promise<Record<string, any>> {
    // The error id is the record's key, so no further index is needed.
    const failure = await this.data.collection(FAILURES).findOne({ _id: errorId as never }, { projection: PUBLIC_FIELDS });
    if (!failure) throw new NotFoundException('Failure not found.');
    const own = { organizationId: failure.organizationId };
    // Failures with no execution aren't related to each other by that.
    if (!failure.executionId) return { failure, execution: null, related: [] };
    const [execution, related] = await Promise.all([
      this.data.collection(RUNS).findOne(
        { ...own, executionId: failure.executionId },
        { projection: { _id: 0, executionId: 1, executionType: 1, status: 1, statusReason: 1, startedAt: 1, endedAt: 1, retryCount: 1, replanCount: 1, langfuseTraceId: 1, langfuseTraceUrl: 1 } },
      ),
      this.data.collection(FAILURES)
        .find({ ...own, executionId: failure.executionId, errorId: { $ne: errorId } }, { projection: PUBLIC_FIELDS })
        .sort({ createdAt: 1 }).limit(20).toArray(),
    ]);
    return { failure, execution, related };
  }
}
