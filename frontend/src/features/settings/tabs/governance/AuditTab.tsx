import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button, EmptyState, Skeleton } from '@/components/ui';
import { agentGovernanceService as service, type AuditFilters, type GovernanceCatalog } from '@/services/agentGovernanceService';
import { extractErrorMessage } from '@/utils/errors';
import { when, words } from './shared';
import styles from './Governance.module.css';

export function AuditTab({ catalog, userKey }: { catalog: GovernanceCatalog; userKey: string }) {
  const [draft, setDraft] = useState<AuditFilters>({});
  const [filters, setFilters] = useState<AuditFilters>({});
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['agent-governance', userKey, 'audit', filters, page],
    queryFn: () => service.audit(filters, page),
  });
  const verify = useMutation({ mutationFn: () => service.verifyAudit(), onError: (e) => toast.error(extractErrorMessage(e)) });
  const download = useMutation({
    mutationFn: (format: 'csv' | 'json') => service.exportAudit(filters, format),
    onError: (e) => toast.error(extractErrorMessage(e)),
  });

  const personName = (id: string) => catalog.users.find((u) => u.id === id)?.name ?? id;
  const text = (label: string, key: keyof AuditFilters, type = 'text') => (
    <label className={styles.field}>
      {label}
      <input type={type} value={draft[key] ?? ''} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))} />
    </label>
  );
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.limit)) : 1;

  return (
    <div className={styles.stack}>
      <form
        className={styles.card}
        onSubmit={(event) => {
          event.preventDefault();
          setPage(1);
          setFilters(draft);
        }}
      >
        <div className={styles.grid}>
          {text('Search', 'search')}
          {text('Event type', 'eventType')}
          {text('Outcome', 'outcome')}
          {text('Request or execution id', 'correlationId')}
          {text('From', 'from', 'date')}
          {text('To', 'to', 'date')}
          <label className={styles.field}>
            Person
            <select value={draft.actorUserId ?? ''} onChange={(e) => setDraft((d) => ({ ...d, actorUserId: e.target.value }))}>
              <option value="">Anyone</option>
              {catalog.users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className={styles.row}>
          <Button type="submit" size="sm">
            Apply filters
          </Button>
          <Button type="button" size="sm" variant="outline" loading={download.isPending} onClick={() => download.mutate('csv')}>
            Export CSV
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={download.isPending} onClick={() => download.mutate('json')}>
            Export JSON
          </Button>
          <Button type="button" size="sm" variant="ghost" loading={verify.isPending} onClick={() => verify.mutate()}>
            Check integrity
          </Button>
        </div>
        {verify.data && (
          <p className={verify.data.ok ? styles.muted : styles.warning} role="status">
            {verify.data.ok
              ? `${verify.data.checked} records checked: no alteration or gap found.`
              : `Integrity problems: ${verify.data.problems.join(' ')}`}
          </p>
        )}
      </form>

      {list.isLoading && <Skeleton height={200} />}
      {list.isError && <p className={styles.warning}>{extractErrorMessage(list.error)}</p>}
      {list.data?.items.length === 0 && <EmptyState compact title="No matching audit records" />}
      {!!list.data?.items.length && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Time</th>
                <th>Event</th>
                <th>Person</th>
                <th>Agent / tool</th>
                <th>Outcome</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((event) => (
                <tr key={event.seq}>
                  <td>{when(event.occurredAt)}</td>
                  <td>{words(event.eventType)}</td>
                  <td>{personName(event.actorUserId)}</td>
                  <td>{[event.agentId, event.specialistId, event.tool].filter(Boolean).join(' · ')}</td>
                  <td>{words(event.outcome)}</td>
                  <td>
                    {event.reason}
                    <details>
                      <summary>More</summary>
                      <pre className={styles.payload}>
                        {JSON.stringify(
                          {
                            requestId: event.correlationId,
                            executionId: event.executionId,
                            parentExecutionId: event.parentExecutionId,
                            category: event.category,
                            ...event.details,
                          },
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className={styles.row}>
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Newer
          </Button>
          <span className={styles.muted}>
            Page {page} of {pages}
          </span>
          <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Older
          </Button>
        </div>
      )}
    </div>
  );
}
