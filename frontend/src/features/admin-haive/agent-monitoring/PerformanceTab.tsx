import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, SectionCard, StatTile } from '@/components/ui';
import { agentMonitoringAdminService, EXECUTION_STATUSES, type MonitoringFilters } from '@/services/agentMonitoringAdminService';
import { AdminLineChart } from '../components/AdminLineChart';
import { Select } from './filters';
import { count, duration, humanize, percentage, QueryState, TableCard } from './shared';
import styles from './AgentMonitoring.module.css';

export function PerformanceTab({ filters }: { filters: MonitoringFilters }) {
  const [status, setStatus] = useState('');
  const params = { ...filters, status: status || undefined };
  const query = useQuery({
    queryKey: ['agent-monitoring', 'performance', params],
    queryFn: () => agentMonitoringAdminService.performance(params),
  });

  return (
    <div className={styles.stack}>
      <div className={styles.filters}>
        <Select label="Execution status" value={status} onChange={setStatus} all="All statuses" options={EXECUTION_STATUSES.map((s) => ({ value: s, label: humanize(s) }))} />
      </div>
      <p className={styles.note}>
        Success means the execution ended as completed. It doesn’t show that an answer was factually correct.
      </p>
      <QueryState query={query}>
        {(data) => (
          <div className={styles.stack}>
            {!data.totals ? (
              <EmptyState title="No monitored executions in this range" description="Agent figures begin when monitoring is switched on." />
            ) : (
              <div className={styles.grid}>
                <StatTile label="Total executions" value={data.totals.total} />
                <StatTile label={`Success rate (of ${count(data.totals.finished)} finished)`} value={percentage(data.totals.successRate)} />
                <StatTile label="Failure rate" value={percentage(data.totals.failureRate)} />
                <StatTile label="Partially completed" value={data.totals.partiallyCompleted} />
                <StatTile label="Cancelled" value={data.totals.cancelled} />
                <StatTile label="Average duration" value={duration(data.totals.averageDurationMs)} />
                <StatTile label="Median duration" value={duration(data.totals.medianDurationMs)} />
                <StatTile label="Retries per execution" value={data.totals.averageRetries ?? '—'} />
                <StatTile label="Executions that replanned" value={percentage(data.totals.replanningRate)} />
                <StatTile label="Delegation success" value={percentage(data.delegation.successRate)} />
                <StatTile label="Workflow completion" value={percentage(data.workflows.completionRate)} />
                <StatTile label="Average approval decision time" value={duration(data.approvals.averageDecisionMs)} />
              </div>
            )}

            <div className={styles.charts}>
              <SectionCard title="Executions per day (UTC)">
                <AdminLineChart data={data.trend.map((t) => ({ date: t.date, value: t.total }))} />
              </SectionCard>
              <SectionCard title="Failed and timed-out executions per day (UTC)">
                <AdminLineChart data={data.trend.map((t) => ({ date: t.date, value: t.failed + t.timedOut }))} />
              </SectionCard>
            </div>

            <TableCard
              title="Daily trend"
              rows={data.trend}
              rowKey={(r) => r.date}
              columns={[
                { header: 'Date', cell: (r) => r.date },
                { header: 'Executions', numeric: true, cell: (r) => count(r.total) },
                { header: 'Success', numeric: true, cell: (r) => percentage(r.successRate) },
                { header: 'Failed', numeric: true, cell: (r) => count(r.failed + r.timedOut) },
                { header: 'Retries per execution', numeric: true, cell: (r) => r.averageRetries ?? '—' },
                { header: 'Median duration', numeric: true, cell: (r) => duration(r.medianDurationMs) },
              ]}
            />

            <TableCard
              title="Agent comparison"
              note="Share of time is this agent’s part of all execution time in the range."
              rows={data.agents}
              rowKey={(r) => r.agentId}
              columns={[
                { header: 'Agent', cell: (r) => r.agentName },
                { header: 'Executions', numeric: true, cell: (r) => count(r.total) },
                { header: 'Completed', numeric: true, cell: (r) => count(r.completed) },
                { header: 'Partial', numeric: true, cell: (r) => count(r.partiallyCompleted) },
                { header: 'Failed', numeric: true, cell: (r) => count(r.failed + r.timedOut) },
                { header: 'Cancelled', numeric: true, cell: (r) => count(r.cancelled) },
                { header: 'Success', numeric: true, cell: (r) => percentage(r.successRate) },
                { header: 'Average', numeric: true, cell: (r) => duration(r.averageDurationMs) },
                { header: 'Median', numeric: true, cell: (r) => duration(r.medianDurationMs) },
                { header: 'Share of time', numeric: true, cell: (r) => percentage(r.utilizationShare) },
              ]}
            />

            <TableCard
              title="Specialist comparison"
              empty="No specialist did any work in this range."
              rows={data.specialists}
              rowKey={(r) => r.specialist}
              columns={[
                { header: 'Specialist', cell: (r) => r.specialist },
                { header: 'Tasks', numeric: true, cell: (r) => count(r.tasks) },
                { header: 'Completed', numeric: true, cell: (r) => count(r.completed) },
                { header: 'Failed', numeric: true, cell: (r) => count(r.failed) },
                { header: 'Success', numeric: true, cell: (r) => percentage(r.successRate) },
                { header: 'Retries', numeric: true, cell: (r) => count(r.retries) },
                { header: 'Average duration', numeric: true, cell: (r) => duration(r.averageDurationMs) },
              ]}
            />

            {data.filtersNotAppliedToProvidersAndTools.length > 0 && (
              <p className={styles.note}>
                The provider and tool tables aren’t narrowed by: {data.filtersNotAppliedToProvidersAndTools.map(humanize).join(', ')}.
              </p>
            )}
            <TableCard
              title="Provider performance (model calls)"
              rows={data.providers}
              rowKey={(r) => r.provider}
              columns={[
                { header: 'Provider', cell: (r) => r.provider },
                { header: 'Calls', numeric: true, cell: (r) => count(r.calls) },
                { header: 'Failed', numeric: true, cell: (r) => count(r.failed) },
                { header: 'Success', numeric: true, cell: (r) => percentage(r.successRate) },
                { header: 'Average latency', numeric: true, cell: (r) => duration(r.averageLatencyMs) },
              ]}
            />
            <TableCard
              title="Tool performance"
              note="A refused call never ran, so it counts as neither success nor failure."
              rows={data.tools}
              rowKey={(r) => r.tool}
              columns={[
                { header: 'Tool', cell: (r) => r.tool },
                { header: 'Calls', numeric: true, cell: (r) => count(r.calls) },
                { header: 'Refused', numeric: true, cell: (r) => count(r.blocked) },
                { header: 'Failed', numeric: true, cell: (r) => count(r.failed) },
                { header: 'Success', numeric: true, cell: (r) => percentage(r.successRate) },
                { header: 'Average latency', numeric: true, cell: (r) => duration(r.averageLatencyMs) },
              ]}
            />

            <div className={styles.charts}>
              <SectionCard title="Task completion (reviewed delegations)">
                <p>{count(data.taskCompletion.completed)} completed · {count(data.taskCompletion.partial)} partial · {count(data.taskCompletion.failed)} failed or never run</p>
              </SectionCard>
              <SectionCard title="Automated verification">
                <p>{count(data.automatedVerification.objectiveMet)} of {count(data.automatedVerification.reviewed)} reviewed met the objective</p>
                <p className={styles.note}>{count(data.automatedVerification.notReviewed)} executions weren’t reviewed. A model reviewer’s verdict, not a fact check.</p>
              </SectionCard>
              <SectionCard title="User feedback (workflows)">
                <p>{count(data.userFeedback.accepted)} accepted · {count(data.userFeedback.rejected)} rejected</p>
              </SectionCard>
            </div>
          </div>
        )}
      </QueryState>
    </div>
  );
}
