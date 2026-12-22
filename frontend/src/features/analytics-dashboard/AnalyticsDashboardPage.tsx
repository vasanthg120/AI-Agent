import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import dayjs from 'dayjs';
import { FiAward, FiGrid, FiHome, FiLayers, FiMail, FiPieChart, FiTarget, FiTruck, FiUsers } from 'react-icons/fi';
import { Avatar, EmptyState, SectionCard, Skeleton, Tabs } from '@/components/ui';
import type { DateRange } from '@/components/ui';
import { useAuthStore } from '@/stores/authStore';
import { ROUTES } from '@/constants/routes';
import { hasRole } from '@/utils/roles';
import { formatINR as money } from '@/utils/currency';
import { organizationsService } from '@/services/organizationsService';
import { analyticsDashboardService, type AnalyticsDashboardOverview } from '@/services/analyticsDashboardService';
import { closingDayOf, dealsService } from '@/services/dealsService';
import { quotesService } from '@/services/quotesService';
import { teamActivityService } from '@/services/teamActivityService';
import { DealSplitDonut } from './components/DealSplitDonut'; 
import { DashboardHeroHeader } from './components/DashboardHeroHeader';
import { BusinessesOverview } from './components/BusinessesOverview';
import { AiBriefingCard } from './components/AiBriefingCard';
import { CustomersAndEmailSection } from './components/CustomersAndEmailSection';
import { DrillDownModal, type DrillDownRow } from './components/DrillDownModal';
import { ProductivitySection } from './components/ProductivitySection';
import { VendorProfitabilitySection } from './components/VendorProfitabilitySection';
import { MonthlySalesPerformanceCard } from './components/MonthlySalesPerformanceCard';
import { KeyStatsGrid } from './components/KeyStatsGrid';
import { RevenueMomentumCard } from './components/RevenueMomentumCard';
import { ActionQueueCard } from './components/ActionQueueCard';
import { DealsNeedingDecisionTable } from './components/DealsNeedingDecisionTable';
import { PipelineHealthCard } from './components/PipelineHealthCard';
import { OverallPipelineCard } from './components/OverallPipelineCard';
import { DealFunnelCard } from './components/DealFunnelCard';
import { DealStatusDistributionCard } from './components/DealStatusDistributionCard';
import { TeamPerformanceSummaryCards } from './components/TeamPerformanceSummaryCards';
import { TeamActivityPanel } from '@/features/team-activity/TeamActivityPanel';
import { EmailResponseSlaTable } from './components/EmailResponseSlaTable';
import { SlaDashboardSection } from './components/SlaDashboardSection';
import styles from './analytics-dashboard.module.css';
import { countedMonths } from './countedMonths';
import { can, isPermissionManaged } from '@/utils/access';
import { LiveIndicator } from '@/components/live/LiveIndicator';
import { useLiveData } from '@/hooks/useLiveData';

// Local-calendar-date formatter — deliberately NOT `.toISOString().slice(0,10)`,
// which converts to UTC first: a Date constructed at LOCAL midnight on the
// 1st of the month lands on the 31st of the PREVIOUS month once read back in
// UTC for any timezone ahead of UTC (e.g. IST, UTC+5:30), silently corrupting
// the "current month" default into a two-month-spanning range. Real bug,
// confirmed live (dashboard defaulted to "Jul 31 – Aug 14" and the month
// picker showed "July" while today was in August). Reading the same
// getFullYear/getMonth/getDate the Date was built from guarantees no drift
// regardless of the browser's timezone.
function fmtLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Defaults to the current month (start of month through today), never "all
// time" — matches MonthYearFilterPopup's own current-month rendering, so the
// popup's initial label/selection is correct without any extra sync logic.
function defaultRange(): DateRange {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  return { dateFrom: fmtLocalDate(startOfMonth), dateTo: fmtLocalDate(now) };
}

// Consolidated (see each tab's own comment for what folded in where) — down
// from 10 tabs to 6. Every BI section still exists and fetches the exact
// same real endpoints; only the navigation surface changed, driven by a
// direct "too many tabs, too much redundancy" correction. Sent/Missed Email
// Analytics folded into Customers & Email (that tab already showed the same
// summary numbers, just a thinner version); Employee Productivity folded
// into Team Performance (a strict superset of the old Won/Lost/Open table);
// Enquiry Conversion and Quotes & Payments folded into Pipeline & Quotes
// (all three are "what happened to this quote" questions). Vendor
// Profitability stays as its own tab — genuinely different sensitivity
// tier, not redundant with anything else here.
const TAB_ITEMS = [
  { id: 'overview', label: 'Overview', icon: <FiGrid /> },
  { id: 'pipeline', label: 'Pipeline & Quotes', icon: <FiLayers /> },
  { id: 'team', label: 'Team Performance', icon: <FiUsers /> },
  { id: 'customers', label: 'Customers & Email', icon: <FiMail /> },
  // Owner/admin only — matches vendor-profitability.controller.ts's own
  // tighter RBAC tier (margin data is more sensitive than pipeline data).
  { id: 'bi-vendor', label: 'Vendor Profitability', icon: <FiTruck />, requireRoles: ['owner', 'admin'], module: 'vendors' },
];

// One line per tab saying which question it answers, shown under the tab bar
// so nobody has to click through all five to find the right one.
const TAB_INTRO: Record<string, string> = {
  businesses: 'Every business at once — Main Account and sub-accounts — each in its own currency; Open goes into one to work there.',
  overview: 'How the month is going — revenue against target, momentum, and what needs a decision today.',
  pipeline: 'Where every deal stands — how they move from opportunity to won, and which quotes got accepted.',
  team: 'Who is closing what — revenue per person, workload, and how fast emails get answered.',
  customers: 'Who you are selling to — new versus returning customers, and conversations waiting on a reply.',
  'bi-vendor': 'Which vendors make you money — margin per vendor and the invoices behind it.',
};

// Every card with the arrow badge in its corner opens the records behind its number.
const CLICK_HINT = 'Tip: click any card or bar to see the records behind it.';

type DrillDownTarget =
  | {
      kind: 'deals';
      title: string;
      dealStatus?: ('open' | 'won' | 'lost')[];
      ownerId?: string[];
      dateField?: 'createdAt' | 'expectedClosingDate';
      // The Overall Pipeline section looks past the month chosen at the top:
      // every month ('all'), or one month of its own. Omitted = the chosen month.
      range?: 'all' | { dateFrom: string; dateTo: string };
    }
  | { kind: 'quotes'; title: string; clientApprovalStatus?: 'approved' | 'not-approved' }
  // Rows already in the overview response (last month's deals closed this month) — shown as they are, nothing fetched.
  | { kind: 'rows'; title: string; rows: DrillDownRow[] };

type PreviousMonthClosures = NonNullable<AnalyticsDashboardOverview['previousMonthClosures']>;

const monthName = (period: string) => dayjs(`${period}-01`).format('MMMM');

// One row per deal: which month's revenue it sits in (the chip), and the two dates behind it.
function previousMonthClosureRows(closures: PreviousMonthClosures): DrillDownRow[] {
  return closures.deals.map((d) => {
    const started = `Started ${dayjs(d.startedOn).format('D MMM')} (${d.startedFrom === 'quote' ? 'first quote' : 'deal created'})`;
    const closed = `Closed ${dayjs(d.closedOn).format('D MMM')}${d.closedFrom === 'closing-date' ? ' (closing date)' : ''}`;
    return {
      id: d.id,
      title: d.name,
      subtitle: d.revenuePeriod ? `In ${monthName(d.revenuePeriod)} revenue` : "Not in any month's revenue",
      meta: `${started} · ${closed}`,
      value: d.value,
    };
  });
}

const previousMonthClosuresTitle = (closures: PreviousMonthClosures) =>
  `${monthName(closures.previousPeriod)} deals closed in ${monthName(closures.period)}`;

// Phase 19 — replaces the Owner/Manager/Consultant Home Dashboard views as
// the single /dashboard experience for every business-hierarchy role. One
// page, one endpoint (GET /analytics-dashboard/overview) — the backend
// resolves org/store/personal scope from the caller's own role/JWT, never a
// client-supplied scope beyond the owner/admin-only store override below.
export function AnalyticsDashboardPage() {
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const canOverrideStore = hasRole(user, 'owner') || hasRole(user, 'admin');

  const [range, setRange] = useState<DateRange>(defaultRange());
  const [storeId, setStoreId] = useState<string | undefined>(undefined);
  const dateFrom = range.dateFrom ?? defaultRange().dateFrom!;
  const dateTo = range.dateTo ?? defaultRange().dateTo!;
  const counted = countedMonths(dateFrom, dateTo);
  // The Main Account owner (signed in to the Main Account itself) first sees every
  // business at once; the server decides who that is (TeamScopeService).
  const { data: teamScope } = useQuery({
    queryKey: ['team-activity-scope'],
    queryFn: teamActivityService.scope,
    // Only an owner can be the Main Account owner; nobody else need ask.
    enabled: hasRole(user, 'owner'),
    staleTime: 5 * 60_000,
  });
  const acrossBusinesses = !!teamScope?.acrossBusinesses;
  // ?tab=bi-vendor opens a tab directly (a Haive finding links to the page behind it); only a tab the person may open.
  const [searchParams] = useSearchParams();
  const [chosenTab, setActiveTab] = useState<string | null>(() => searchParams.get('tab'));
  const [stores, setStores] = useState<{ id: string; name: string }[]>([]);
  const [drillDown, setDrillDown] = useState<DrillDownTarget | null>(null);

  // Someone with their own permission list sees a role-limited tab when they were given its page.
  const visibleTabs = [
    ...(acrossBusinesses ? [{ id: 'businesses', label: 'All businesses', icon: <FiHome /> }] : []),
    ...TAB_ITEMS.filter(
      (t) => !t.requireRoles || t.requireRoles.some((r) => hasRole(user, r)) || (!!t.module && isPermissionManaged(user) && can(user, t.module)),
    ),
  ];
  const defaultTab = acrossBusinesses ? 'businesses' : 'overview';
  const activeTab = chosenTab && visibleTabs.some((t) => t.id === chosenTab) ? chosenTab : defaultTab;
  const ownName = teamScope?.businesses.find((b) => b.isCurrent)?.name;
  // Live: opening the Dashboard asks each connected CRM for what changed (every business's, on
  // the All businesses tab); the figures on screen reload the moment a read lands. No timer.
  const live = useLiveData({ scope: activeTab === 'businesses' ? 'all' : 'business', invalidate: 'all' });

  useEffect(() => {
    if (!canOverrideStore) return;
    void (async () => {
      try {
        const storeList = await organizationsService.listStores();
        setStores(storeList.map((s) => ({ id: s._id, name: s.name })));
      } catch {
        setStores([]);
      }
    })();
  }, [canOverrideStore]);

  const { data, isLoading, dataUpdatedAt } = useQuery({
    queryKey: ['analytics-dashboard-overview', dateFrom, dateTo, storeId],
    queryFn: () => analyticsDashboardService.getOverview(dateFrom, dateTo, storeId),
    // Not refreshed behind the All businesses tab, which has its own figures.
    refetchInterval: activeTab === 'businesses' ? false : 60_000,
    placeholderData: keepPreviousData,
  });

  // userId -> name, for resolving Deal.ownerId in DealsNeedingDecisionTable.
  // Built from this same response's own team-activity fields (never a
  // separate admin-only user lookup, which would 403 for manager/consultant
  // viewers of this page) — employeeLeaderboard and workBreakdown iterate
  // the same team roster but aren't guaranteed identical coverage, so both
  // are merged.
  const ownerNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of data?.employeeLeaderboard ?? []) map.set(r.userId, r.userName);
    for (const r of data?.workBreakdown ?? []) map.set(r.userId, r.userName);
    return map;
  }, [data]);

  // Every real record shown in the drill-down modal comes from the same
  // real endpoints the rest of the app already uses (dealsService/
  // quotesService) — this dashboard never invents or duplicates data, only
  // surfaces it. Owner/admin's store override is passed through so a
  // filtered dashboard view drills into a matching filtered list, never a
  // wider org-wide one. (Email drill-downs now live directly on the
  // Customers & Email tab's own full-list view, not this generic modal.)
  const { data: drillItems, isLoading: drillLoading } = useQuery({
    queryKey: ['analytics-dashboard-drilldown', drillDown, dateFrom, dateTo, storeId],
    queryFn: async (): Promise<DrillDownRow[]> => {
      if (!drillDown || drillDown.kind === 'rows') return [];

      if (drillDown.kind === 'deals') {
        const result = await dealsService.listFiltered(
          {
            ...(drillDown.range === 'all' ? {} : (drillDown.range ?? { dateFrom, dateTo })),
            ...(drillDown.dateField ? { dateField: drillDown.dateField } : {}),
            ...(drillDown.dealStatus ? { dealStatus: drillDown.dealStatus } : {}),
            ...(drillDown.ownerId ? { ownerId: drillDown.ownerId } : {}),
            ...(canOverrideStore && storeId ? { storeId: [storeId] } : {}),
          },
          1,
          100,
        );
        return result.items.map((d) => ({
          id: d._id,
          dealId: d._id,
          title: d.name,
          subtitle: d.dealStatus,
          meta: closingDayOf(d),
          value: d.monetaryValue,
        }));
      }

      const result = await quotesService.listFiltered(
        { dateFrom, dateTo, ...(drillDown.clientApprovalStatus ? { clientApprovalStatus: drillDown.clientApprovalStatus } : {}) },
        1,
        100,
      );
      return result.items.map((q) => ({
        id: q._id,
        title: q.quoteName || q.quoteNumber || 'Untitled quote',
        subtitle: q.clientDetails?.companyName,
        meta: q.clientApprovalStatus,
        value: q.quoteAmount,
      }));
    },
    enabled: !!drillDown && drillDown.kind !== 'rows',
  });

  return (
    <div className={styles.page}>
      <DashboardHeroHeader
        name={[user?.firstName, user?.lastName].filter(Boolean).join(' ') || undefined}
        range={range}
        onRangeChange={setRange}
        dateFrom={dateFrom}
        dateTo={dateTo}
        storeId={storeId}
        onStoreChange={setStoreId}
        stores={stores}
        canOverrideStore={canOverrideStore}
      />

      <div className={styles.tabBar}>
        <Tabs items={visibleTabs} activeId={activeTab} onChange={setActiveTab} />
        <motion.p
          key={activeTab}
          className={styles.tabIntro}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.18 }}
        >
          {TAB_INTRO[activeTab]}
          {acrossBusinesses && activeTab !== 'businesses' && ownName ? ` These figures are ${ownName}’s own.` : ''} <span className={styles.tabHint}>{CLICK_HINT}</span>
        </motion.p>
        <div className={styles.liveRow}>
          <LiveIndicator live={live} showBusiness={activeTab === 'businesses'} />
        </div>
      </div>

      {activeTab === 'businesses' ? (
        <div className={styles.tabContent}>
          <BusinessesOverview dateFrom={dateFrom} dateTo={dateTo} onOpenCurrent={() => setActiveTab('overview')} />
        </div>
      ) : isLoading || !data ? (
        <div className={styles.tabContent}>
          <Skeleton height={110} />
          <div className={styles.statsGrid}>
            <Skeleton height={260} />
            <Skeleton height={260} />
          </div>
          <div className={styles.twoColumn}>
            <Skeleton height={200} />
            <Skeleton height={200} />
          </div>
        </div>
      ) : (
        <>
          <AiBriefingCard insights={data.insights} dataUpdatedAt={dataUpdatedAt} onAction={setActiveTab} />

          <motion.div
            key={activeTab}
            className={styles.tabContent}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            {activeTab === 'overview' && (
              <div className={styles.tabContent}>
                <SectionCard title="Key Business Overview" icon={FiTarget} glass>
                  <p className={styles.sectionNote}>
                    {counted.count === 1
                      ? 'Sales targets are set per calendar month — this section reflects the month selected above.'
                      : `Revenue, targets and deals cover every whole month in the dates above, by expected closing date: ${counted.label}.`}
                  </p>
                  <div className={styles.statsGrid}>
                    <MonthlySalesPerformanceCard
                      achieved={data.revenue.achieved}
                      targetAmount={data.revenue.targetAmount}
                      achievementPct={data.revenue.achievementPct}
                      remaining={data.revenue.remaining}
                      predictedMonthEnd={data.revenue.predictedMonthEnd}
                      revenueTrend={data.revenueTrend}
                      dateFrom={dateFrom}
                      dateTo={dateTo}
                      onClick={() =>
                        setDrillDown({
                          kind: 'deals',
                          title: 'Won Deals (Revenue)',
                          dealStatus: ['won'],
                          // Total Revenue is summed by the day each won deal closed
                          // (SalesAnalyticsService.getAchievement), not createdAt —
                          // 'expectedClosingDate' is that period rule on the server
                          // (deal-filter.util.ts), so the list reconciles with the
                          // figure that was clicked.
                          dateField: 'expectedClosingDate',
                        })
                      }
                      previousMonthClosures={data.previousMonthClosures ?? undefined}
                      onOpenPreviousMonthClosures={() => {
                        const closures = data.previousMonthClosures;
                        if (!closures) return;
                        setDrillDown({ kind: 'rows', title: previousMonthClosuresTitle(closures), rows: previousMonthClosureRows(closures) });
                      }}
                    />
                    <KeyStatsGrid
                      deals={data.deals}
                      businessHealthScore={data.revenue.businessHealthScore}
                      revenueTrend={data.revenueTrend}
                      dateFrom={dateFrom}
                      dateTo={dateTo}
                      storeId={canOverrideStore ? storeId : undefined}
                      onDealsClick={() => setDrillDown({ kind: 'deals', title: 'Won Deals', dealStatus: ['won'], dateField: 'expectedClosingDate' })}
                    />
                  </div>
                </SectionCard>

                {/* The one section that is not about the chosen month: every open deal, month by month. */}
                <OverallPipelineCard
                  storeId={canOverrideStore ? storeId : undefined}
                  selectedPeriod={dateFrom.slice(0, 7)}
                  onOpenDeals={({ title, range }) =>
                    setDrillDown({ kind: 'deals', title, dealStatus: ['open'], dateField: 'expectedClosingDate', range })
                  }
                />

                <div className={styles.twoColumn}>
                  <RevenueMomentumCard dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />
                  <ActionQueueCard
                    dateFrom={dateFrom}
                    dateTo={dateTo}
                    storeId={canOverrideStore ? storeId : undefined}
                    newEnquiryCount={data.emailActivity.newEnquiryCount}
                    // The dedicated "AI Follow-Ups" tab was removed — this
                    // queue item still surfaces the org's most-overdue
                    // follow-up (ActionQueueCard's own data/logic is
                    // untouched). It used to land back on Overview (the tab
                    // it was clicked from, so it looked dead); the AI Email
                    // Inbox's own Follow-ups section is where they live now.
                    onOpenFollowUps={() => navigate(ROUTES.emailIntelligence)}
                    onOpenPipeline={() => setActiveTab('pipeline')}
                    onOpenCustomers={() => setActiveTab('customers')}
                  />
                </div>

                <DealsNeedingDecisionTable
                  dateFrom={dateFrom}
                  dateTo={dateTo}
                  storeId={canOverrideStore ? storeId : undefined}
                  ownerNames={ownerNames}
                />
              </div>
            )}

            {activeTab === 'pipeline' && (
              <div className={styles.tabContent}>
                <PipelineHealthCard dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />

                <div className={styles.twoColumn}>
                  <DealFunnelCard deals={data.deals} dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />
                  <DealStatusDistributionCard deals={data.deals} dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />
                </div>

                <div className={styles.twoColumn}>
                  <SectionCard title="Deals: Won / Lost / Pipeline" icon={FiPieChart} glass>
                    <DealSplitDonut
                      totalLabel="deals in this range"
                      segments={[
                        { key: 'won', label: 'Won', value: data.deals.wonCount, color: 'var(--color-success)' },
                        { key: 'lost', label: 'Lost', value: data.deals.lostCount, color: 'var(--color-danger)' },
                        { key: 'open', label: 'Pipeline', value: data.deals.openCount, color: 'var(--brand-accent-primary)' },
                      ]}
                      onSelectSegment={(key) =>
                        setDrillDown({
                          kind: 'deals',
                          title: key === 'won' ? 'Won Deals' : key === 'lost' ? 'Lost Deals' : 'Open Pipeline',
                          dealStatus: [key as 'won' | 'lost' | 'open'],
                          // Same fix as the Won vs Lost Revenue chart above —
                          // this donut's won/lost counts go by the day each deal
                          // closed and its open count by expected closing date,
                          // so the drill-down must match or it shows every deal
                          // instead of this period's.
                          dateField: 'expectedClosingDate',
                        })
                      }
                    />
                  </SectionCard>

                  <SectionCard title="Quotes: Accepted / Not Accepted" icon={FiPieChart} glass>
                    <DealSplitDonut
                      totalLabel="quotes in this range"
                      segments={[
                        { key: 'accepted', label: 'Accepted', value: data.quotes.acceptedCount, color: 'var(--color-success)' },
                        { key: 'not-accepted', label: 'Not Accepted', value: data.quotes.notAcceptedCount, color: 'var(--brand-accent-primary)' },
                      ]}
                      onSelectSegment={(key) =>
                        setDrillDown({
                          kind: 'quotes',
                          title: key === 'accepted' ? 'Accepted Quotes' : 'Quotes Not Yet Accepted',
                          clientApprovalStatus: key === 'accepted' ? 'approved' : 'not-approved',
                        })
                      }
                    />
                  </SectionCard>
                </div>
              </div>
            )}

            {activeTab === 'team' && (
              <div className={styles.tabContent}>
                {/* Per-person activity (deals, emails, calls, call scores) with its own day filter — the same figures as Agent Activity. */}
                <TeamActivityPanel />

                <TeamPerformanceSummaryCards data={data} dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />

                <SectionCard title="Employee Leaderboard" icon={FiUsers} glass>
                  {data.employeeLeaderboard.length === 0 ? (
                    <EmptyState compact icon={FiUsers} title="No sales team members in scope for this period" />
                  ) : (
                    data.employeeLeaderboard.map((r, i) => (
                      <motion.div
                        key={r.userId}
                        className={clsx(styles.listItem, styles.leaderRow)}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.25, delay: Math.min(i, 10) * 0.035 }}
                        role="button"
                        tabIndex={0}
                        onClick={() =>
                          setDrillDown({
                            kind: 'deals',
                            title: `${r.userName}'s Won Deals`,
                            dealStatus: ['won'],
                            ownerId: [r.userId],
                            // Leaderboard revenue goes by the closing day
                            // too (same getConsultantPerformance call,
                            // fed the fixed dealMatch) — same fix as the two
                            // drill-downs above, for the same reason.
                            dateField: 'expectedClosingDate',
                          })
                        }
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' && e.key !== ' ') return;
                          e.preventDefault();
                          setDrillDown({
                            kind: 'deals',
                            title: `${r.userName}'s Won Deals`,
                            dealStatus: ['won'],
                            ownerId: [r.userId],
                            dateField: 'expectedClosingDate',
                          });
                        }}
                      >
                        <span className={clsx(styles.rankBadge, i < 3 && r.revenue > 0 && styles[`rankBadge${i + 1}`])}>
                          {i < 3 && r.revenue > 0 ? <FiAward /> : i + 1}
                        </span>
                        <Avatar name={r.userName} size="sm" />
                        <div className={styles.listItemMain} style={{ flex: 1 }}>
                          <span className={styles.listItemTitle}>{r.userName}</span>
                          <div className={styles.leaderTrack}>
                            <motion.div
                              className={styles.leaderFill}
                              initial={{ width: 0 }}
                              animate={{ width: `${(r.revenue / Math.max(1, data.employeeLeaderboard[0]?.revenue ?? 1)) * 100}%` }}
                              transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1], delay: 0.1 + Math.min(i, 10) * 0.035 }}
                            />
                          </div>
                          <span className={styles.listItemMeta}>
                            {r.wonCount} deal{r.wonCount === 1 ? '' : 's'} won
                          </span>
                        </div>
                        <strong className={styles.leaderValue}>{money(r.revenue)}</strong>
                      </motion.div>
                    ))
                  )}
                </SectionCard>

                {/* Work Completion & Productivity — a strict superset of the
                    old "Sales Work Breakdown" table (deals AND emails AND
                    quotes per employee, not deals alone), so that table was
                    retired rather than kept alongside a now-redundant view. */}
                <ProductivitySection dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />

                <EmailResponseSlaTable dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />

                <SlaDashboardSection userNames={ownerNames} />
              </div>
            )}

            {activeTab === 'customers' && (
              <CustomersAndEmailSection dateFrom={dateFrom} dateTo={dateTo} storeId={canOverrideStore ? storeId : undefined} />
            )}

            {activeTab === 'bi-vendor' && <VendorProfitabilitySection dateFrom={dateFrom} dateTo={dateTo} />}
          </motion.div>
        </>
      )}

      <DrillDownModal
        open={!!drillDown}
        onClose={() => setDrillDown(null)}
        title={drillDown?.title ?? ''}
        isLoading={drillDown?.kind === 'rows' ? false : drillLoading}
        rows={drillDown?.kind === 'rows' ? drillDown.rows : (drillItems ?? [])}
      />
    </div>
  );
}
