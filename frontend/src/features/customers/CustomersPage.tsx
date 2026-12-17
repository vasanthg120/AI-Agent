import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import dayjs from 'dayjs';
import toast from 'react-hot-toast';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FiActivity,
  FiAlertCircle,
  FiAlignJustify,
  FiArchive,
  FiArrowDown,
  FiBell,
  FiBellOff,
  FiBox,
  FiCalendar,
  FiCheckCircle,
  FiCheckSquare,
  FiClock,
  FiColumns,
  FiCpu,
  FiCreditCard,
  FiDownload,
  FiEdit3,
  FiFileText,
  FiFilter,
  FiInbox,
  FiLayers,
  FiUpload,
  FiLink2,
  FiMail,
  FiMaximize2,
  FiMessageSquare,
  FiMoreHorizontal,
  FiPackage,
  FiPhone,
  FiPlus,
  FiRotateCcw,
  FiSearch,
  FiShoppingBag,
  FiTrendingUp,
  FiUserCheck,
  FiUsers,
  FiXCircle,
} from 'react-icons/fi';
import type { IconType } from 'react-icons';
import clsx from 'clsx';
import {
  AnimatedNumber,
  Avatar,
  Badge,
  Button,
  DateRangePopup,
  Dropdown,
  EmptyState,
  IconButton,
  Input,
  MultiSelectDropdown,
  PageHeader,
  Skeleton,
  Tabs,
} from '@/components/ui';
import type { DateRange, DropdownItem, MultiSelectOption } from '@/components/ui';
import { BoardScroller, Pagination } from '@/components/board';
import { getSocket } from '@/api/socketClient';
import { ROUTES } from '@/constants/routes';
import { useClickOutside } from '@/hooks/useClickOutside';
import {
  customersService,
  type Customer,
  type CustomerFilterKey,
  type CustomerFilters,
  type CustomerListResponse,
  type CustomerSort,
  type CustomerStats,
  type StageKey,
} from '@/services/customersService';
import { formatRelativeTime } from '@/utils/date';
import { formatCurrency } from '@/utils/currency';
import { LiveIndicator } from '@/components/live/LiveIndicator';
import { useLiveData } from '@/hooks/useLiveData';
import { extractErrorMessage } from '@/utils/errors';
import { AddCustomerModal } from './AddCustomerModal';
import { ImportCustomersModal } from './ImportCustomersModal';
import { UnmatchedGatewayPaymentsModal } from './UnmatchedGatewayPaymentsModal';
import { CustomerPanel, type CustomerPreview, type PanelTab } from './CustomerPanel';
import { QuoteDetailDrawer } from './QuoteDetailDrawer';
import type { Job } from '@/services/customerJobsService';
import { JobBoard } from './jobs/JobBoard';
import { jobHeadline, JobPanel, type JobPreview } from './jobs/JobPanel';
import { JobTag } from './jobs/JobTag';
import { StageChip } from './StageChip';
import { GATEWAY_PAYMENT_LABEL, GATEWAY_PAYMENT_VARIANT, TYPE_VARIANT } from './status';
import { CatalogTab } from './tabs/CatalogTab';
import { FollowUpsTab } from './tabs/FollowUpsTab';
import { PurchaseOrdersTab } from './tabs/PurchaseOrdersTab';
import { SalesBoardTab } from './tabs/SalesBoardTab';
import { ScheduleTab } from './tabs/ScheduleTab';
import { StockTab } from './tabs/StockTab';
import { TasksTab } from './tabs/TasksTab';
import styles from './customers.module.css';
import jobStyles from './jobs/jobs.module.css';
import { useAuthStore } from '@/stores/authStore';
import { can } from '@/utils/access';

// The numbers that matter, each one a filter: click to see just those customers. Two rows of six:
// where the work stands (open, untouched, unanswered, unplanned), then how it ends (orders, payment, lost).
const TILES: { id: string; label: string; hint: string; icon: IconType; count: (s: CustomerStats) => number; urgent?: boolean }[] = [
  { id: 'all', label: 'All customers', hint: 'Everyone in the selected source', icon: FiUsers, count: (s) => s.total },
  {
    id: 'open',
    label: 'Open',
    hint: 'An open inquiry or a quotation awaiting a decision — not lost',
    icon: FiActivity,
    count: (s) => s.open,
  },
  {
    id: 'open_inquiry',
    label: 'Open inquiries',
    hint: 'Enquired, and no order has come of it yet',
    icon: FiInbox,
    count: (s) => s.openInquiries,
  },
  {
    id: 'not_actioned',
    label: 'Not actioned',
    hint: 'An open inquiry nobody has emailed or sent a quotation to yet',
    icon: FiAlertCircle,
    count: (s) => s.notActioned,
    urgent: true,
  },
  {
    id: 'no_reply',
    label: 'No reply',
    hint: 'You emailed them and they haven’t answered',
    icon: FiMail,
    count: (s) => s.noReply,
  },
  {
    id: 'no_follow_up',
    label: 'No follow-up',
    hint: 'Nothing planned to follow up with them',
    icon: FiBellOff,
    count: (s) => s.noFollowUp,
  },
  {
    id: 'follow_up',
    label: 'Needs follow-up',
    hint: 'A reply is owed, or it is time to chase',
    icon: FiClock,
    count: (s) => s.needsFollowUp,
    urgent: true,
  },
  {
    id: 'quote_pending',
    label: 'Quote pending',
    hint: 'A quotation is with them, awaiting a decision',
    icon: FiFileText,
    count: (s) => s.quotePending,
  },
  {
    id: 'payment_pending',
    label: 'Payment pending',
    hint: 'Money is outstanding or overdue',
    icon: FiCreditCard,
    count: (s) => s.paymentPending,
  },
  {
    id: 'existing',
    label: 'Existing',
    hint: 'Have ordered at least once',
    icon: FiUserCheck,
    count: (s) => s.existing,
  },
  {
    id: 'converted',
    label: 'Converted',
    hint: 'Ordered, with nothing open since — or their inquiry became an order',
    icon: FiCheckCircle,
    count: (s) => s.converted,
  },
  {
    id: 'lost',
    label: 'Lost',
    hint: 'No order, and the deal was lost, the quotation rejected or the inquiry marked not interested',
    icon: FiXCircle,
    count: (s) => s.lost,
  },
];

// Every way to narrow the table (the tiles above are shortcuts to most of them).
const VIEWS: { id: string; label: string }[] = [
  { id: 'all', label: 'All customers' },
  { id: 'open', label: 'Open' },
  { id: 'open_inquiry', label: 'Open inquiries' },
  { id: 'not_actioned', label: 'Not actioned' },
  { id: 'no_reply', label: 'No reply' },
  { id: 'no_follow_up', label: 'No follow-up' },
  { id: 'new', label: 'New customers' },
  { id: 'existing', label: 'Existing customers' },
  { id: 'returning', label: 'Returning customers' },
  { id: 'converted', label: 'Converted' },
  { id: 'not_converted', label: 'Not converted' },
  { id: 'lost', label: 'Lost' },
  { id: 'active', label: 'Active' },
  { id: 'inactive', label: 'Inactive' },
  { id: 'quote_pending', label: 'Quote pending' },
  { id: 'payment_pending', label: 'Payment pending' },
  { id: 'payment_overdue', label: 'Payment overdue' },
  { id: 'follow_up', label: 'Needs follow-up' },
];

// The board, left to right: who looks after them · what kind of customer ·
// what happened last · then the six steps of the work, each a coloured chip
// (Inquiry → Quote → Order → Payment → Email → Follow-up) · what to do. The
// customer is always the first column; any of the others can be hidden.
type ColumnId = 'owner' | 'phone' | 'contacts' | 'type' | 'activity' | StageKey | 'next' | 'gatewayPayment';
const STAGE_COLUMNS: StageKey[] = ['inquiry', 'quote', 'order', 'payment', 'email', 'followUp'];
// `fold`: where the board has less room (and "Fit to screen" is on), the column gives up its place and what it
// says moves into the customer's own cell — Phone and Contacts first (A), then Rep and Type (B), then the last
// activity (C), then the gateway payment, which moves under the Payment chip (D). customers.module.css sets
// the widths each step needs. The heading and the cells both read it from here, so a column can never fold
// in one and not the other.
type Fold = 'A' | 'B' | 'C' | 'D';
const COLUMNS: { id: ColumnId; label: string; hint: string; sort?: CustomerSort; fold?: Fold }[] = [
  {
    id: 'owner',
    label: 'Customer Rep',
    hint: 'Who looks after them — set by hand, or who looks after them in your CRM',
    sort: 'owner',
    fold: 'B',
  },
  { id: 'phone', label: 'Phone', hint: 'Their phone number', fold: 'A' },
  { id: 'contacts', label: 'Contacts', hint: 'Everyone on record for them — add more from their detail page', fold: 'A' },
  {
    id: 'type',
    label: 'Type',
    hint: 'New: no order yet · Existing: has ordered · Returning: ordered and came back',
    sort: 'type',
    fold: 'B',
  },
  { id: 'activity', label: 'Last activity', hint: 'The latest thing that happened with them', sort: 'activity', fold: 'C' },
  { id: 'inquiry', label: 'Inquiry', hint: 'Their latest inquiry, and whether an order has come of it' },
  { id: 'quote', label: 'Quote', hint: 'Their latest quotation and where it stands', sort: 'quotes' },
  { id: 'order', label: 'Order', hint: 'Whether they have ordered, and how much', sort: 'orders' },
  { id: 'payment', label: 'Payment', hint: 'What is paid and what is still owed on their orders', sort: 'payment' },
  {
    id: 'gatewayPayment',
    label: 'Gateway Payment',
    hint: 'Real payments received through a connected payment provider (e.g. Square, Pantheras POS) — separate from the Payment column above',
    fold: 'D',
  },
  { id: 'email', label: 'Email', hint: 'Whether they answered you, or you owe them an answer' },
  {
    id: 'followUp',
    label: 'Follow-up',
    hint: 'Reminders on their emails and follow-ups that are still to do',
    sort: 'followUp',
  },
  { id: 'next', label: 'Next step', hint: 'What to do now, and why', sort: 'urgency' },
];

// The board's filters. Owner and channel offer what these customers really have; the rest are fixed lists.
const option = (value: string, label = value): MultiSelectOption => ({ value, label });
const FILTERS: {
  key: CustomerFilterKey;
  label: string;
  options: (offered: CustomerListResponse['filterOptions']) => MultiSelectOption[];
}[] = [
  { key: 'owner', label: 'Owner', options: (o) => [...o.owners.map((v) => option(v)), option('none', 'No owner')] },
  {
    key: 'type',
    label: 'Type',
    options: () => [option('new', 'New'), option('existing', 'Existing'), option('returning', 'Returning')],
  },
  {
    key: 'quote',
    label: 'Quote',
    options: () => [
      option('draft', 'Draft'),
      option('sent', 'Sent'),
      option('accepted', 'Accepted'),
      option('rejected', 'Rejected'),
      option('expired', 'Expired'),
      option('none', 'No quote'),
    ],
  },
  {
    key: 'payment',
    label: 'Payment',
    options: () => [
      option('paid', 'Paid'),
      option('partially_paid', 'Part paid'),
      option('unpaid', 'Unpaid'),
      option('overdue', 'Overdue'),
      option('overpaid', 'Overpaid'),
      option('not_recorded', 'Not recorded'),
      option('nothing_due', 'Nothing due'),
    ],
  },
  {
    key: 'mail',
    label: 'Email',
    // The same words as the Email chip, including the one status only the team can set.
    options: () => [
      option('reply_needed', 'Reply needed'),
      option('follow_up', 'No reply yet'),
      option('not_replied', 'Emailed'),
      option('replied', 'Replied'),
      option('not_contacted', 'Not emailed'),
      option('no_reply_needed', 'No reply needed'),
      option('none', 'No emails'),
    ],
  },
  {
    key: 'channel',
    label: 'Inquiry channel',
    options: (o) => [...o.channels.map((v) => option(v)), option('none', 'Not recorded')],
  },
];

const PAGE_SIZE = 25;
const NONE = <span className={styles.none}>—</span>;

// A column's classes — its width, and whether it folds (see COLUMNS) — for its heading and its cells alike.
const FOLD_CLASS: Record<Fold, string> = { A: styles.foldA, B: styles.foldB, C: styles.foldC, D: styles.foldD };
const WIDTH_CLASS: Partial<Record<ColumnId, string>> = {
  owner: styles.ownerCell,
  phone: styles.phoneCell,
  contacts: styles.numCell,
  type: styles.typeCell,
  activity: styles.colActivity,
  gatewayPayment: styles.gatewayCell,
  next: styles.nextCell,
};
const colClass = (id: ColumnId) => {
  const fold = COLUMNS.find((c) => c.id === id)?.fold;
  return clsx(STAGE_COLUMNS.includes(id as StageKey) ? styles.stageCol : WIDTH_CLASS[id], fold && FOLD_CLASS[fold]);
};

// How the viewer left the board: which columns they hid, how tall the rows are, and whether columns fold
// into the customer's cell to fit the screen or all stay, with the board scrolling sideways.
type RowHeight = 'comfortable' | 'compact';
const HIDDEN_KEY = 'haive:customers:hidden-columns';
const HEIGHT_KEY = 'haive:customers:row-height';
const FIT_KEY = 'haive:customers:fit-columns';
function remembered<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is unavailable (private window): the choice simply lasts for this visit.
  }
}

// The Customers page: the customers themselves, and — on its second tab — the
// Job board, the quotations the team is producing. Which tab is open is kept
// in the address bar, so a reload stays where it was. The two panels belong to
// the page, not to a tab: a customer leads to their jobs and a job back to its
// customer, whichever board is behind.
// The 8 top-level workspace tabs, all in-page inside this one route — no
// standalone routes for any of these (see routes/index.tsx: none of these
// ids has its own entry). "More" isn't a content tab — with 8 real tabs,
// nothing overflows the strip, so there's nothing to put there yet.
const MAIN_TABS: { id: string; label: string; icon: ReactNode }[] = [
  { id: 'customers', label: 'Customers', icon: <FiUsers /> },
  { id: 'sales-board', label: 'SalesBoard', icon: <FiTrendingUp /> },
  { id: 'jobs', label: 'Job board', icon: <FiLayers /> },
  { id: 'catalog', label: 'Catalog', icon: <FiPackage /> },
  { id: 'purchase-orders', label: 'Purchase Orders', icon: <FiShoppingBag /> },
  { id: 'stock', label: 'Stock', icon: <FiBox /> },
  { id: 'schedule', label: 'Schedule', icon: <FiCalendar /> },
  { id: 'tasks', label: 'Tasks', icon: <FiCheckSquare /> },
  // Customer Growth (additive): reorder reminders and follow-ups, last so every existing tab keeps its place.
  { id: 'follow-ups', label: 'Follow-ups', icon: <FiBell /> },
];
const MAIN_TAB_IDS = MAIN_TABS.map((t) => t.id);

export function CustomersPage() {
  const me = useAuthStore((s) => s.user);
  const [params, setParams] = useSearchParams();
  // Someone given only the Job Board lands on it rather than on a customer list they can't open.
  const requestedTab = params.get('tab') ?? (!can(me, 'customers') && can(me, 'job_board') ? 'jobs' : 'customers');
  const tab = MAIN_TAB_IDS.includes(requestedTab) ? requestedTab : 'customers';
  // A board is built the first time it is shown and kept from then on: going back to it is instant, and it
  // is as it was left — its search, its filters, its place in the list.
  const visited = useRef(new Set<string>());
  visited.current.add(tab);
  // From the second board on, the one coming into view settles in (the first arrives with the page itself).
  const switched = visited.current.size > 1;
  const [customer, setCustomer] = useState<{
    id: string;
    tab?: PanelTab;
    documentId?: string;
    preview?: CustomerPreview;
  } | null>(null);
  const [job, setJob] = useState<{ id: string; preview?: JobPreview } | null>(null);
  const [quoteId, setQuoteId] = useState<string | null>(null);
  // One panel taking over from the other: the surface stays, only what is on it changes.
  const [handover, setHandover] = useState(false);
  // Which panel is open, for the callbacks below — which must stay the same from one render to the next.
  const panels = useRef({ customer: false, job: false });
  panels.current = { customer: !!customer, job: !!job };

  // The boards are heavy (a table of chips each) and have nothing to do with a panel opening or closing over
  // them: they are memoised, and everything handed to them keeps its identity, so the panel's own motion
  // starts at once instead of waiting for the page behind it to be drawn again.
  const goTo = useCallback((next: string) => setParams(next === 'customers' ? {} : { tab: next }), [setParams]);
  const goToCustomers = useCallback(() => goTo('customers'), [goTo]);
  const goToJobs = useCallback(() => goTo('jobs'), [goTo]);
  const openCustomer = useCallback((id: string, panelTab?: PanelTab, preview?: CustomerPreview) => {
    setHandover(false);
    setCustomer({ id, tab: panelTab, preview });
  }, []);
  const openJob = useCallback((id: string, number?: string, row?: Job) => {
    setHandover(panels.current.customer);
    setCustomer(null);
    setJob({ id, preview: number ? { number, ...(row ? { title: row.title, ...jobHeadline(row) } : {}) } : undefined });
  }, []);
  const backToCustomer = useCallback((id: string, documentId?: string, preview?: CustomerPreview) => {
    setHandover(panels.current.job);
    setJob(null);
    setCustomer({ id, documentId, preview });
  }, []);
  const closeCustomer = useCallback(() => {
    setHandover(false);
    setCustomer(null);
  }, []);
  const closeJob = useCallback(() => {
    setHandover(false);
    setJob(null);
  }, []);
  // A notification about a customer (Customer Growth) links here with ?openCustomerId=…: open them on Intelligence.
  const linkedCustomer = params.get('openCustomerId');
  useEffect(() => {
    if (!linkedCustomer) return;
    openCustomer(linkedCustomer, 'intelligence');
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('openCustomerId');
        return next;
      },
      { replace: true },
    );
  }, [linkedCustomer, openCustomer, setParams]);
  const openFollowUpCustomer = useCallback((id: string) => openCustomer(id, 'intelligence'), [openCustomer]);
  const openQuote = useCallback((id: string) => setQuoteId(id), []);
  const closeQuote = useCallback(() => setQuoteId(null), []);
  const goToJobBoardFromQuote = useCallback(() => {
    closeQuote();
    goToJobs();
  }, [closeQuote, goToJobs]);

  // Each board carries the tabs with its own one chosen: no two are on show together.
  const tabStrips = useMemo(
    () =>
      Object.fromEntries(
        MAIN_TAB_IDS.map((active) => [
          active,
          <div key={active} className={jobStyles.pageTabs}>
            <Tabs items={MAIN_TABS} activeId={active} onChange={goTo} />
          </div>,
        ]),
      ) as Record<string, ReactNode>,
    [goTo],
  );

  return (
    <>
      {visited.current.has('customers') && (
        <CustomersBoard
          tabs={tabStrips.customers}
          offstage={tab !== 'customers'}
          switched={switched}
          onOpenCustomer={openCustomer}
          onOpenJob={openJob}
        />
      )}
      {visited.current.has('jobs') && (
        <JobBoard
          tabs={tabStrips.jobs}
          offstage={tab !== 'jobs'}
          switched={switched}
          onOpenJob={openJob}
          onGoToCustomers={goToCustomers}
        />
      )}
      {visited.current.has('sales-board') && (
        <SalesBoardTab tabs={tabStrips['sales-board']} offstage={tab !== 'sales-board'} onOpenQuote={openQuote} />
      )}
      {visited.current.has('catalog') && <CatalogTab tabs={tabStrips.catalog} offstage={tab !== 'catalog'} />}
      {visited.current.has('purchase-orders') && (
        <PurchaseOrdersTab tabs={tabStrips['purchase-orders']} offstage={tab !== 'purchase-orders'} onGoToJobBoard={goToJobs} />
      )}
      {visited.current.has('stock') && <StockTab tabs={tabStrips.stock} offstage={tab !== 'stock'} />}
      {visited.current.has('schedule') && <ScheduleTab tabs={tabStrips.schedule} offstage={tab !== 'schedule'} />}
      {visited.current.has('tasks') && (
        <TasksTab tabs={tabStrips.tasks} offstage={tab !== 'tasks'} onOpenCustomer={(id) => openCustomer(id)} />
      )}
      {visited.current.has('follow-ups') && (
        <FollowUpsTab tabs={tabStrips['follow-ups']} offstage={tab !== 'follow-ups'} onOpenCustomer={openFollowUpCustomer} />
      )}
      <CustomerPanel
        customerId={customer?.id ?? null}
        preview={customer?.preview}
        initialTab={customer?.tab}
        initialDocumentId={customer?.documentId}
        handover={handover}
        onClose={closeCustomer}
        onOpenJob={openJob}
      />
      <JobPanel
        jobId={job?.id ?? null}
        preview={job?.preview}
        handover={handover}
        onClose={closeJob}
        onOpenCustomer={backToCustomer}
      />
      <QuoteDetailDrawer quoteId={quoteId} onClose={closeQuote} onGoToJobBoard={goToJobBoardFromQuote} />
    </>
  );
}

// Customers: one row per customer, built from every connected CRM and the
// mailbox together, shown as a board — each step of the work a coloured chip.
// The data source dropdown lists what this organization has connected
// (Integrations page) and narrows the table to customers known to that system;
// "All sources" is the unified view, with the same customer in two systems
// shown once.
const CustomersBoard = memo(function CustomersBoard({
  tabs,
  offstage,
  switched,
  onOpenCustomer,
  onOpenJob,
}: {
  // The page's own tabs (Customers | Job board), shown under the heading.
  tabs: ReactNode;
  // The other board is on show: this one keeps its state and waits out of sight.
  offstage: boolean;
  // The viewer has moved between the boards: each time this one comes back, it settles in.
  switched: boolean;
  // `preview`: what the row already says about the customer, so their panel opens with a name on it.
  onOpenCustomer: (id: string, tab?: PanelTab, preview?: CustomerPreview) => void;
  onOpenJob: (jobId: string, number?: string) => void;
}) {
  const navigate = useNavigate();
  const me = useAuthStore((s) => s.user);
  const frame = clsx(styles.page, switched && styles.switched);
  const queryClient = useQueryClient();
  const [source, setSource] = useState('all');
  const [view, setView] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<CustomerSort>('activity');
  const [direction, setDirection] = useState<'asc' | 'desc'>('desc');
  // Only customers with something happening in this period; empty = all time.
  const [period, setPeriod] = useState<DateRange>({});
  const [filters, setFilters] = useState<CustomerFilters>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [addingCustomer, setAddingCustomer] = useState(false);
  const [importing, setImporting] = useState(false);
  const [reviewingUnmatchedPayments, setReviewingUnmatchedPayments] = useState(false);
  const [hidden, setHidden] = useState<ColumnId[]>(() =>
    remembered<ColumnId[]>(HIDDEN_KEY, []).filter((id) => COLUMNS.some((c) => c.id === id)),
  );
  const [rowHeight, setRowHeight] = useState<RowHeight>(() =>
    remembered<RowHeight>(HEIGHT_KEY, 'comfortable') === 'compact' ? 'compact' : 'comfortable',
  );
  const [fit, setFit] = useState<boolean>(() => remembered<boolean>(FIT_KEY, true) !== false);
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  // Live: opening the page asks each connected CRM for what changed; the board reloads when it lands.
  const live = useLiveData({ invalidate: [['customers'], ['sales-board']] });
  const listRef = useRef<HTMLDivElement>(null);
  const paged = useRef(false);

  // A Gateway Payment (Square) landing — webhook or reconciliation — refreshes
  // the board without a manual reload. Rides the app's one existing /chat
  // socket (already connected app-wide for notifications); the event only
  // signals "refetch", REST stays the source of truth.
  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    if (!socket.connected) socket.connect();
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ['customers'] });
    socket.on('gateway-payment-updated', refresh);
    return () => {
      socket.off('gateway-payment-updated', refresh);
    };
  }, [queryClient]);

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Turning the page brings the top of the list back into view.
  useEffect(() => {
    if (paged.current) listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    paged.current = true;
  }, [page]);

  // The chosen days are the viewer's own days: sent as the exact moments they start and end.
  const from = period.dateFrom ? dayjs(period.dateFrom).startOf('day').toISOString() : undefined;
  const to = period.dateTo ? dayjs(period.dateTo).endOf('day').toISOString() : undefined;
  const query = { source, from, to, view, search, sort, direction, filters, includeArchived };
  const { data, isLoading, isError, error, isFetching, refetch } = useQuery({
    queryKey: ['customers', { ...query, page }],
    queryFn: () => customersService.list({ ...query, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
    // Customers a scheduled CRM sync, the mailbox sync or a payment brought in appear without pressing "Sync now":
    // the list quietly refetches while the page is open and visible (the server rebuilds it at most once a minute).
    refetchInterval: 120_000,
    refetchIntervalInBackground: false,
  });

  const pick = (apply: () => void) => {
    apply();
    setPage(1);
  };
  const sortBy = (column: CustomerSort) =>
    pick(() => {
      if (column === sort) {
        setDirection((d) => (d === 'asc' ? 'desc' : 'asc'));
      } else {
        setSort(column);
        // Names read A→Z; everything else shows the biggest or most recent first.
        setDirection(column === 'name' || column === 'type' || column === 'owner' ? 'asc' : 'desc');
      }
    });

  const shown = data?.sources.filter((s) => source === 'all' || s.id === source) ?? [];
  // A provider-enforced read window (Hoops: once a night, after 7:00pm AEST/AEDT),
  // shown next to the live indicator so the restriction is visible up front.
  const waitingNotes = shown
    .filter((s) => s.schedule && !s.schedule.canSyncNow && s.schedule.reason)
    .map((s) => `${s.label}: ${s.schedule!.reason!}`);

  // The board as a spreadsheet: what is on screen now, every page of it.
  const exportBoard = async () => {
    setExporting(true);
    try {
      const file = await customersService.export(query);
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = `customers-${dayjs().format('YYYY-MM-DD')}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setExporting(false);
    }
  };

  const toggleColumn = (id: ColumnId) =>
    setHidden((current) => {
      const next = current.includes(id) ? current.filter((c) => c !== id) : [...current, id];
      remember(HIDDEN_KEY, next);
      return next;
    });
  const showAllColumns = () => {
    setHidden([]);
    remember(HIDDEN_KEY, []);
  };
  const toggleFit = () =>
    setFit((current) => {
      remember(FIT_KEY, !current);
      return !current;
    });
  const toggleRowHeight = () =>
    setRowHeight((current) => {
      const next = current === 'compact' ? 'comfortable' : 'compact';
      remember(HEIGHT_KEY, next);
      return next;
    });

  const header = (
    <>
      <PageHeader
        icon={FiUsers}
        title="Customers"
        subtitle="Every customer across your connected CRMs and email, in one view."
        meta={
          <>
            <LiveIndicator live={live} />
            {waitingNotes.length > 0 && (
              <span className={styles.meta} title={waitingNotes.join(' · ')}>
                {waitingNotes.join(' · ')}
              </span>
            )}
          </>
        }
        actions={
          <div className={styles.headerActions}>
            {data && data.sources.length > 0 && (
              <label className={styles.selectField}>
                <span>Customer data source</span>
                <select value={source} onChange={(e) => pick(() => setSource(e.target.value))}>
                  <option value="all">All sources</option>
                  {data.sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} ({s.customers.toLocaleString()})
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(data?.unmatchedGatewayPayments.length ?? 0) > 0 && can(me, 'customers', 'edit') && (
              <Button
                type="button"
                variant="secondary"
                leftIcon={<FiAlertCircle />}
                onClick={() => setReviewingUnmatchedPayments(true)}
                title="Square (etc.) payments that didn't match any customer here — never auto-assigned by guess, so they need a human to look at them."
              >
                {`${data!.unmatchedGatewayPayments.length} unmatched payment${data!.unmatchedGatewayPayments.length === 1 ? '' : 's'}`}
              </Button>
            )}
            {can(me, 'customers', 'create') && (
              <Button type="button" leftIcon={<FiPlus />} onClick={() => setAddingCustomer(true)}>
                Add customer
              </Button>
            )}
          </div>
        }
      />
      {tabs}
      {/* In `header` (not the main return below) because several states
          return early before that point — no connected source, loading,
          errored — and "Add Customer" must still work in every one of them,
          since it's the alternative to having a CRM connected at all. */}
      {addingCustomer && (
        <AddCustomerModal
          onClose={() => setAddingCustomer(false)}
          onCreated={(created) => {
            setAddingCustomer(false);
            void queryClient.invalidateQueries({ queryKey: ['customers'] });
            // Not the later `openCustomer` helper below — this callback can
            // fire from a render that returned before that const was ever
            // reached (isLoading/isError/no-source-connected), so it calls
            // the prop directly instead of a binding that might not exist yet.
            onOpenCustomer(created.id, undefined, {
              name: created.name,
              company: created.company,
              owner: created.owner,
              sources: created.sources,
            });
          }}
        />
      )}
      {/* Same reasoning as addingCustomer above — the trigger button lives in
          this header, shown on every early-return branch too, so the modal
          has to live here rather than only in the main return below. */}
      {reviewingUnmatchedPayments && (
        <UnmatchedGatewayPaymentsModal payments={data?.unmatchedGatewayPayments ?? []} onClose={() => setReviewingUnmatchedPayments(false)} />
      )}
    </>
  );

  if (isLoading) {
    return (
      <div className={frame} hidden={offstage}>
        {header}
        <div className={styles.tiles}>
          {TILES.map((tile) => (
            <Skeleton key={tile.id} height={76} />
          ))}
        </div>
        <Skeleton height={360} />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className={frame} hidden={offstage}>
        {header}
        <EmptyState
          icon={FiAlertCircle}
          title="Couldn’t load customers"
          description={extractErrorMessage(error)}
          action={
            <Button type="button" variant="secondary" onClick={() => void refetch()}>
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  // No connected CRM used to mean no customers, full stop — not true any more: Phase 3's
  // "Add Customer" can put a real customer here with zero sources connected. Only show the
  // "connect a CRM" prompt when there's truly nothing to show either way.
  if (data.sources.length === 0 && data.total === 0) {
    return (
      <div className={frame} hidden={offstage}>
        {header}
        <EmptyState
          icon={FiLink2}
          title="Connect a CRM, or add your first customer"
          description="Once a CRM is connected on the Integrations page, its customers appear here automatically — or add one by hand with the button above."
          action={
            <Button type="button" leftIcon={<FiLink2 />} onClick={() => navigate(ROUTES.settingsIntegrations)}>
              Open Integrations
            </Button>
          }
        />
      </div>
    );
  }

  const { stats, items, total } = data;
  const periodSet = !!(period.dateFrom || period.dateTo);
  const filterCount = Object.values(filters).reduce((sum, values) => sum + (values?.length ?? 0), 0);
  const filtered = view !== 'all' || search !== '' || periodSet || filterCount > 0;
  const sourceLabel = data.sources.find((s) => s.id === source)?.label;
  const clearFilters = () => {
    setSearchInput('');
    setPeriod({});
    setFilters({});
    pick(() => setView('all'));
  };
  const columns = COLUMNS.filter((c) => !hidden.includes(c.id));
  const columnIds = columns.map((c) => c.id);
  const openCustomer = (who: Customer, tab?: PanelTab) =>
    onOpenCustomer(who.id, tab, { name: who.name, company: who.company, owner: who.owner, sources: who.sources });

  // How many, and what the colours mean: the bar on top of the board (and above the cards).
  const listHead = (
    <div className={styles.listHead}>
      <span>
        <strong>{total.toLocaleString()}</strong> {total === 1 ? 'customer' : 'customers'}
        {filtered ? ' in this view' : ''} · click one to see everything about them
      </span>
      <span className={styles.legend} aria-hidden>
        <span>
          <i className={styles.legendDone} /> Done
        </span>
        <span>
          <i className={styles.legendProgress} /> In progress
        </span>
        <span>
          <i className={styles.legendToday} /> Needs attention
        </span>
        <span>
          <i className={styles.legendOverdue} /> Act now
        </span>
        <span>
          <FiEdit3 /> Set by hand
        </span>
      </span>
    </div>
  );
  const pager =
    total > PAGE_SIZE ? (
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} itemLabel="customers" onPageChange={setPage} jump />
    ) : null;

  const toggleArchive = async (who: Customer) => {
    try {
      if (who.archived) {
        await customersService.restore(who.id);
        toast.success(`${who.name} restored`);
      } else {
        await customersService.archive(who.id);
        toast.success(`${who.name} archived`);
      }
      await queryClient.invalidateQueries({ queryKey: ['customers'] });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    }
  };

  return (
    <div className={frame} hidden={offstage}>
      {header}

      {/* What is wrong with a source, together in one place. */}
      {shown.some((s) => s.lastError || !s.connected) && (
        <div className={styles.notices}>
          {shown
            .filter((s) => s.lastError)
            .map((s) => (
              <div key={`error-${s.id}`} className={styles.notice} role="alert">
                <FiAlertCircle aria-hidden />
                <span>
                  {s.label} couldn’t be read just now: {s.lastError} Showing what was last read from it.
                </span>
              </div>
            ))}
          {shown
            .filter((s) => !s.connected)
            .map((s) => (
              <div key={`off-${s.id}`} className={styles.notice} role="status">
                <FiAlertCircle aria-hidden />
                <span>
                  {s.label} is disconnected, so nothing new is arriving from it.{' '}
                  <button type="button" className={styles.link} onClick={() => navigate(ROUTES.settingsIntegrations)}>
                    Reconnect it
                  </button>
                  .
                </span>
              </div>
            ))}
        </div>
      )}

      <div className={styles.tiles} role="tablist" aria-label="Filter customers">
        {TILES.map((tile) => {
          const active = view === tile.id;
          // A backend from before a tile existed sends no count for it: 0, not a broken number.
          const value = tile.count(stats) ?? 0;
          const attention = !!tile.urgent && value > 0;
          return (
            <button
              key={tile.id}
              type="button"
              role="tab"
              aria-selected={active}
              title={tile.hint}
              className={clsx(styles.tile, active && styles.tileActive, attention && styles.tileAttention)}
              onClick={() => pick(() => setView(tile.id))}
            >
              <span className={styles.tileIcon}>
                <tile.icon aria-hidden />
              </span>
              <span className={styles.tileText}>
                <strong>
                  <AnimatedNumber value={value} duration={0.45} />
                </strong>
                <span>{tile.label}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className={styles.toolbar}>
        <div className={styles.search}>
          <Input
            aria-label="Search customers"
            placeholder="Search name, company, email, phone, quote or invoice number"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            leftIcon={<FiSearch />}
          />
        </div>
        <div className={styles.selectField}>
          <span>Active between</span>
          <DateRangePopup value={period} onChange={(range) => pick(() => setPeriod(range))} ariaLabel="Period" />
        </div>
        <label className={styles.selectField}>
          <span>Show</span>
          <select value={view} onChange={(e) => pick(() => setView(e.target.value))}>
            {VIEWS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        {/* The board's own tools: narrow it, choose its columns, set its row height, take it away as a file. */}
        <div className={styles.boardTools}>
          <button
            type="button"
            className={clsx(styles.tool, (filtersOpen || filterCount > 0) && styles.toolOn)}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((value) => !value)}
          >
            <FiFilter aria-hidden /> Filters
            {filterCount > 0 && <span className={styles.toolCount}>{filterCount}</span>}
          </button>
          <ColumnPicker hidden={hidden} onToggle={toggleColumn} onReset={showAllColumns} fit={fit} onToggleFit={toggleFit} />
          <button
            type="button"
            className={clsx(styles.tool, includeArchived && styles.toolOn)}
            aria-pressed={includeArchived}
            aria-label="Archived"
            title="Include customers that have been archived"
            onClick={() => pick(() => setIncludeArchived((v) => !v))}
          >
            <FiArchive aria-hidden /> <span className={styles.toolLabel}>Archived</span>
          </button>
          <button
            type="button"
            className={clsx(styles.tool, styles.tableOnly, rowHeight === 'compact' && styles.toolOn)}
            aria-pressed={rowHeight === 'compact'}
            aria-label="Compact rows"
            title="Switch between tall rows with details and short rows that fit more customers"
            onClick={toggleRowHeight}
          >
            <FiAlignJustify aria-hidden /> <span className={styles.toolLabel}>Compact rows</span>
          </button>
          {can(useAuthStore.getState().user, 'customers', 'export') && (
            <button
              type="button"
              className={styles.tool}
              disabled={exporting || total === 0}
              aria-label="Export"
              title="Download these customers as a spreadsheet (CSV)"
              onClick={() => void exportBoard()}
            >
              <FiDownload aria-hidden /> <span className={styles.toolLabel}>{exporting ? 'Exporting…' : 'Export'}</span>
            </button>
          )}
          {can(useAuthStore.getState().user, 'customers', 'create') && (
            <button
              type="button"
              className={styles.tool}
              aria-label="Import"
              title="Add customers in bulk from a CSV file"
              onClick={() => setImporting(true)}
            >
              <FiUpload aria-hidden /> <span className={styles.toolLabel}>Import</span>
            </button>
          )}
          {filtered && (
            <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>
              Clear
            </Button>
          )}
        </div>
      </div>

      {filtersOpen && (
        <div className={styles.filterBar} role="group" aria-label="Filters">
          {FILTERS.map((filter) => (
            <MultiSelectDropdown
              key={filter.key}
              label={filter.label}
              options={filter.options(data.filterOptions)}
              selected={filters[filter.key] ?? []}
              onChange={(values) => pick(() => setFilters((current) => ({ ...current, [filter.key]: values })))}
            />
          ))}
          {filterCount > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={() => pick(() => setFilters({}))}>
              Clear filters
            </Button>
          )}
        </div>
      )}

      {items.length === 0 ? (
        <EmptyState
          icon={FiUsers}
          title={
            stats.total > 0
              ? 'Nothing matches'
              : periodSet
                ? 'No activity in this period'
                : `No customers${sourceLabel ? ` from ${sourceLabel}` : ''} yet`
          }
          description={
            stats.total > 0
              ? 'Try another filter or a different search.'
              : periodSet
                ? 'No customer had an inquiry, quotation, invoice, payment or email in these dates. Try a wider period.'
                : 'Customers appear here as soon as this source’s records are read.'
          }
          action={
            filtered ? (
              <Button type="button" variant="secondary" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className={styles.wrap} ref={listRef}>
          <BoardScroller
            className={styles.grid}
            head={listHead}
            foot={pager}
            busy={isFetching}
            resetKey={page}
            label="Customers board"
          >
            <table className={clsx(styles.table, rowHeight === 'compact' && styles.compact, fit && styles.fit)}>
              <thead>
                <tr>
                  <HeadCell
                    label="Customer"
                    hint="Who they are, and which of your systems know them"
                    column="name"
                    sort={sort}
                    direction={direction}
                    onSort={sortBy}
                  />
                  {columns.map((column) => (
                    <HeadCell
                      key={column.id}
                      label={column.label}
                      hint={column.hint}
                      column={column.sort}
                      sort={sort}
                      direction={direction}
                      onSort={sortBy}
                      className={colClass(column.id)}
                    />
                  ))}
                  <th scope="col" className={styles.menuCol}>
                    <span className={styles.srOnly}>Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((customer, index) => (
                  <CustomerRow
                    key={customer.id}
                    customer={customer}
                    index={index}
                    columns={columnIds}
                    detailed={rowHeight !== 'compact'}
                    onOpen={(tab) => openCustomer(customer, tab)}
                    onOpenJob={onOpenJob}
                    onToggleArchive={toggleArchive}
                  />
                ))}
              </tbody>
            </table>
          </BoardScroller>

          {/* The same customers as cards, where there is no room for the columns. */}
          <div className={styles.cardsView}>
            {listHead}
            <div className={styles.cards} role="list" aria-busy={isFetching}>
              {items.map((customer, index) => (
                <CustomerCard
                  key={customer.id}
                  customer={customer}
                  index={index}
                  onOpen={() => openCustomer(customer)}
                  onOpenJob={onOpenJob}
                />
              ))}
            </div>
            {pager}
          </div>
        </div>
      )}

      {importing && (
        <ImportCustomersModal
          onClose={() => setImporting(false)}
          onImported={() => {
            setImporting(false);
            void queryClient.invalidateQueries({ queryKey: ['customers'] });
          }}
        />
      )}
    </div>
  );
});

// A column heading: explains itself on hover, and sorts when the column can be sorted.
function HeadCell({
  label,
  hint,
  column,
  sort,
  direction,
  onSort,
  className,
}: {
  label: string;
  hint: string;
  column?: CustomerSort;
  sort: CustomerSort;
  direction: 'asc' | 'desc';
  onSort: (column: CustomerSort) => void;
  className?: string;
}) {
  const sorted = !!column && column === sort;
  return (
    <th
      scope="col"
      title={hint}
      className={className}
      aria-sort={sorted ? (direction === 'asc' ? 'ascending' : 'descending') : undefined}
    >
      {column ? (
        <button
          type="button"
          className={clsx(
            styles.sortButton,
            sorted && styles.sortActive,
            sorted && direction === 'asc' && styles.sortAscending,
          )}
          onClick={() => onSort(column)}
        >
          {label}
          <FiArrowDown aria-hidden />
        </button>
      ) : (
        label
      )}
    </th>
  );
}

// Which columns the board shows: tick to show, untick to hide. The customer column always stays.
function ColumnPicker({
  hidden,
  onToggle,
  onReset,
  fit,
  onToggleFit,
}: {
  hidden: ColumnId[];
  onToggle: (id: ColumnId) => void;
  onReset: () => void;
  fit: boolean;
  onToggleFit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, () => setOpen(false), open);
  return (
    <div className={clsx(styles.picker, styles.tableOnly)} ref={ref}>
      <button
        type="button"
        className={clsx(styles.tool, (open || hidden.length > 0) && styles.toolOn)}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <FiColumns aria-hidden /> Columns
        {hidden.length > 0 && (
          <span className={styles.toolCount}>
            {COLUMNS.length - hidden.length}/{COLUMNS.length}
          </span>
        )}
      </button>
      {open && (
        <div className={styles.pickerMenu} role="group" aria-label="Show or hide columns">
          <label className={clsx(styles.pickerOption, styles.pickerFit)} title="On: where the screen is narrower, Rep, Phone, Contacts, Type and Last activity move into the customer's own cell so the whole board fits. Off: every column keeps its place and the board scrolls sideways.">
            <input type="checkbox" checked={fit} onChange={onToggleFit} />
            <span>
              Fit to screen
              <small>Fold columns into the customer cell when space is short</small>
            </span>
          </label>
          {COLUMNS.map((column) => (
            <label key={column.id} className={styles.pickerOption}>
              <input type="checkbox" checked={!hidden.includes(column.id)} onChange={() => onToggle(column.id)} />
              {column.label}
            </label>
          ))}
          {hidden.length > 0 && (
            <button type="button" className={styles.pickerReset} onClick={onReset}>
              Show all
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const opensOnKey = (onOpen: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    onOpen();
  }
};

// Rows and cards arrive one after another; past the first screenful there is nothing to stagger.
const arrival = (index: number) => ({ '--i': Math.min(index, 12) }) as CSSProperties;

// The next step, then why: the one cell that says what to do.
function NextStep({ customer, detailed = true }: { customer: Customer; detailed?: boolean }) {
  return (
    <>
      {customer.nextAction.urgency !== 'none' && (
        <div className={clsx(styles.nextAction, styles[`nextAction_${customer.nextAction.urgency}`])}>
          {customer.nextAction.title}
        </div>
      )}
      {(detailed || customer.nextAction.urgency === 'none') && (
        <div className={styles.insight} title={customer.aiSummary ?? customer.insight}>
          {customer.aiSummary && <FiCpu aria-label="AI summary" className={styles.aiMark} />}
          {customer.aiSummary ?? customer.insight}
        </div>
      )}
    </>
  );
}

// What can be done with a customer straight from their row.
function rowActions(customer: Customer, onOpen: (tab?: PanelTab) => void, onToggleArchive: (customer: Customer) => void): DropdownItem[] {
  const items: DropdownItem[] = [{ id: 'open', label: 'Open', icon: <FiMaximize2 />, onSelect: () => onOpen() }];
  if (customer.email)
    items.push({
      id: 'email',
      label: 'Email',
      icon: <FiMail />,
      onSelect: () => window.open(`mailto:${customer.email}`, '_self'),
    });
  if (customer.phone)
    items.push({
      id: 'call',
      label: 'Call',
      icon: <FiPhone />,
      onSelect: () => window.open(`tel:${customer.phone!.replace(/[^+\d]/g, '')}`, '_self'),
    });
  items.push(
    {
      id: 'comment',
      label: 'Add comment',
      icon: <FiMessageSquare />,
      separatorBefore: true,
      onSelect: () => onOpen('comments'),
    },
  );
  // Archiving is a change to the customer: only for those who may edit customers.
  if (can(useAuthStore.getState().user, 'customers', 'edit')) {
    items.push(
      customer.archived
        ? { id: 'restore', label: 'Restore', icon: <FiRotateCcw />, separatorBefore: true, onSelect: () => onToggleArchive(customer) }
        : { id: 'archive', label: 'Archive', icon: <FiArchive />, danger: true, separatorBefore: true, onSelect: () => onToggleArchive(customer) },
    );
  }
  return items;
}

function CustomerRow({
  customer,
  index,
  columns,
  detailed,
  onOpen,
  onOpenJob,
  onToggleArchive,
}: {
  customer: Customer;
  index: number;
  columns: ColumnId[];
  detailed: boolean;
  onOpen: (tab?: PanelTab) => void;
  onOpenJob: (jobId: string, number?: string) => void;
  onToggleArchive: (customer: Customer) => void;
}) {
  const stage = (key: StageKey) => customer.stages.find((s) => s.key === key);
  const rep = customer.repName ?? customer.owner;
  // What the Phone and Contacts columns say, for the customer's own cell once those columns have folded.
  const reach = [
    columns.includes('phone') && customer.phone ? customer.phone : '',
    columns.includes('contacts') && customer.contactsCount > 0
      ? `${customer.contactsCount} contact${customer.contactsCount === 1 ? '' : 's'}`
      : '',
  ].filter(Boolean);
  const showRep = columns.includes('owner') && !!rep;
  const g = customer.gatewayPaymentSummary;
  const paymentSources = customer.paymentSources ?? [];
  // What the Gateway Payment column says, under the Payment chip once that column has folded.
  const gatewayLine =
    paymentSources.length > 0
      ? paymentSources.map((source) => (source.verified ? source.name : `${source.name} (reported)`)).join(', ')
      : g && g.transactionCount > 0
        ? (g.providers?.length ? g.providers : [GATEWAY_PAYMENT_LABEL[g.status]]).join(', ')
        : '';
  const cell = (id: ColumnId) => {
    switch (id) {
      case 'owner': {
        return (
          <td key={id} className={colClass(id)}>
            {rep ? (
              <span className={styles.owner} title={customer.repName ? `${rep} (set by hand)` : rep}>
                <Avatar name={rep} size="sm" />
                <span>{rep}</span>
              </span>
            ) : (
              NONE
            )}
          </td>
        );
      }
      case 'phone':
        return (
          <td key={id} className={colClass(id)}>
            {customer.phone ?? NONE}
          </td>
        );
      case 'contacts':
        return (
          <td key={id} className={colClass(id)}>
            {customer.contactsCount > 0 ? customer.contactsCount : NONE}
          </td>
        );
      case 'type':
        return (
          <td key={id} className={colClass(id)}>
            <Badge variant={TYPE_VARIANT[customer.type]}>{customer.typeLabel}</Badge>
            {detailed && <div className={styles.cellSub}>{customer.active ? 'Active' : 'Inactive'}</div>}
          </td>
        );
      case 'activity':
        return (
          <td key={id} className={colClass(id)}>
            {customer.lastActivity ? (
              <>
                <div className={styles.cellMain}>{customer.lastActivity.label}</div>
                {detailed && <div className={styles.cellSub}>{formatRelativeTime(customer.lastActivity.at)}</div>}
              </>
            ) : (
              NONE
            )}
          </td>
        );
      case 'next':
        return (
          <td key={id} className={colClass(id)}>
            <NextStep customer={customer} detailed={detailed} />
          </td>
        );
      case 'gatewayPayment': {
        // The reconciled sources behind this customer's payments: real providers (Square…), recorded remittances, and
        // — marked "reported" — a CRM that says it was paid with no transaction to back it.
        const sources = paymentSources;
        if ((!g || g.transactionCount === 0) && sources.length === 0) {
          return (
            <td key={id} className={colClass(id)}>
              {NONE}
            </td>
          );
        }
        return (
          <td key={id} className={colClass(id)}>
            {/* Where the money was recorded: the real source name(s), never a generic "Paid". The status is the Payment column's job; it stays as the tooltip here. */}
            {sources.length > 0
              ? sources.map((source) => (
                  <Badge
                    key={source.name}
                    variant={source.verified && g ? GATEWAY_PAYMENT_VARIANT[g.status] : 'neutral'}
                    title={source.verified ? 'Backed by a transaction or payment record' : 'Reported by the CRM only — no transaction found'}
                  >
                    {source.verified ? source.name : `${source.name} (reported)`}
                  </Badge>
                ))
              : (g?.providers?.length ? g.providers : [GATEWAY_PAYMENT_LABEL[g!.status]]).map((name) => (
                  <Badge key={name} variant={GATEWAY_PAYMENT_VARIANT[g!.status]} title={GATEWAY_PAYMENT_LABEL[g!.status]}>
                    {name}
                  </Badge>
                ))}
            {detailed && g && g.transactionCount > 0 && (
              <div className={styles.cellSub}>
                {GATEWAY_PAYMENT_LABEL[g.status]} · {formatCurrency(g.netPaid / 100, g.currency)} · {g.transactionCount} txn{g.transactionCount === 1 ? '' : 's'}
              </div>
            )}
          </td>
        );
      }
      default: {
        const step = stage(id);
        return (
          <td key={id} className={styles.stageCol}>
            {step ? <StageChip stage={step} showDetail={detailed} /> : NONE}
            {id === 'payment' && detailed && columns.includes('gatewayPayment') && gatewayLine && (
              <div className={clsx(styles.cellSub, styles.foldedD)} title={`Gateway payment: ${gatewayLine}`}>
                Gateway: {gatewayLine}
              </div>
            )}
          </td>
        );
      }
    }
  };
  return (
    <tr
      tabIndex={0}
      className={clsx(styles.row, styles[`urgency_${customer.nextAction.urgency}`])}
      style={arrival(index)}
      onClick={() => {
        // Selecting text in a row (to copy a phone number, say) is not a click on it.
        if (window.getSelection()?.toString()) return;
        onOpen();
      }}
      onKeyDown={opensOnKey(() => onOpen())}
    >
      <td className={styles.customerCell}>
        <div className={styles.who}>
          <Avatar name={customer.name} size="sm" className={styles.whoAvatar} />
          <div className={styles.whoText}>
            <div className={styles.whoName}>
              <strong>{customer.name}</strong>
              {columns.includes('type') && (
                <Badge variant={TYPE_VARIANT[customer.type]} className={styles.foldedB}>
                  {customer.typeLabel}
                </Badge>
              )}
            </div>
            {customer.company && <div className={styles.cellSub}>{customer.company}</div>}
            {/* What the Rep, Phone, Contacts and Last activity columns say, where they have given up their room. */}
            {/* One line: the rep (once Rep has folded), then the phone and contacts (which fold first). */}
            {detailed && (showRep || reach.length > 0) && (
              <div
                className={clsx(styles.cellSub, styles.foldLine, reach.length > 0 ? styles.foldedA : styles.foldedB)}
                title={[showRep ? `Customer Rep: ${rep}` : '', ...reach].filter(Boolean).join(' · ')}
              >
                {showRep && <span className={styles.repPart}>Rep: {rep}</span>}
                {reach.length > 0 && <span>{reach.join(' · ')}</span>}
              </div>
            )}
            {detailed && columns.includes('activity') && customer.lastActivity && (
              <div
                className={clsx(styles.cellSub, styles.foldedC)}
                title={`${customer.lastActivity.label} · ${formatRelativeTime(customer.lastActivity.at)}`}
              >
                {customer.lastActivity.label} · {formatRelativeTime(customer.lastActivity.at)}
              </div>
            )}
            {detailed && (
              <div className={styles.sources}>
                {customer.sources.map((label) => (
                  <span key={label} className={styles.source}>
                    {label}
                  </span>
                ))}
                {/* The quotations of theirs that are being produced: the newest, and how many more (all on hover). */}
                {customer.jobs.slice(0, 1).map((job) => (
                  <JobTag key={job.id} job={job} onOpen={onOpenJob} />
                ))}
                {customer.jobs.length > 1 && (
                  <span
                    className={styles.source}
                    title={`${customer.jobs.length} jobs: ${customer.jobs.map((job) => `Job ${job.number}`).join(', ')}`}
                  >
                    +{customer.jobs.length - 1}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </td>
      {columns.map(cell)}
      {/* The menu acts on its own: a click in this cell does not also open the row. */}
      <td className={styles.menuCol} onClick={(e) => e.stopPropagation()}>
        <Dropdown
          align="right"
          usePortal
          trigger={<IconButton icon={<FiMoreHorizontal />} size="sm" label={`Actions for ${customer.name}`} />}
          items={rowActions(customer, onOpen, onToggleArchive)}
        />
      </td>
    </tr>
  );
}

function CustomerCard({
  customer,
  index,
  onOpen,
  onOpenJob,
}: {
  customer: Customer;
  index: number;
  onOpen: () => void;
  onOpenJob: (jobId: string, number?: string) => void;
}) {
  const facts = [
    (customer.repName ?? customer.owner) ? `Rep: ${customer.repName ?? customer.owner}` : '',
    customer.lastActivity ? `${customer.lastActivity.label} · ${formatRelativeTime(customer.lastActivity.at)}` : '',
  ].filter(Boolean);
  return (
    <div
      role="listitem"
      tabIndex={0}
      className={clsx(styles.card, styles[`urgency_${customer.nextAction.urgency}`])}
      style={arrival(index)}
      onClick={onOpen}
      onKeyDown={opensOnKey(onOpen)}
    >
      <div className={styles.cardHead}>
        <Avatar name={customer.name} size="sm" />
        <div className={styles.cardName}>
          <strong>{customer.name}</strong>
          {customer.company && <span>{customer.company}</span>}
        </div>
        <Badge variant={TYPE_VARIANT[customer.type]}>{customer.typeLabel}</Badge>
      </div>
      <div className={styles.cardNext}>
        <NextStep customer={customer} />
      </div>
      {/* The same six steps as the board's columns, each named. */}
      <div className={styles.cardStages}>
        {customer.stages.map((step) => (
          <StageChip key={step.key} stage={step} showTitle />
        ))}
      </div>
      {customer.jobs.length > 0 && (
        <div className={styles.sources}>
          {customer.jobs.slice(0, 3).map((job) => (
            <JobTag key={job.id} job={job} onOpen={onOpenJob} />
          ))}
        </div>
      )}
      {facts.length > 0 && <div className={styles.cardFoot}>{facts.join(' · ')}</div>}
    </div>
  );
}
