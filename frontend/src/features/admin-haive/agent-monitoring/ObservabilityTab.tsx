import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { SectionCard, StatTile } from '@/components/ui';
import { ADMIN_ROUTES } from '@/constants/routes';
import { agentMonitoringAdminService, type MonitoringFilters } from '@/services/agentMonitoringAdminService';
import { AdminPagination } from '../components/AdminPagination';
import { TextFilter } from './filters';
import { count, dateTime, DataTable, Facts, humanize, NONE, percentage, QueryState, StatusBadge, TableCard, TraceLink } from './shared';
import styles from './AgentMonitoring.module.css';

const PAGE_SIZE = 25;

export function ObservabilityTab({ filters }: { filters: MonitoringFilters }) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const params = { ...filters, search: search || undefined };
  const key = JSON.stringify(params);
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setPage(1);
  }

  const summary = useQuery({ queryKey: ['agent-monitoring', 'observability', filters], queryFn: () => agentMonitoringAdminService.observability(filters) });
  const traces = useQuery({
    queryKey: ['agent-monitoring', 'traces', params, page],
    queryFn: () => agentMonitoringAdminService.traces({ ...params, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  return (
    <div className={styles.stack}>
      <QueryState query={summary}>
        {({ configuration: c, availability }) => (
          <div className={styles.stack}>
            <SectionCard title="Configuration">
              <Facts
                items={[
                  ['Tracing', !c.configured ? 'Not configured' : c.enabled ? 'Enabled' : 'Disabled'],
                  ['Last connection test', c.configured ? <StatusBadge key="c" status={c.connectionStatus} /> : NONE],
                  ['Tested at', dateTime(c.lastTestedAt)],
                  ['Last test error', c.lastError ?? NONE],
                  ['Server', c.configured ? c.baseUrl : NONE],
                  ['Environment', humanize(c.environment)],
                  ['Sampling', `${c.samplingRate}%`],
                  ['Prompts and replies sent to Langfuse', c.captureInputOutput ? 'Yes' : 'No'],
                ]}
              />
              <p className={styles.note}>
                Keys are managed only in <Link to={ADMIN_ROUTES.settings}>Settings → Langfuse</Link>. The connection status is from the
                last test run there, not a live check. HaiVE works normally without Langfuse.
              </p>
            </SectionCard>

            <div className={styles.grid}>
              <StatTile label="Model calls" value={availability.modelCalls} />
              <StatTile label="Calls with a trace" value={availability.tracedCalls} />
              <StatTile label="Trace availability" value={percentage(availability.tracedShare)} />
            </div>
            <TableCard
              title="Trace availability by day (UTC)"
              rows={availability.daily}
              rowKey={(r) => r.date}
              columns={[
                { header: 'Date', cell: (r) => r.date },
                { header: 'Model calls', numeric: true, cell: (r) => count(r.calls) },
                { header: 'With a trace', numeric: true, cell: (r) => count(r.traced) },
              ]}
            />
          </div>
        )}
      </QueryState>

      <div className={styles.filters}>
        <TextFilter label="Execution ID starts with" value={search} onChange={setSearch} />
      </div>
      <SectionCard title="Executions and their traces">
        <QueryState query={traces}>
          {(data) => (
            <>
              <DataTable
                label="Trace references"
                empty="No monitored execution has a trace in this range."
                rows={data.items}
                rowKey={(r) => `${r.organizationId}:${r.executionId}`}
                columns={[
                  { header: 'Execution', cell: (r) => r.executionId },
                  { header: 'Organization', cell: (r) => r.organizationName || NONE },
                  { header: 'Type', cell: (r) => humanize(r.executionType) },
                  { header: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
                  { header: 'Started', cell: (r) => dateTime(r.createdAt) },
                  { header: 'Trace ID', cell: (r) => r.langfuseTraceId },
                  { header: 'Link', cell: (r) => <TraceLink url={r.langfuseTraceUrl} id={null} /> },
                ]}
              />
              <AdminPagination page={data.page} limit={data.pageSize} total={data.total} onChange={setPage} />
            </>
          )}
        </QueryState>
      </SectionCard>
    </div>
  );
}
