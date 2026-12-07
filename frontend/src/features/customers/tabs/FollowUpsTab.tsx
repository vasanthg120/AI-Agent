import { memo, useState } from 'react';
import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { FiAlertTriangle, FiBell, FiCalendar, FiClock, FiMoreHorizontal, FiRefreshCw, FiTrendingUp, FiUsers } from 'react-icons/fi';
import clsx from 'clsx';
import { Badge, Button, Dropdown, PageHeader, StatTile } from '@/components/ui';
import { DataTable, Pagination, TableToolbar } from '@/components/board';
import type { DataTableColumn } from '@/components/board';
import {
  customerGrowthService,
  FOLLOW_UP_STATUS_LABEL,
  FOLLOW_UP_STATUS_VARIANT,
  type FollowUp,
  type FollowUpView,
} from '@/services/customerGrowthService';
import { useAuthStore } from '@/stores/authStore';
import { can } from '@/utils/access';
import { formatCurrency } from '@/utils/currency';
import { extractErrorMessage } from '@/utils/errors';
import { useFollowUpActions } from '../growth/FollowUpActions';
import growth from '../growth/growth.module.css';
import customerStyles from '../customers.module.css';
import styles from './tabs.module.css';

const VIEWS: { id: FollowUpView; label: string }[] = [
  { id: 'all', label: 'All follow-ups' },
  { id: 'upcoming', label: 'Upcoming reorders' },
  { id: 'due_today', label: 'Due today' },
  { id: 'overdue', label: 'Overdue' },
  { id: 'not_contacted', label: 'Not contacted' },
  { id: 'contacted', label: 'Contacted' },
  { id: 'quotation_sent', label: 'Quotation sent' },
  { id: 'converted', label: 'Converted to order' },
  { id: 'lost', label: 'Lost opportunities' },
];

const METHOD_LABEL = { predicted: 'Predicted', estimated: 'Estimated', manual: 'Set by hand' } as const;
const money = (value: number | null | undefined, currency: string) => (value === null || value === undefined ? '—' : formatCurrency(value, currency));

// Customer Follow-ups / Reorder Reminders — every customer due (or nearly due)
// to buy again, worked out from their own purchase history (backend
// customer-growth/), one opportunity per purchase cycle. In-page inside
// /customers like the other tabs; opening a row opens the customer.
export const FollowUpsTab = memo(function FollowUpsTab({
  tabs,
  offstage,
  onOpenCustomer,
}: {
  tabs: ReactNode;
  offstage: boolean;
  onOpenCustomer: (customerId: string) => void;
}) {
  const me = useAuthStore((s) => s.user);
  const canEdit = can(me, 'customers', 'edit');
  const queryClient = useQueryClient();
  const [view, setView] = useState<FollowUpView>('all');
  const [search, setSearch] = useState('');
  const [mine, setMine] = useState(false);
  const [page, setPage] = useState(1);
  const [syncing, setSyncing] = useState(false);
  const { menu, dialog } = useFollowUpActions({ canEdit, onOpenCustomer });

  const dashboard = useQuery({ queryKey: ['customer-growth', 'dashboard'], queryFn: () => customerGrowthService.dashboard(), enabled: !offstage });
  const list = useQuery({
    queryKey: ['customer-growth', 'follow-ups', view, search, mine, page],
    queryFn: () => customerGrowthService.listFollowUps({ view, search, mine, page, pageSize: 25 }),
    enabled: !offstage,
    placeholderData: keepPreviousData,
  });

  const refresh = async () => {
    setSyncing(true);
    try {
      const r = await customerGrowthService.sync();
      toast.success(`Follow-ups refreshed: ${r.created} new, ${r.converted} converted to orders.`);
      void queryClient.invalidateQueries({ queryKey: ['customer-growth'] });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setSyncing(false);
    }
  };

  const d = dashboard.data;
  const currency = d?.currency ?? 'INR';
  const columns: DataTableColumn<FollowUp>[] = [
    {
      key: 'customer',
      header: 'Customer',
      alwaysVisible: true,
      render: (f) => (
        <span>
          <strong>{f.customerName}</strong>
          {f.company && f.company !== f.customerName && <span className={growth.muted}> · {f.company}</span>}
          <br />
          <span className={growth.note}>ID {f.customerId.slice(0, 8)}</span>
        </span>
      ),
    },
    { key: 'lastPurchase', header: 'Last purchase', render: (f) => f.lastPurchaseOn ?? '—' },
    { key: 'lastValue', header: 'Last order value', align: 'right', render: (f) => money(f.lastOrderValue, f.currency) },
    {
      key: 'lastMargin',
      header: 'Last order margin',
      align: 'right',
      render: (f) => (f.lastOrderMarginPct === null || f.lastOrderMarginPct === undefined ? <span className={growth.muted}>Not calculated</span> : `${f.lastOrderMarginPct}%`),
    },
    {
      key: 'expected',
      header: 'Expected reorder',
      render: (f) => (
        <span title={METHOD_LABEL[f.method]}>
          {f.expectedReorderOn} <Badge variant={f.method === 'predicted' ? 'accent' : f.method === 'manual' ? 'info' : 'neutral'}>{METHOD_LABEL[f.method]}</Badge>
        </span>
      ),
    },
    { key: 'assigned', header: 'Salesperson', render: (f) => f.assignedName ?? <span className={growth.muted}>Unassigned</span> },
    {
      key: 'products',
      header: 'Recommended products',
      render: (f) =>
        f.recommendedProducts.length ? (
          <span title={f.recommendedProducts.map((p) => `${p.name}${p.quantity ? ` × ${p.quantity}` : ''}`).join('\n')}>
            {f.recommendedProducts
              .slice(0, 2)
              .map((p) => p.name)
              .join(', ')}
            {f.recommendedProducts.length > 2 ? ` +${f.recommendedProducts.length - 2}` : ''}
          </span>
        ) : (
          <span className={growth.muted}>—</span>
        ),
    },
    { key: 'value', header: 'Est. opportunity', align: 'right', render: (f) => money(f.estimatedValue, f.currency) },
    {
      key: 'status',
      header: 'Status',
      render: (f) => <Badge variant={FOLLOW_UP_STATUS_VARIANT[f.status]}>{FOLLOW_UP_STATUS_LABEL[f.status]}</Badge>,
    },
    {
      key: 'next',
      header: 'Next follow-up',
      render: (f) =>
        f.dueState === 'closed' ? (
          '—'
        ) : (
          <Badge variant={f.dueState === 'overdue' ? 'danger' : f.dueState === 'due_today' ? 'warning' : 'neutral'}>{f.dueOn}</Badge>
        ),
    },
    {
      key: 'actions',
      header: '',
      alwaysVisible: true,
      render: (f) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Dropdown
            align="right"
            trigger={
              <Button type="button" variant="ghost" size="sm" aria-label={`Actions for ${f.customerName}`}>
                <FiMoreHorizontal />
              </Button>
            }
            items={menu(f)}
          />
        </span>
      ),
    },
  ];

  return (
    <div className={customerStyles.page} hidden={offstage}>
      {tabs}
      <PageHeader
        icon={FiBell}
        title="Customer Follow-ups"
        subtitle="Reorder reminders worked out from each customer’s own purchase history."
        actions={
          canEdit ? (
            <Button type="button" variant="secondary" size="sm" leftIcon={<FiRefreshCw />} loading={syncing} onClick={() => void refresh()}>
              Refresh
            </Button>
          ) : undefined
        }
      />

      <div className={growth.metrics}>
        <StatTile icon={FiUsers} label="Total customers" value={d ? d.totalCustomers.toLocaleString() : '—'} />
        <StatTile icon={FiCalendar} label="Upcoming reorders" value={d ? d.upcomingReorders : '—'} active={view === 'upcoming'} onClick={() => (setView('upcoming'), setPage(1))} />
        <StatTile icon={FiClock} label="Follow-ups due today" value={d ? d.followUpsDueToday : '—'} active={view === 'due_today'} onClick={() => (setView('due_today'), setPage(1))} />
        <StatTile icon={FiAlertTriangle} label="Overdue follow-ups" value={d ? d.overdueFollowUps : '—'} active={view === 'overdue'} onClick={() => (setView('overdue'), setPage(1))} />
        <StatTile icon={FiTrendingUp} label="Potential sales pipeline" value={d ? formatCurrency(d.potentialPipeline, currency) : '—'} />
        <StatTile
          icon={FiTrendingUp}
          label={d && d.potentialGrossProfit !== null ? `Potential gross profit (${d.grossProfitCoverage.withMargin}/${d.grossProfitCoverage.open})` : 'Potential gross profit'}
          value={d ? (d.potentialGrossProfit === null ? 'Not calculated' : formatCurrency(d.potentialGrossProfit, currency)) : '—'}
        />
      </div>
      {d && <p className={growth.note}>{d.note} Today is {d.today} ({d.timeZone}).</p>}

      <div className={growth.views} role="tablist" aria-label="Follow-up views">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            role="tab"
            aria-selected={view === v.id}
            className={clsx(growth.viewChip, view === v.id && growth.viewChipActive)}
            onClick={() => {
              setView(v.id);
              setPage(1);
            }}
          >
            {v.label}
          </button>
        ))}
      </div>

      <TableToolbar
        searchValue={search}
        onSearchChange={(value) => {
          setSearch(value);
          setPage(1);
        }}
        searchPlaceholder="Search customer"
        filters={
          <button
            type="button"
            className={clsx(styles.inlineSelect, mine && styles.inlineSelectActive)}
            aria-pressed={mine}
            onClick={() => {
              setMine((v) => !v);
              setPage(1);
            }}
          >
            My follow-ups only
          </button>
        }
      />

      <DataTable
        columns={columns}
        rows={list.data?.items ?? []}
        rowKey={(f) => f.id}
        loading={list.isLoading}
        busy={list.isFetching}
        onRowClick={(f) => onOpenCustomer(f.customerId)}
        emptyState={
          <p className={customerStyles.none}>
            {list.isError ? extractErrorMessage(list.error) : 'No follow-ups in this view. Customers appear here as their next reorder approaches.'}
          </p>
        }
      />
      {list.data && <Pagination page={list.data.page} pageSize={list.data.pageSize} total={list.data.total} itemLabel="follow-ups" onPageChange={setPage} />}
      {dialog}
    </div>
  );
});
