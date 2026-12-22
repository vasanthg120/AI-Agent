import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { getSocket } from '@/api/socketClient';
import { useAuthStore } from '@/stores/authStore';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { Button, Input, PageHeader, SectionCard, Tabs } from '@/components/ui';
import type { DateRange } from '@/components/ui';
import { FiClock, FiInbox, FiSearch, FiSend } from 'react-icons/fi';
import { dayjs } from '@/utils/date';
import { extractErrorMessage } from '@/utils/errors';
import { LiveIndicator } from '@/components/live/LiveIndicator';
import { useLiveData } from '@/hooks/useLiveData';
import { isAiRoleAccount } from '@/utils/access';
import { ROUTES } from '@/constants/routes';
import {
  INBOX_BOXES,
  emailIntelligenceService,
  type EmailInboxCounts,
  type EmailIntelligenceItem,
  type InboxBox,
} from '@/services/emailIntelligenceService';
import { EmailIntelligenceList } from './components/EmailIntelligenceList';
import { EmailIntelligenceDetailModal } from './components/EmailIntelligenceDetailModal';
import { FollowUpAnalysisSection } from './components/FollowUpAnalysisSection';
import { FollowUpsSection } from './components/FollowUpsSection';
import { DRAFT_SUMMARY_KEY, ReplyAssistBar } from './components/ReplyAssistBar';
import { MailboxHistorySection } from './components/MailboxHistorySection';
import { InboxAgentPanel } from './components/InboxAgentPanel';
import { InboxBoxes } from './components/InboxBoxes';
import { ACTION_BOXES, BOX_META } from './inboxBoxes';
import styles from './email-intelligence.module.css';

const PROVIDER_LABEL: Record<string, string> = { anthropic: 'Anthropic', groq: 'Groq' };

const PAGE_SIZE = 25;
const QUERY_ROOT = 'email-intelligence-items';
// How often an open, visible inbox asks Outlook for new mail and replies (no AI).
const LIVE_CHECK_MS = 60_000;

type Section = 'inbox' | 'follow_ups' | 'history';

// The date filter as one compact control: the ranges people actually pick, plus a custom one.
type DatePreset = 'all' | 'today' | '7' | '30' | '90' | 'month' | 'custom';
const DATE_PRESETS: { value: DatePreset; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: 'month', label: 'This month' },
  { value: 'custom', label: 'Custom range…' },
];
function presetRange(preset: DatePreset): DateRange {
  const today = dayjs();
  const day = (d: ReturnType<typeof dayjs>) => d.format('YYYY-MM-DD');
  if (preset === 'today') return { dateFrom: day(today), dateTo: day(today) };
  if (preset === 'month') return { dateFrom: day(today.startOf('month')), dateTo: day(today) };
  if (preset === '7' || preset === '30' || preset === '90')
    return { dateFrom: day(today.subtract(Number(preset) - 1, 'day')), dateTo: day(today) };
  return {};
}

// What to look at across all the boxes: who has to act next, or what is late.
type Focus = 'ESCALATED' | 'OVERDUE' | 'WAITING_FOR_APPROVAL' | 'DRAFT_AVAILABLE' | 'NEEDS_RESPONSE';
const FOCUS_OPTIONS: { value: Focus; label: string; empty: string }[] = [
  { value: 'ESCALATED', label: 'Escalated', empty: 'No email is waiting for a person’s decision.' },
  { value: 'OVERDUE', label: 'Past response time', empty: 'Nothing is past its response time.' },
  { value: 'WAITING_FOR_APPROVAL', label: 'Approved, not sent', empty: 'No approved reply is waiting to be sent.' },
  { value: 'DRAFT_AVAILABLE', label: 'Draft ready to check', empty: 'No draft is waiting to be checked.' },
  { value: 'NEEDS_RESPONSE', label: 'Nothing written yet', empty: 'Every waiting email has a draft.' },
];
const focusQuery = (focus: Focus) => (focus === 'OVERDUE' ? { overdue: true } : { action: focus });

type SortKey = 'urgency' | 'newest' | 'oldest';
const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'urgency', label: 'Most urgent first' },
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
];

// AI Email Inbox. The tabs answer the question the inbox exists for — does this
// email still need a reply — using a state the BACKEND derives from what
// actually happened to the email (replied through the app, replied in Outlook,
// covered by a later reply in the thread), not from the AI draft's approval
// status. So an email leaves "Needs Response" the moment it is answered, stays
// out across refreshes, syncs and re-logins, and a failed send keeps it there.
export function EmailIntelligencePage() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const currentUser = useAuthStore((state) => state.user);
  // null = "automatic": New enquiries, or Need to reply when there are no new enquiries — until the person picks a box.
  const [boxChoice, setBoxChoice] = useState<InboxBox | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const openBox = (next: InboxBox) => {
    setFocus(null);
    setBoxChoice(next);
  };
  const [range, setRange] = useState<DateRange>({});
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [section, setSection] = useState<Section>('inbox');
  const [search, setSearch] = useState('');
  // null = "automatic": most urgent first for the reply queue, newest first for
  // the history tabs, until the person picks an order themselves.
  const [sortChoice, setSortChoice] = useState<SortKey | null>(null);
  const [selected, setSelected] = useState<EmailIntelligenceItem | null>(null);

  // The mailbox owner's reply settings (shared with the reply assistant strip): does approving also send.
  const { data: draftSummary } = useQuery({
    queryKey: DRAFT_SUMMARY_KEY,
    queryFn: () => emailIntelligenceService.getDraftSummary(),
    staleTime: 30_000,
  });

  // When the mailbox was last synced (by anyone: a click, the background
  // sweep), and how many stored emails still wait for an AI reading.
  const { data: syncState } = useQuery({
    queryKey: [QUERY_ROOT, 'sync-state'],
    queryFn: () => emailIntelligenceService.syncState(),
    refetchInterval: 60_000,
  });

  // Live: what Outlook has now. Opening the page (and every minute while it is
  // visible) asks the mailbox for new mail and replies typed in Outlook — no AI,
  // so new mail shows at once. The AI reads the new mail straight after, in the
  // background; its notification (below) and this hook reload the lists.
  const live = useLiveData({ crm: false, email: true, repeatMs: LIVE_CHECK_MS, invalidate: [[QUERY_ROOT], DRAFT_SUMMARY_KEY] });

  const debouncedSearch = useDebouncedValue(search.trim(), 300);
  const filters = useMemo(
    () => ({ dateFrom: range.dateFrom, dateTo: range.dateTo, search: debouncedSearch }),
    [range.dateFrom, range.dateTo, debouncedSearch],
  );

  // How many emails are in each box, under the same date/search filters as the list.
  const { data: counts, isPlaceholderData: countsStale } = useQuery({
    queryKey: [QUERY_ROOT, 'counts', filters],
    queryFn: () => emailIntelligenceService.counts(filters),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
  const box: InboxBox =
    boxChoice ?? (counts?.boxes && counts.boxes.new_enquiries === 0 && counts.boxes.to_reply > 0 ? 'to_reply' : 'new_enquiries');
  const actionBox = focus !== null || ACTION_BOXES.includes(box);
  const sort: SortKey = sortChoice ?? (actionBox ? 'urgency' : 'newest');

  // Every filter is applied server-side (real receivedAt/text filtering, real
  // paging), so what the box counts is exactly what the list can show.
  const {
    data: pages,
    isLoading,
    isError,
    error,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: [QUERY_ROOT, 'list', focus ?? box, sort, filters],
    queryFn: ({ pageParam }) => emailIntelligenceService.list({ ...filters, ...(focus ? focusQuery(focus) : { box }), sort, limit: PAGE_SIZE, skip: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => (lastPage.length === PAGE_SIZE ? allPages.length * PAGE_SIZE : undefined),
    refetchInterval: 60_000,
  });
  const items = useMemo(() => pages?.pages.flat(), [pages]);

  // Phase 21 follow-up — surfaced before the user clicks Sync, so a real
  // Anthropic/Groq outage is visible up front rather than discovered only
  // after a sync fails. Derived from real recent call telemetry server-side,
  // never a live ping from here.
  const { data: providerHealth } = useQuery({
    queryKey: ['email-intelligence-provider-health'],
    queryFn: () => emailIntelligenceService.getProviderHealth(),
    refetchInterval: 60_000,
  });

  // Arrived here from a notification click (see
  // frontend/src/utils/notificationTarget.ts) — fetched directly by id
  // rather than found in the list above, since the target email may not be in
  // whichever tab happens to be selected (it could already be answered while
  // this page defaults to Needs Response). Independent of the list query, so it
  // opens immediately without waiting on or being limited by its filters.
  useEffect(() => {
    const openEmailId = searchParams.get('openEmailId');
    if (!openEmailId) return;
    emailIntelligenceService
      .getOne(openEmailId)
      .then(setSelected)
      .catch((err) => toast.error(extractErrorMessage(err)));
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('openEmailId');
        return next;
      },
      { replace: true },
    );
  }, [searchParams]);

  // Reflects a change to one email everywhere at once — the open dialog, the
  // rows, and the tab badges — without waiting for a refetch or a page reload:
  // an email that has just been answered leaves Needs Response and its count
  // drops immediately; the refetch that follows then confirms it from the server.
  const applyUpdate = (updated: EmailIntelligenceItem) => {
    const before = selected && selected._id === updated._id ? selected.inboxBox : undefined;
    const after = updated.inboxBox;
    setSelected(updated);

    if (after) {
      for (const query of queryClient.getQueryCache().findAll({ queryKey: [QUERY_ROOT, 'list'] })) {
        const cachedBox = query.queryKey[2] as InboxBox | Focus;
        // A list across boxes keeps the row until it is read again.
        const keeps = cachedBox === after || !INBOX_BOXES.includes(cachedBox as InboxBox);
        queryClient.setQueryData<InfiniteData<EmailIntelligenceItem[], number>>(
          query.queryKey,
          (old) =>
            old && {
              ...old,
              pages: old.pages.map((page) =>
                keeps
                  ? page.map((row) => (row._id === updated._id ? updated : row))
                  : page.filter((row) => row._id !== updated._id),
              ),
            },
        );
      }
    }
    if (before && after && before !== after) {
      for (const query of queryClient.getQueryCache().findAll({ queryKey: [QUERY_ROOT, 'counts'] })) {
        queryClient.setQueryData<EmailInboxCounts>(
          query.queryKey,
          (old) =>
            old?.boxes && {
              ...old,
              boxes: { ...old.boxes, [before]: Math.max(0, old.boxes[before] - 1), [after]: old.boxes[after] + 1 },
            },
        );
      }
    }
    void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] });
    // A reply sent or a draft written changes what the reply assistant counts.
    void queryClient.invalidateQueries({ queryKey: DRAFT_SUMMARY_KEY });
  };

  // Real-time nudge: once a synced item is analyzed, the backend notifies
  // the mailbox owner via the existing notification socket channel — same
  // established pattern as FinancePage.tsx's identical listener, no new
  // WebSocket gateway needed.
  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    const handler = (n: { source?: string }) => {
      if (n.source === 'email-intelligence') {
        void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] });
      }
    };
    socket.on('notification', handler);
    return () => {
      socket.off('notification', handler);
    };
  }, [queryClient]);

  const retryUnstored = useMutation({
    mutationFn: () => emailIntelligenceService.retryUnstored(),
    onSuccess: (result) => {
      if (result.alreadyRunning) toast('Your mailbox is being read right now. These emails are tried again after it.');
      else if (result.failedCount) toast.error('Some emails still could not be saved.');
      else toast.success('Those emails are saved now.');
      void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  // New drafts were written in the background: show them.
  const refreshLists = useCallback(() => void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] }), [queryClient]);

  // Opens any stored email in the detail view (used by the follow-up analysis rows).
  const openEmail = async (emailId: string) => {
    try {
      setSelected(await emailIntelligenceService.getOne(emailId));
    } catch (err) {
      toast.error(extractErrorMessage(err));
    }
  };

  // Hidden while the counts still belong to the previous filters, so the line
  // never pairs a fresh list with a stale total.
  const focusCount = (f: Focus) => (f === 'OVERDUE' ? counts?.overdue : counts?.actions?.[f]);
  const total = countsStale ? undefined : focus ? focusCount(focus) : counts?.boxes?.[box];
  const allCaughtUp = ACTION_BOXES.every((b) => (counts?.boxes?.[b] ?? 0) === 0);
  const filtersActive = debouncedSearch !== '' || range.dateFrom !== undefined || range.dateTo !== undefined;
  const clearFilters = () => {
    setSearch('');
    setRange({});
    setDatePreset('all');
  };

  // Follow-ups that are due — shared with the Follow-ups tab (same query), shown as its count.
  const { data: followUps } = useQuery({
    queryKey: ['email-intelligence-follow-up-analysis'],
    queryFn: () => emailIntelligenceService.getFollowUpAnalysis(),
    refetchInterval: 120_000,
  });
  const followUpsDue = (followUps?.counts.follow_up_required ?? 0) + (followUps?.counts.overdue_follow_up ?? 0);
  const degradedProviders = (providerHealth ?? []).filter((p) => p.status === 'degraded');

  return (
    <div className={styles.page}>
      <PageHeader
        icon={FiInbox}
        title="AI Email Inbox"
        subtitle="Emails waiting for your reply, with drafts ready. Reply here or in Outlook — it is picked up automatically."
        meta={
          <>
            <LiveIndicator live={live} mailboxOnly />
            {/* Only worth a mention when something is wrong. */}
            {degradedProviders.map((p) => (
              <span key={p.provider} className={styles.providerPill} title={p.lastError ?? undefined}>
                <span className={clsx(styles.providerDot, styles.providerDotDegraded)} />
                {PROVIDER_LABEL[p.provider] ?? p.provider} unavailable
              </span>
            ))}
          </>
        }
        actions={
          <>
            {/* Team members connect their own mailbox here (admins have Settings → Integrations). */}
            {isAiRoleAccount(currentUser) && (
              <Button type="button" variant="secondary" onClick={() => navigate(ROUTES.integrations)}>
                Connect mailbox
              </Button>
            )}
          </>
        }
      />

      <Tabs
        items={[
          { id: 'inbox', label: 'Inbox', icon: <FiInbox /> },
          {
            id: 'follow_ups',
            label: followUpsDue > 0 ? `Follow-ups (${followUpsDue})` : 'Follow-ups',
            icon: <FiClock />,
          },
          { id: 'history', label: 'Sent & history', icon: <FiSend /> },
        ]}
        activeId={section}
        onChange={(id) => setSection(id as Section)}
      />

      {section === 'inbox' && (
        <>
          <InboxAgentPanel
            syncState={syncState}
            counts={countsStale ? undefined : counts}
            drafts={draftSummary}
            followUpsDue={followUpsDue}
            onOpenBox={openBox}
            onFollowUps={() => setSection('follow_ups')}
            onRetry={live.refresh}
            retrying={live.busy}
            onRetryUnstored={() => retryUnstored.mutate()}
            retryingUnstored={retryUnstored.isPending}
          />

          <InboxBoxes counts={counts?.boxes} active={focus ? null : box} onChange={openBox} />

          <ReplyAssistBar onDrafted={refreshLists} />

          <div className={styles.filterBar}>
            <div className={styles.searchBox}>
              <Input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search subject or sender"
                aria-label="Search emails"
                leftIcon={<FiSearch />}
              />
            </div>
            <select
              className={styles.select}
              aria-label="Date range"
              value={datePreset}
              onChange={(e) => {
                const preset = e.target.value as DatePreset;
                setDatePreset(preset);
                if (preset !== 'custom') setRange(presetRange(preset));
              }}
            >
              {DATE_PRESETS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {datePreset === 'custom' && (
              <>
                <input
                  type="date"
                  className={styles.select}
                  aria-label="From date"
                  value={range.dateFrom ?? ''}
                  max={range.dateTo}
                  onChange={(e) => setRange((r) => ({ ...r, dateFrom: e.target.value || undefined }))}
                />
                <input
                  type="date"
                  className={styles.select}
                  aria-label="To date"
                  value={range.dateTo ?? ''}
                  min={range.dateFrom}
                  onChange={(e) => setRange((r) => ({ ...r, dateTo: e.target.value || undefined }))}
                />
              </>
            )}
            <select
              className={styles.select}
              aria-label="Sort emails"
              value={sort}
              onChange={(e) => setSortChoice(e.target.value as SortKey)}
            >
              {SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <select
              className={styles.select}
              aria-label="Show"
              value={focus ?? ''}
              onChange={(e) => setFocus((e.target.value || null) as Focus | null)}
            >
              <option value="">Any status</option>
              {FOCUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                  {focusCount(o.value) === undefined ? '' : ` (${focusCount(o.value)})`}
                </option>
              ))}
            </select>
            {items && total !== undefined && (
              <span className={clsx(styles.listItemMeta, styles.filterCount)} aria-live="polite">
                {items.length} of {total}
              </span>
            )}
          </div>

          {isError ? (
            <div className={styles.errorState} role="alert">
              <span>Couldn't load your emails. {extractErrorMessage(error)}</span>
              <Button type="button" variant="secondary" size="sm" onClick={() => void refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <EmailIntelligenceList
                items={items}
                isLoading={isLoading}
                emptyTitle={
                  filtersActive
                    ? 'No matching emails'
                    : focus
                      ? 'Nothing here'
                      : actionBox && allCaughtUp
                        ? "You're all caught up"
                        : `${BOX_META[box].label}: none`
                }
                emptyMessage={filtersActive ? 'No emails match your search or dates.' : focus ? FOCUS_OPTIONS.find((o) => o.value === focus)!.empty : BOX_META[box].empty}
                celebrate={!filtersActive && actionBox && allCaughtUp}
                onSelect={setSelected}
              />
              {filtersActive && items && items.length === 0 && (
                <div className={styles.listFooter}>
                  <Button type="button" variant="secondary" size="sm" onClick={clearFilters}>
                    Clear search and dates
                  </Button>
                </div>
              )}
              {hasNextPage && (
                <div className={styles.listFooter}>
                  <Button
                    type="button"
                    variant="outline"
                    loading={isFetchingNextPage}
                    onClick={() => void fetchNextPage()}
                  >
                    Load more
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {section === 'follow_ups' && (
        <>
          <FollowUpAnalysisSection onOpenEmail={(emailId) => void openEmail(emailId)} />
          <SectionCard title="Follow-up drafts and reminders" icon={FiClock}>
            <FollowUpsSection />
          </SectionCard>
        </>
      )}

      {section === 'history' && (
        <SectionCard title="Sent mail & mailbox history" icon={FiSend}>
          <MailboxHistorySection onImported={() => void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })} />
        </SectionCard>
      )}

      <EmailIntelligenceDetailModal
        open={!!selected}
        item={selected}
        sendOnApprove={draftSummary?.settings.sendOnApprove ?? true}
        onClose={() => setSelected(null)}
        onUpdated={applyUpdate}
      />

    </div>
  );
}
