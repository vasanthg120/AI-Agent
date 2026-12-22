import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { AnimatePresence, motion } from 'framer-motion';
import {
  FiAlertCircle,
  FiBarChart2,
  FiChevronRight,
  FiDollarSign,
  FiGrid,
  FiCloud,
  FiCreditCard,
  FiDownload,
  FiEyeOff,
  FiFileText,
  FiPercent,
  FiTag,
  FiTrendingUp,
  FiTruck,
  FiUpload,
  FiUsers,
  FiZap,
} from 'react-icons/fi';
import {
  Button,
  Dropdown,
  EmptyState,
  MultiSelectDropdown,
  PageHeader,
  SectionCard,
  Skeleton,
  StatTile,
  Tabs,
} from '@/components/ui';
import { useAuthStore } from '@/stores/authStore';
import { getSocket } from '@/api/socketClient';
import { extractErrorMessage } from '@/utils/errors';
import { formatAmountIn, formatAmounts } from '@/utils/currency';
import { financeDocumentsService, type FinanceDocument, type FinanceFilters } from '@/services/financeDocumentsService';
import { financeDashboardService, type AmountSummary, type Breakdown, type FinancePreset } from '@/services/financeDashboardService';
import { FinanceFilterBar } from './components/FinanceFilterBar';
import { FinanceSavedViewsBar } from './components/FinanceSavedViewsBar';
import { FinanceSummaryPanel } from './components/FinanceSummaryPanel';
import { FinanceDocumentUpload } from './components/FinanceDocumentUpload';
import { QuoteCostingSection } from './components/QuoteCostingSection';
import { FinanceDocumentReviewModal } from './components/FinanceDocumentReviewModal';
import { FinanceDocumentListView } from './components/FinanceDocumentListView';
import { MonthlyExpenseTrendChart } from './components/MonthlyExpenseTrendChart';
import { ExchangeRatesModal } from './components/ExchangeRatesModal';
import { FinanceTotalsNotes } from './components/FinanceTotalsNotes';
import { RankedBreakdownList } from './components/RankedBreakdownList';
import styles from './finance.module.css';
import { can } from '@/utils/access';

const WIDGET_OPTIONS = [
  { value: 'summary', label: 'Summary KPIs' },
  { value: 'monthlyExpenseTrend', label: 'Monthly Expense Trend' },
  { value: 'vendorSpending', label: 'Vendor-wise Spending' },
  { value: 'categorySpending', label: 'Category-wise Spending' },
  { value: 'microsoftSubscriptionCosts', label: 'Microsoft Subscription Costs' },
  { value: 'deliveryShippingCosts', label: 'Delivery & Shipping Costs' },
  { value: 'taxBreakdown', label: 'Tax Breakdown' },
  { value: 'paymentMethodBreakdown', label: 'Payment Method Breakdown' },
  { value: 'recentDocuments', label: 'Recent Documents' },
];

// Grouped into tabs so Summary/AI Insight/Trend show first without every
// spending breakdown competing for space at once — the same crowding fix
// applied to Deal Performance.
const TAB_ITEMS = [
  { id: 'overview', label: 'Overview', icon: <FiGrid /> },
  { id: 'spending', label: 'Spending Breakdown', icon: <FiBarChart2 /> },
  { id: 'documents', label: 'Documents', icon: <FiFileText /> },
];

// Which widgets each tab holds: a tab whose widgets are all hidden says so, instead of showing nothing.
const TAB_WIDGETS: Record<string, string[]> = {
  overview: ['summary', 'monthlyExpenseTrend'],
  spending: ['vendorSpending', 'categorySpending', 'microsoftSubscriptionCosts', 'deliveryShippingCosts', 'taxBreakdown', 'paymentMethodBreakdown'],
  documents: ['recentDocuments'],
};

// Tabs glide in from the side they are on; everything else eases in the same way.
const EASE = [0.16, 1, 0.3, 1] as const;

const amount = (a: AmountSummary) => formatAmounts(a.byCurrency, a.currency);
// The same name can appear once per currency: its amounts are never added together.
const ranked = (b: Breakdown) =>
  b.breakdown.map((e) => ({ key: e.key, label: e.key, group: e.currency, value: e.value, valueFormatted: formatAmountIn(e.value, e.currency) }));

interface DrillDown {
  title: string;
  filters: FinanceFilters;
}

// A wholly separate page, mirroring deal-performance/DealPerformancePage.tsx's
// composition shape exactly (composite overview endpoint, 60s poll +
// keepPreviousData, state-swap drill-down, saved views). Owner/admin only —
// vendor bank details and payment amounts are more sensitive than deal
// pipeline data (see Phase 10a plan notes).
export function FinancePage() {
  const queryClient = useQueryClient();
  // Read live, not once: the buttons below appear as soon as the signed-in user is known.
  const user = useAuthStore((s) => s.user);
  const [searchParams, setSearchParams] = useSearchParams();
  const [filters, setFilters] = useState<FinanceFilters>({});
  const [hiddenWidgets, setHiddenWidgets] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState('overview');
  const [drillDown, setDrillDown] = useState<DrillDown | null>(null);
  const [ratesOpen, setRatesOpen] = useState(false);
  const [reviewDoc, setReviewDoc] = useState<FinanceDocument | null>(null);

  // Arrived here from a notification click (see
  // frontend/src/utils/notificationTarget.ts) — fetched directly by id
  // rather than relying on it being present in whatever page/filter of
  // `data` below happens to be loaded.
  useEffect(() => {
    const openDocumentId = searchParams.get('openDocumentId');
    if (!openDocumentId) return;
    financeDocumentsService
      .getOne(openDocumentId)
      .then(setReviewDoc)
      .catch((error) => toast.error(extractErrorMessage(error)));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('openDocumentId');
      return next;
    }, { replace: true });
  }, [searchParams, setSearchParams]);

  // Real-time nudge: the upload pipeline notifies owners/admins via the
  // existing notification socket channel once extraction completes: a
  // small page-scoped listener invalidates the overview query on that
  // specific event, on top of the existing 60s poll (house convention) —
  // no new WebSocket gateway needed (see Phase 10a plan notes).
  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    const handler = (n: { source?: string }) => {
      if (n.source === 'finance-document-processed') {
        void queryClient.invalidateQueries({ queryKey: ['finance-dashboard-overview'] });
      }
    };
    socket.on('notification', handler);
    return () => {
      socket.off('notification', handler);
    };
  }, [queryClient]);

  const { data: presets = [] } = useQuery({ queryKey: ['finance-presets'], queryFn: () => financeDashboardService.listPresets() });

  // isPlaceholderData: the figures shown are still the previous filters' while the new ones load. Only then is the
  // page dimmed — the 60-second refresh used to dim it every minute while nothing had changed.
  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['finance-dashboard-overview', filters],
    queryFn: () => financeDashboardService.getOverview(filters),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

  const isVisible = (key: string) => !hiddenWidgets.includes(key);
  const tabAllHidden = (TAB_WIDGETS[activeTab] ?? []).every((key) => !isVisible(key));
  const showTabWidgets = () => setHiddenWidgets((hidden) => hidden.filter((key) => !(TAB_WIDGETS[activeTab] ?? []).includes(key)));

  // A payment the AI summary points to opens in the same review window as a document row.
  const openDocumentById = (id: string) => {
    financeDocumentsService
      .getOne(id)
      .then(setReviewDoc)
      .catch((error) => toast.error(extractErrorMessage(error)));
  };

  const handleApplyPreset = (preset: FinancePreset) => {
    setFilters(preset.filters);
    setHiddenWidgets(preset.hiddenWidgets);
    toast.success(`Applied "${preset.name}"`);
  };

  const handleSavePreset = async (name: string) => {
    try {
      await financeDashboardService.createPreset({ name, filters, hiddenWidgets });
      await queryClient.invalidateQueries({ queryKey: ['finance-presets'] });
      toast.success('View saved');
    } catch (err) {
      toast.error(extractErrorMessage(err));
    }
  };

  const handleDeletePreset = async (id: string) => {
    try {
      await financeDashboardService.deletePreset(id);
      await queryClient.invalidateQueries({ queryKey: ['finance-presets'] });
    } catch (err) {
      toast.error(extractErrorMessage(err));
    }
  };

  const handleExport = async (format: 'csv' | 'xlsx' | 'pdf') => {
    try {
      await financeDocumentsService.downloadExport(format, filters);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    }
  };

  // Also invalidates the Vendor Profitability dashboard's transaction table
  // (a different route/page, but one global QueryClient — see
  // AppProviders.tsx) so linking/editing a vendor invoice here is reflected
  // there immediately, without a manual refresh.
  const refreshOverview = () => {
    void queryClient.invalidateQueries({ queryKey: ['finance-dashboard-overview'] });
    void queryClient.invalidateQueries({ queryKey: ['dash-vendor-profitability-transactions'] });
    void queryClient.invalidateQueries({ queryKey: ['finance-quote-costing'] });
  };

  const handleGenerateSummary = async (regenerate: boolean) => {
    const { summary } = await financeDashboardService.generateSummary(regenerate);
    queryClient.setQueryData<typeof data>(['finance-dashboard-overview', filters], (prev) =>
      prev ? { ...prev, aiGeneratedSummary: summary } : prev,
    );
  };

  if (drillDown) {
    return (
      <div className={styles.page}>
        <FinanceDocumentListView
          title={drillDown.title}
          filters={drillDown.filters}
          onBack={() => setDrillDown(null)}
          onSelectDocument={setReviewDoc}
        />
        <FinanceDocumentReviewModal
          open={!!reviewDoc}
          document={reviewDoc}
          onClose={() => setReviewDoc(null)}
          onSaved={refreshOverview}
          onDeleted={refreshOverview}
        />
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <PageHeader
        icon={FiDollarSign}
        title="Finance AI"
        subtitle="Upload vendor invoices and receipts — the AI reads them, tracks what's paid and due, and flags anything unusual."
        meta={
          data && (
            <>
              <span className={styles.metaChip}>
                <FiFileText /> {data.summary.totalVendorPayments.count} documents in view
              </span>
              {data.reviewQueueCount > 0 && (
                <span className={clsx(styles.metaChip, styles.metaChipWarning)}>
                  <FiAlertCircle /> {data.reviewQueueCount} awaiting review
                </span>
              )}
            </>
          )
        }
        actions={
          <>
            <MultiSelectDropdown label="Hidden Widgets" options={WIDGET_OPTIONS} selected={hiddenWidgets} onChange={setHiddenWidgets} />
            {can(user, 'finance', 'export') && (
              <Dropdown
                trigger={
                  <Button type="button" variant="ghost" size="sm" leftIcon={<FiDownload />}>
                    Export
                  </Button>
                }
                items={[
                  { id: 'csv', label: 'Export as CSV', onSelect: () => void handleExport('csv') },
                  { id: 'xlsx', label: 'Export as Excel', onSelect: () => void handleExport('xlsx') },
                  { id: 'pdf', label: 'Export as PDF', onSelect: () => void handleExport('pdf') },
                ]}
              />
            )}
          </>
        }
      />

      <FinanceSavedViewsBar
        presets={presets}
        onApply={handleApplyPreset}
        onDelete={(id) => void handleDeletePreset(id)}
        onSaveNew={(name) => void handleSavePreset(name)}
      />

      {can(user, 'finance', 'create') && (
        <SectionCard title="Upload Vendor Payment Documents" icon={FiUpload}>
          <FinanceDocumentUpload
            onDocumentReady={(doc) => {
              refreshOverview();
              setReviewDoc(doc);
            }}
          />
        </SectionCard>
      )}

      <QuoteCostingSection
        canUpload={can(user, 'finance', 'create')}
        canEdit={can(user, 'finance', 'edit')}
        onOpenDocument={setReviewDoc}
        onDocumentsChanged={refreshOverview}
      />

      <FinanceFilterBar filters={filters} onChange={setFilters} />

      {isLoading || !data ? (
        <>
          <Skeleton height={100} />
          <Skeleton height={220} />
          <Skeleton height={160} />
        </>
      ) : (
        <>
          <motion.div
            className={styles.aiInsightCard}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, ease: EASE }}
          >
            <span className={styles.aiInsightIcon}>
              <FiZap />
            </span>
            <span className={styles.aiInsightBody}>
              <span className={styles.aiInsightLabel}>AI Insight</span>
              <span className={styles.aiInsightText}>{data.aiInsight}</span>
            </span>
          </motion.div>

          <div className={styles.tabBar}>
            <Tabs items={TAB_ITEMS} activeId={activeTab} onChange={setActiveTab} />
          </div>

          <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={activeTab}
            className={clsx(styles.tabContent, isPlaceholderData && styles.fetching)}
            aria-busy={isPlaceholderData}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.24, ease: EASE }}
          >
            {activeTab === 'overview' && (
              <FinanceSummaryPanel summary={data.aiGeneratedSummary} onGenerate={handleGenerateSummary} onOpenDocument={openDocumentById} />
            )}

            {tabAllHidden && (
              <SectionCard title="Hidden widgets" icon={FiEyeOff}>
                <EmptyState
                  icon={FiEyeOff}
                  title="Everything on this tab is hidden"
                  description="These widgets were turned off under Hidden Widgets."
                  action={
                    <Button type="button" size="sm" variant="secondary" onClick={showTabWidgets}>
                      Show them again
                    </Button>
                  }
                />
              </SectionCard>
            )}

            {activeTab === 'overview' && (
              <>

                {isVisible('summary') && (
                  <SectionCard title="Summary" icon={FiBarChart2}>
                    <div className={styles.statsGrid}>
                      <StatTile
                        value={amount(data.summary.totalVendorPayments)}
                        label={`Billed by vendors (${data.summary.totalVendorPayments.count})`}
                        onClick={() => setDrillDown({ title: 'All Documents', filters })}
                      />
                      <StatTile value={amount(data.summary.totalExpenses)} label="Paid out so far" />
                      <StatTile
                        value={amount(data.summary.paymentsMade)}
                        label={`Fully paid (${data.summary.paymentsMade.count})`}
                        onClick={() => setDrillDown({ title: 'Paid', filters: { ...filters, paymentStatus: ['paid'] } })}
                      />
                      <StatTile
                        value={amount(data.summary.pendingPayments)}
                        label={`Still to pay (${data.summary.pendingPayments.count})`}
                        onClick={() =>
                          setDrillDown({ title: 'Still to pay', filters: { ...filters, paymentStatus: ['pending', 'overdue', 'partially_paid'] } })
                        }
                      />
                      <StatTile
                        value={amount(data.summary.overduePayments)}
                        label={`Overdue (${data.summary.overduePayments.count})`}
                        onClick={() => setDrillDown({ title: 'Overdue', filters: { ...filters, paymentStatus: ['overdue'] } })}
                      />
                      <StatTile value={amount(data.summary.upcomingDuePayments)} label={`Due soon (${data.summary.upcomingDuePayments.count})`} />
                    </div>
                    <FinanceTotalsNotes overview={data} onExchangeRates={() => setRatesOpen(true)} />
                  </SectionCard>
                )}

                {isVisible('monthlyExpenseTrend') && (
                  <SectionCard title="Monthly Expense Trend" icon={FiTrendingUp}>
                    <MonthlyExpenseTrendChart points={data.monthlyExpenseTrend} />
                  </SectionCard>
                )}
              </>
            )}

            {activeTab === 'spending' && (
              <>
                <div className={styles.twoColumn}>
                  {isVisible('vendorSpending') && (
                    <SectionCard title="Vendor-wise Spending (Top Vendors)" icon={FiUsers}>
                      <RankedBreakdownList
                        items={ranked(data.vendorSpending)}
                        emptyMessage="No documents tagged with a vendor yet."
                        coverageNote={`${data.vendorSpending.taggedCount} of ${data.vendorSpending.totalCount} documents tagged (${data.vendorSpending.coveragePct}%)`}
                        onSelect={(key) => setDrillDown({ title: `Vendor: ${key}`, filters: { ...filters, vendorName: [key] } })}
                      />
                    </SectionCard>
                  )}
                  {isVisible('categorySpending') && (
                    <SectionCard title="Category-wise Spending" icon={FiTag}>
                      <RankedBreakdownList
                        items={ranked(data.categorySpending)}
                        emptyMessage="No documents tagged with a category yet."
                        coverageNote={`${data.categorySpending.taggedCount} of ${data.categorySpending.totalCount} documents tagged (${data.categorySpending.coveragePct}%)`}
                        onSelect={(key) => setDrillDown({ title: `Category: ${key}`, filters: { ...filters, expenseCategory: [key] } })}
                      />
                    </SectionCard>
                  )}
                </div>

                <div className={styles.threeColumn}>
                  {isVisible('microsoftSubscriptionCosts') && (
                    <SectionCard title="Microsoft Subscription Costs" icon={FiCloud}>
                      <div className={styles.statsGrid}>
                        <StatTile value={formatAmounts(data.microsoftSubscriptionCosts.microsoftByCurrency, data.currency)} label="Microsoft (Azure/365)" />
                        <StatTile value={formatAmounts(data.microsoftSubscriptionCosts.totalByCurrency, data.currency)} label="All Subscriptions" />
                      </div>
                    </SectionCard>
                  )}
                  {isVisible('deliveryShippingCosts') && (
                    <SectionCard title="Delivery & Shipping Costs" icon={FiTruck}>
                      <StatTile value={amount(data.deliveryShippingCosts)} label={`${data.deliveryShippingCosts.count} document(s)`} />
                    </SectionCard>
                  )}
                  {isVisible('taxBreakdown') && (
                    <SectionCard title="Tax Breakdown" icon={FiPercent}>
                      <RankedBreakdownList
                        items={ranked(data.taxBreakdown)}
                        emptyMessage="No tax data captured yet."
                      />
                    </SectionCard>
                  )}
                </div>

                {isVisible('paymentMethodBreakdown') && (
                  <SectionCard title="Payment Method Breakdown" icon={FiCreditCard}>
                    <RankedBreakdownList
                      items={ranked(data.paymentMethodBreakdown)}
                      emptyMessage="No documents tagged with a payment method yet."
                      coverageNote={`${data.paymentMethodBreakdown.taggedCount} of ${data.paymentMethodBreakdown.totalCount} documents tagged (${data.paymentMethodBreakdown.coveragePct}%)`}
                      onSelect={(key) => setDrillDown({ title: `Payment Method: ${key}`, filters: { ...filters, paymentMethod: [key] } })}
                    />
                  </SectionCard>
                )}
              </>
            )}

            {activeTab === 'documents' && isVisible('recentDocuments') && (
              <SectionCard title="Recent Uploaded Documents" icon={FiFileText}>
                {data.recentDocuments.length === 0 ? (
                  <EmptyState
                    icon={FiFileText}
                    title="No documents uploaded yet"
                    description="Drop an invoice or receipt into the upload box above to get started."
                  />
                ) : (
                  <div className={styles.docList}>
                    {data.recentDocuments.map((d, i) => (
                      <motion.button
                        key={d._id}
                        type="button"
                        className={styles.docRow}
                        onClick={() => setReviewDoc(d)}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.3, ease: EASE, delay: Math.min(i, 10) * 0.03 }}
                      >
                        <span className={styles.docIcon}>
                          <FiFileText />
                        </span>
                        <span className={styles.listItemMain}>
                          <span className={styles.listItemTitle}>{d.vendorName ?? d.originalFilename}</span>
                          <span className={styles.listItemMeta}>{d.invoiceDate ?? 'No invoice date'}</span>
                        </span>
                        <span className={styles.docAmount}>{formatAmountIn(d.paymentAmount, d.currency)}</span>
                        <FiChevronRight className={styles.rankChevron} aria-hidden />
                      </motion.button>
                    ))}
                  </div>
                )}
              </SectionCard>
            )}
          </motion.div>
          </AnimatePresence>
        </>
      )}

      {ratesOpen && data && (
        <ExchangeRatesModal
          reportingCurrency={data.reportingCurrency}
          currencies={data.currencies}
          canEdit={can(user, 'finance', 'edit')}
          onClose={() => setRatesOpen(false)}
          onChanged={refreshOverview}
        />
      )}

      <FinanceDocumentReviewModal
        open={!!reviewDoc}
        document={reviewDoc}
        onClose={() => setReviewDoc(null)}
        onSaved={refreshOverview}
        onDeleted={refreshOverview}
      />
    </div>
  );
}
