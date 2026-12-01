import type { ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { Badge, Button, EmptyState, SectionCard, Skeleton, type BadgeVariant } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import shared from '../adminShared.module.css';
import styles from './AgentMonitoring.module.css';

export const NONE = '—';

export const humanize = (value: string | null | undefined) =>
  value ? value.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : NONE;

export const count = (value: number | null | undefined) =>
  value === null || value === undefined ? NONE : value.toLocaleString('en-US');

/** A share the server worked out. Null means there was nothing to divide by. */
export const percentage = (value: number | null | undefined) =>
  value === null || value === undefined ? NONE : `${value}%`;

export const credits = (value: number | null | undefined) =>
  value === null || value === undefined ? NONE : value.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** Provider cost is often a fraction of a cent, which two decimals would show as nothing. */
export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined) return NONE;
  const small = value !== 0 && Math.abs(value) < 1;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: small ? 4 : 2,
  }).format(value);
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return NONE;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const dateTime = (value: string | null | undefined) => (value ? new Date(value).toLocaleString() : NONE);

const STATUS_VARIANT: Record<string, BadgeVariant> = {
  completed: 'success', recovered: 'success', connected: 'success', settled: 'success',
  partially_completed: 'warning', waiting_for_approval: 'warning', interrupted: 'warning', pending: 'warning',
  failed: 'danger', timed_out: 'danger', unresolved: 'danger', error: 'danger',
  running: 'info', planning: 'info', delegating: 'info', verifying: 'info', retrying: 'info',
};

export function StatusBadge({ status }: { status: string }) {
  // The label carries the meaning; colour only supports it.
  return <Badge variant={STATUS_VARIANT[status] ?? 'neutral'}>{humanize(status)}</Badge>;
}

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
  numeric?: boolean;
}

export function DataTable<T>({
  label, columns, rows, rowKey, empty = 'Nothing in this range.',
}: {
  label: string;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  empty?: string;
}) {
  if (!rows.length) return <EmptyState compact title={empty} />;
  return (
    <div className={shared.tableWrap}>
      <table className={`${shared.table} ${styles.table}`} aria-label={label}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.header} className={c.numeric ? styles.numeric : undefined}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((c) => (
                <td key={c.header} className={c.numeric ? styles.numeric : undefined}>{c.cell(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TableCard<T>({ title, note, ...table }: { title: string; note?: ReactNode } & Omit<Parameters<typeof DataTable<T>>[0], 'label'>) {
  return (
    <SectionCard title={title}>
      {note && <p className={styles.note}>{note}</p>}
      <DataTable label={title} {...(table as Omit<Parameters<typeof DataTable<T>>[0], 'label'>)} />
    </SectionCard>
  );
}

/** Loading and failure for one request. Never shows placeholder figures. */
export function QueryState<T>({ query, children }: { query: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isError) {
    return (
      <EmptyState
        title="Couldn't load this"
        description={extractErrorMessage(query.error)}
        action={<Button variant="secondary" size="sm" onClick={() => void query.refetch()}>Try again</Button>}
      />
    );
  }
  return (
    <div className={styles.stack} role="status" aria-label="Loading">
      <Skeleton height={72} />
      <Skeleton height={200} />
    </div>
  );
}

export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className={styles.facts}>
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A link only if it is a web address. */
export function TraceLink({ url, id }: { url: string | null | undefined; id: string | null | undefined }) {
  if (url && /^https?:\/\//i.test(url)) {
    return <a href={url} target="_blank" rel="noopener noreferrer">Open trace</a>;
  }
  return id ? <span className={shared.mono}>{id}</span> : <>{NONE}</>;
}
