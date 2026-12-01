import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { SectionCard, StatTile } from '@/components/ui';
import { agentMonitoringAdminService, EXECUTION_STATUSES, type MonitoringFilters } from '@/services/agentMonitoringAdminService';
import { AdminPagination } from '../components/AdminPagination';
import { ExecutionDetailDrawer, type ExecutionRef } from './ExecutionDetailDrawer';
import { Select, TextFilter } from './filters';
import { count, dateTime, DataTable, duration, humanize, NONE, QueryState, StatusBadge } from './shared';
import styles from './AgentMonitoring.module.css';

const PAGE_SIZE = 25;
const BUSY_REFRESH_MS = 10_000;
const IDLE_REFRESH_MS = 60_000;

export function ExecutionMonitorTab({ filters, live }: { filters: MonitoringFilters; live: boolean }) {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<ExecutionRef | null>(null);

  const scope = { ...filters };
  const listFilters = { ...scope, status: status || undefined, search: search || undefined };
  const key = JSON.stringify(listFilters);
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    // A changed filter starts again at the first page.
    setLastKey(key);
    setPage(1);
  }

  const overview = useQuery({
    queryKey: ['agent-monitoring', 'overview', scope],
    queryFn: () => agentMonitoringAdminService.overview(scope),
    refetchInterval: live ? (q) => (q.state.data?.now.working ? BUSY_REFRESH_MS : IDLE_REFRESH_MS) : false,
  });
  // Polls quickly only while something is running; paused in a background tab.
  const refresh = live ? (overview.data?.now.working ? BUSY_REFRESH_MS : IDLE_REFRESH_MS) : false;
  const list = useQuery({
    queryKey: ['agent-monitoring', 'executions', listFilters, page],
    queryFn: () => agentMonitoringAdminService.executions({ ...listFilters, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
    refetchInterval: refresh,
  });

  return (
    <div className={styles.stack}>
      <QueryState query={overview}>
        {(data) => {
          const of = (s: string) => data.byStatus[s] ?? 0;
          return (
            <div className={styles.grid}>
              <StatTile label="Working now" value={data.now.working} />
              <StatTile label="Waiting for approval now" value={data.now.waitingForApproval} />
              <StatTile label="Completed in range" value={of('completed')} />
              <StatTile label="Failed or timed out in range" value={of('failed') + of('timed_out')} />
              <StatTile label="Cancelled in range" value={of('cancelled')} />
              <StatTile label="Interrupted in range" value={of('interrupted')} />
            </div>
          );
        }}
      </QueryState>

      <div className={styles.filters}>
        <Select label="Status" value={status} onChange={setStatus} all="All statuses" options={EXECUTION_STATUSES.map((s) => ({ value: s, label: humanize(s) }))} />
        <TextFilter label="Execution ID starts with" value={search} onChange={setSearch} />
      </div>

      <SectionCard title={live ? 'Executions (live)' : 'Executions'}>
        <QueryState query={list}>
          {(data) => (
            <>
              <DataTable
                label="Executions"
                empty="No executions match. Records begin when monitoring is switched on."
                rows={data.items}
                rowKey={(r) => `${r.organizationId}:${r.executionId}`}
                columns={[
                  {
                    header: 'Execution',
                    cell: (r) => (
                      <button type="button" className={styles.linkButton} onClick={() => setTarget({ executionId: r.executionId, organizationId: r.organizationId })}>
                        {r.executionId.slice(0, 18)}
                      </button>
                    ),
                  },
                  { header: 'Organization', cell: (r) => r.organizationName || NONE },
                  { header: 'Agent', cell: (r) => r.agentName },
                  { header: 'Type', cell: (r) => humanize(r.executionType) },
                  { header: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
                  {
                    header: 'Current task',
                    cell: (r) => (
                      <>
                        {r.currentTask ?? NONE}
                        {r.progress ? ` (${r.progress.done}/${r.progress.total} ${r.progress.unit})` : ''}
                      </>
                    ),
                  },
                  { header: 'Provider · model', cell: (r) => [r.provider, r.model].filter(Boolean).join(' · ') || NONE },
                  { header: 'Retries', numeric: true, cell: (r) => count(r.retryCount) },
                  { header: 'Duration', numeric: true, cell: (r) => duration(r.durationMs) },
                  { header: 'Started', cell: (r) => dateTime(r.startedAt) },
                ]}
              />
              {data.totalIsCapped && <p className={styles.note}>More than {count(data.total)} match; narrow the filters to see the rest.</p>}
              <AdminPagination page={data.page} limit={data.pageSize} total={data.total} onChange={setPage} />
            </>
          )}
        </QueryState>
      </SectionCard>

      <ExecutionDetailDrawer target={target} onClose={() => setTarget(null)} onOpen={setTarget} />
    </div>
  );
}
