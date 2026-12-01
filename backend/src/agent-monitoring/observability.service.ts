// 7.5: what is known about tracing. Reads the existing Langfuse settings through
// their own service; credentials are neither managed nor returned here.

import { Injectable } from '@nestjs/common';
import { LangfuseConfigService } from '../langfuse/langfuse-config.service';
import { TraceListQueryDto } from './dto/monitoring-query.dto';
import { MAX_COUNT, QUERY_TIMEOUT_MS, RUNS } from './monitoring.constants';
import { between, countIf, dayOf, MonitoringData, paging, percent, resolveRange } from './monitoring.data';

const HAS_TRACE = { $gt: [{ $ifNull: ['$langfuseTraceId', ''] }, ''] };

/** Only a web link is ever returned to be opened. */
export const safeTraceUrl = (value: unknown): string | null =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;

@Injectable()
export class ObservabilityService {
  constructor(
    private readonly data: MonitoringData,
    private readonly langfuse: LangfuseConfigService,
  ) {}

  /** The settings that are safe to show: no key, not even a masked one. */
  async configuration() {
    const status = await this.langfuse.getStatus();
    return {
      enabled: status.enabled,
      configured: !!status.publicKeyMasked && status.secretConfigured,
      baseUrl: status.baseUrl,
      environment: status.environment,
      samplingRate: status.samplingRate,
      captureInputOutput: status.captureInputOutput,
      // The result of the last "Test connection" on the settings screen, not a
      // check made now.
      connectionStatus: status.connectionStatus,
      lastTestedAt: status.lastTestedAt,
      lastError: status.errorMessage,
    };
  }

  async summary(query: TraceListQueryDto) {
    const range = resolveRange(query);
    const availability = await this.data.cached('traces', { from: query.from, to: query.to, organizationId: query.organizationId }, () =>
      this.data.aggregate(
        'agent_executions',
        [
          {
            $match: {
              kind: 'llm',
              occurredAt: between(range),
              ...(query.organizationId ? { organizationId: query.organizationId } : {}),
            },
          },
          { $group: { _id: dayOf('$occurredAt'), calls: { $sum: 1 }, traced: countIf(HAS_TRACE) } },
          { $sort: { _id: 1 } },
        ],
      ),
    );
    const calls = availability.reduce((sum, r) => sum + r.calls, 0);
    const traced = availability.reduce((sum, r) => sum + r.traced, 0);
    return {
      configuration: await this.configuration(),
      availability: {
        modelCalls: calls,
        tracedCalls: traced,
        tracedShare: percent(traced, calls),
        daily: availability.map((r) => ({ date: r._id as string, calls: r.calls as number, traced: r.traced as number })),
      },
    };
  }

  /** Executions and the trace each one is in. */
  async traces(query: TraceListQueryDto) {
    const { page, pageSize, skip } = paging(query);
    const match = {
      createdAt: between(resolveRange(query)),
      ...(query.organizationId ? { organizationId: query.organizationId } : {}),
      ...(query.search ? { executionId: { $regex: `^${query.search.replace(/[.\-]/g, '\\$&')}` } } : {}),
      langfuseTraceId: { $type: 'string' },
    };
    const runs = this.data.collection(RUNS);
    const [rows, total] = await Promise.all([
      runs
        .find(match, {
          projection: { _id: 0, executionId: 1, parentExecutionId: 1, workflowId: 1, organizationId: 1, executionType: 1, status: 1, createdAt: 1, langfuseTraceId: 1, langfuseTraceUrl: 1 },
          maxTimeMS: QUERY_TIMEOUT_MS,
        })
        .sort({ createdAt: -1 }).skip(skip).limit(pageSize).toArray(),
      runs.countDocuments(match, { limit: MAX_COUNT, maxTimeMS: QUERY_TIMEOUT_MS }),
    ]);
    const organizations = await this.data.organizationNames(rows.map((r) => r.organizationId));
    return {
      page,
      pageSize,
      total,
      totalIsCapped: total >= MAX_COUNT,
      items: rows.map((r) => ({
        ...r,
        langfuseTraceUrl: safeTraceUrl(r.langfuseTraceUrl),
        organizationName: organizations.get(r.organizationId) ?? '',
      })),
    };
  }
}
