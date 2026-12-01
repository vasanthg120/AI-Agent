import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Drawer, SectionCard, StatTile } from '@/components/ui';
import { agentMonitoringAdminService, FAILURE_CATEGORIES, type FailureCounts, type MonitoringFilters } from '@/services/agentMonitoringAdminService';
import { AdminLineChart } from '../components/AdminLineChart';
import { AdminPagination } from '../components/AdminPagination';
import { Select, TextFilter } from './filters';
import { count, dateTime, DataTable, Facts, humanize, NONE, percentage, QueryState, StatusBadge, TableCard, TraceLink, type Column } from './shared';
import styles from './AgentMonitoring.module.css';

const PAGE_SIZE = 25;
const RECOVERY = ['pending', 'recovered', 'unresolved', 'unknown'];

const failureColumns = <T extends FailureCounts>(header: string, name: (row: T) => string): Column<T>[] => [
  { header, cell: name },
  { header: 'Errors', numeric: true, cell: (r) => count(r.occurrences) },
  { header: 'Recovered', numeric: true, cell: (r) => count(r.recovered) },
  { header: 'Unresolved', numeric: true, cell: (r) => count(r.unresolved) },
  { header: 'Recovery rate', numeric: true, cell: (r) => percentage(r.recoveryRate) },
];

function Breakdown<T extends FailureCounts>({ title, header, rows, name }: { title: string; header: string; rows: T[]; name: (row: T) => string }) {
  return <TableCard title={title} rows={rows} rowKey={(r: T) => name(r) + r.occurrences + r.records} columns={failureColumns<T>(header, name)} />;
}

function FailureDrawer({ errorId, onClose }: { errorId: string | null; onClose: () => void }) {
  const query = useQuery({
    queryKey: ['agent-monitoring', 'failure', errorId],
    queryFn: () => agentMonitoringAdminService.failure(errorId!),
    enabled: !!errorId,
  });
  return (
    <Drawer open={!!errorId} onClose={onClose} title="Failure investigation" width={720}>
      {errorId && (
        <QueryState query={query}>
          {({ failure: f, execution, related }) => (
            <div className={styles.stack}>
              <Facts
                items={[
                  ['Error ID', f.errorId],
                  ['Category', humanize(f.category)],
                  ['Error type', f.errorType || NONE],
                  ['Error code', f.errorCode || NONE],
                  ['HTTP status', f.statusCode ?? NONE],
                  ['Safe diagnostic', f.message],
                  ['First seen', dateTime(f.createdAt)],
                  ['Last seen', dateTime(f.lastSeenAt)],
                  ['Times in this execution', count(f.occurrences)],
                  ['Retries', count(f.retryCount)],
                  ['Recovery', <StatusBadge key="r" status={f.recoveryStatus} />],
                  ['Task eventually completed', f.taskCompleted === null ? 'Not known' : f.taskCompleted ? 'Yes' : 'No'],
                  ['Agent', f.agentName || f.agentId || NONE],
                  ['Specialist', f.specialist || NONE],
                  ['Provider and model', [f.provider, f.model].filter(Boolean).join(' · ') || NONE],
                  ['Tool', f.tool || NONE],
                  ['Execution ID', f.executionId || NONE],
                  ['Caught at', f.source || NONE],
                  ['Execution outcome', execution ? <StatusBadge key="e" status={execution.status} /> : 'No execution record'],
                  ['Langfuse trace', <TraceLink key="t" url={execution?.langfuseTraceUrl} id={f.langfuseTraceId} />],
                ]}
              />
              <SectionCard title="Other failures in this execution">
                <DataTable
                  label="Related failures"
                  empty="None."
                  rows={related}
                  rowKey={(r) => r.errorId}
                  columns={[
                    { header: 'Category', cell: (r) => humanize(r.category) },
                    { header: 'Diagnostic', cell: (r) => r.message },
                    { header: 'Recovery', cell: (r) => <StatusBadge status={r.recoveryStatus} /> },
                  ]}
                />
              </SectionCard>
            </div>
          )}
        </QueryState>
      )}
    </Drawer>
  );
}

export function FailuresTab({ filters }: { filters: MonitoringFilters }) {
  const [category, setCategory] = useState('');
  const [recoveryStatus, setRecoveryStatus] = useState('');
  const [tool, setTool] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const params = { ...filters, category: category || undefined, recoveryStatus: recoveryStatus || undefined, tool: tool || undefined };
  const key = JSON.stringify(params);
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setPage(1);
  }

  const summary = useQuery({ queryKey: ['agent-monitoring', 'failure-summary', params], queryFn: () => agentMonitoringAdminService.failureSummary(params) });
  const list = useQuery({
    queryKey: ['agent-monitoring', 'failures', params, page],
    queryFn: () => agentMonitoringAdminService.failures({ ...params, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  return (
    <div className={styles.stack}>
      <div className={styles.filters}>
        <Select label="Category" value={category} onChange={setCategory} all="All categories" options={FAILURE_CATEGORIES.map((c) => ({ value: c, label: humanize(c) }))} />
        <Select label="Recovery" value={recoveryStatus} onChange={setRecoveryStatus} all="Any" options={RECOVERY.map((r) => ({ value: r, label: humanize(r) }))} />
        <TextFilter label="Tool" value={tool} onChange={setTool} />
      </div>

      <QueryState query={summary}>
        {(data) => (
          <div className={styles.stack}>
            {data.notes.map((note) => <p key={note} className={styles.note}>{note}</p>)}
            <div className={styles.grid}>
              <StatTile label="Total errors" value={data.totals?.occurrences ?? 0} />
              <StatTile label="Executions affected" value={data.affectedExecutions} />
              <StatTile label="Recovery rate" value={percentage(data.totals?.recoveryRate)} />
              <StatTile label="Unresolved failure records" value={data.totals?.unresolved ?? 0} />
              <StatTile label="Still running" value={data.totals?.pending ?? 0} />
            </div>
            <div className={styles.charts}>
              <SectionCard title="Errors per day (UTC)">
                <AdminLineChart data={data.daily.map((d) => ({ date: d.date, value: d.occurrences }))} />
              </SectionCard>
              <SectionCard title="Errors per month (UTC)">
                <AdminLineChart data={data.monthly.map((d) => ({ date: d.month, value: d.occurrences }))} />
              </SectionCard>
            </div>
            <Breakdown title="Recovery trend by day" header="Date" rows={data.daily} name={(r) => r.date} />
            <Breakdown title="Errors by category" header="Category" rows={data.byCategory} name={(r) => humanize(r.category)} />
            <Breakdown title="Errors by provider" header="Provider" rows={data.byProvider} name={(r) => r.provider} />
            <Breakdown title="Errors by agent" header="Agent" rows={data.byAgent} name={(r) => r.agentName} />
            <Breakdown title="Errors by tool" header="Tool" rows={data.byTool} name={(r) => r.tool} />
            <TableCard
              title="Repeated failures (3 or more)"
              empty="No failure repeated three times."
              rows={data.repeated}
              rowKey={(r) => `${r.category}:${r.errorCode}:${r.provider}:${r.tool}`}
              columns={[
                { header: 'Category', cell: (r) => humanize(r.category) },
                { header: 'Code', cell: (r) => r.errorCode || NONE },
                { header: 'Provider or tool', cell: (r) => r.tool || r.provider || NONE },
                { header: 'Errors', numeric: true, cell: (r) => count(r.occurrences) },
                { header: 'Executions', numeric: true, cell: (r) => count(r.executions) },
              ]}
            />
          </div>
        )}
      </QueryState>

      <SectionCard title="Failure records">
        <QueryState query={list}>
          {(data) => (
            <>
              <DataTable
                label="Failure records"
                empty="No failures match."
                rows={data.items}
                rowKey={(r) => r.errorId}
                columns={[
                  { header: 'Seen', cell: (r) => dateTime(r.createdAt) },
                  { header: 'Organization', cell: (r) => r.organizationName || NONE },
                  {
                    header: 'Category',
                    cell: (r) => (
                      <button type="button" className={styles.linkButton} onClick={() => setOpen(r.errorId)}>{humanize(r.category)}</button>
                    ),
                  },
                  { header: 'Diagnostic', cell: (r) => r.message },
                  { header: 'Provider or tool', cell: (r) => r.tool || r.provider || NONE },
                  { header: 'Times', numeric: true, cell: (r) => count(r.occurrences) },
                  { header: 'Recovery', cell: (r) => <StatusBadge status={r.recoveryStatus} /> },
                ]}
              />
              <AdminPagination page={data.page} limit={data.pageSize} total={data.total} onChange={setPage} />
            </>
          )}
        </QueryState>
      </SectionCard>

      <FailureDrawer errorId={open} onClose={() => setOpen(null)} />
    </div>
  );
}
