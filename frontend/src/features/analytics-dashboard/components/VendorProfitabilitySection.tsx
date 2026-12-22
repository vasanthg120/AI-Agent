import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import dayjs from 'dayjs';
import { FiTrendingUp, FiPackage, FiArrowUpRight, FiTarget, FiZap, FiHelpCircle, FiDownload, FiSearch, FiX } from 'react-icons/fi';
import type { IconType } from 'react-icons';
import { AnimatedNumber, Badge, Card, EmptyState, Skeleton } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { formatAmountIn } from '@/utils/currency';
import {
  vendorProfitabilityService,
  type VendorCustomerCompareResult,
  type VendorProfitabilityTransactionRow,
} from '@/services/vendorProfitabilityService';
import { financeDocumentsService, type CostingExclusion } from '@/services/financeDocumentsService';
import { ROUTES } from '@/constants/routes';
import biStyles from '@/features/business-intelligence/business-intelligence.module.css';
import styles from '../analytics-dashboard.module.css';
import statStyles from './VendorProfitabilityStats.module.css';
import panelStyles from './VendorProfitabilityPanel.module.css';

const STATUS_LABEL: Record<string, string> = {
  paid: 'Paid',
  partially_paid: 'Partially paid',
  pending: 'Pending',
  overdue: 'Overdue',
  mixed: 'Mixed',
};

// Why a vendor invoice is left out of its quote's cost (backend finance/quote-costing.ts).
const EXCLUDED_LABEL: Record<CostingExclusion, string> = {
  processing: 'Still being read — not counted yet',
  extraction_failed: 'Could not be read — not counted',
  amount_missing: 'No amount found — not counted until it is typed in',
  cancelled: 'Cancelled — not counted',
  currency_mismatch: 'Different currency from the quote — not counted',
  duplicate: 'Same bill uploaded twice — counted once',
};

// Why a quote is shown without a profit and outside the totals.
const QUOTE_EXCLUDED_LABEL: Record<NonNullable<VendorProfitabilityTransactionRow['quoteExcludedReason']>, string> = {
  not_approved: 'Not approved',
  rejected: 'Rejected',
  archived: 'Archived',
  superseded: 'Replaced',
};

function ProfitCell({ row }: { row: VendorProfitabilityTransactionRow }) {
  if (row.quoteExcludedReason) return <Badge variant="neutral">{QUOTE_EXCLUDED_LABEL[row.quoteExcludedReason]}</Badge>;
  if (row.currencyMismatch) return <Badge variant="warning">Currency mismatch</Badge>;
  if (row.profitAmount === null) return <Badge variant="warning">Cost not known yet</Badge>;
  return (
    <>
      {formatAmountIn(row.profitAmount, row.quoteCurrency)}
      {row.costStatus === 'incomplete' && <div className={panelStyles.invoiceMeta}>costs incomplete — will be lower</div>}
    </>
  );
}

function statusVariant(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'paid') return 'success';
  if (status === 'partially_paid') return 'warning';
  if (status === 'overdue') return 'danger';
  return 'neutral';
}

type SortMode = 'newest' | 'profit' | 'margin';
const SORT_LABEL: Record<SortMode, string> = { newest: 'Newest', profit: 'Highest profit', margin: 'Lowest margin' };

// Green healthy, amber thin, red losing money — so a problem row jumps out
// of a 12-column table without reading every number.
function marginClass(pct: number | null): string | undefined {
  if (pct === null) return undefined;
  if (pct >= 20) return panelStyles.marginGood;
  if (pct >= 5) return panelStyles.marginOk;
  return panelStyles.marginBad;
}

function sortRows(rows: VendorProfitabilityTransactionRow[], mode: SortMode) {
  const sorted = [...rows];
  if (mode === 'profit') sorted.sort((a, b) => (b.profitAmount ?? -Infinity) - (a.profitAmount ?? -Infinity));
  else if (mode === 'margin') sorted.sort((a, b) => (a.profitMarginPct ?? Infinity) - (b.profitMarginPct ?? Infinity));
  else sorted.sort((a, b) => (b.quoteDate ?? b.invoiceDate ?? '').localeCompare(a.quoteDate ?? a.invoiceDate ?? ''));
  return sorted;
}

function StatCard({
  icon: Icon,
  label,
  value,
  note,
  onClick,
}: {
  icon: IconType;
  label: string;
  value: ReactNode;
  note: string;
  onClick?: () => void;
}) {
  return (
    <Card className={statStyles.cell} interactive={!!onClick} onClick={onClick}>
      <span className={statStyles.iconBadge}>
        <Icon size={16} />
      </span>
      <div className={statStyles.label}>{label}</div>
      <div className={statStyles.value}>{value}</div>
      <div className={statStyles.note}>{note}</div>
    </Card>
  );
}

// Business Intelligence section 5 — Accounts Receivable & Vendor
// Profitability. This tab is only rendered for owner/admin (see
// AnalyticsDashboardPage's own tab-visibility filter) — margin data is more
// sensitive than pipeline data.
//
// One row per linked Customer Quote <-> Vendor Invoice transaction (see
// vendor-profitability.service.ts's getTransactions) — deliberately NOT
// aggregated by Deal the way the older getOverview()/VendorProfitabilityRow
// path is, since a customer quote with no Deal (common — Deal is optional on
// Quote) would otherwise never show up here even after being linked
// correctly via Finance AI's "Customer Quote No" field
// (FinanceDocumentReviewModal.tsx). Profit is always Customer Quote Amount
// minus Vendor Invoice Amount, read live from the linked Quote/FinanceDocument
// — never a manually-entered figure.
export function VendorProfitabilitySection({ dateFrom, dateTo }: { dateFrom: string; dateTo: string }) {
  const navigate = useNavigate();
  // The comparison is for the period it was asked about: another date range hides it rather than showing stale advice.
  const [aiResult, setAiResult] = useState<{ period: string; result: VendorCustomerCompareResult } | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const filters = { dateFrom, dateTo };
  const period = `${dateFrom}|${dateTo}`;
  const comparison = aiResult?.period === period ? aiResult.result : null;

  const { data, isLoading } = useQuery({
    queryKey: ['dash-vendor-profitability-transactions', filters],
    queryFn: () => vendorProfitabilityService.getTransactions(filters),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  // AI Compare comments on the same rows as the table; each comment carries its row's id.
  const transactionName = (id: string) => {
    const row = data?.rows.find((r) => r.transactionId === id);
    return row ? [row.customerName, row.customerQuoteNo && `quote ${row.customerQuoteNo}`].filter(Boolean).join(', ') || 'Customer quote' : 'A quote no longer in this period';
  };

  const aiCompare = useMutation({
    mutationFn: (asked: { dateFrom: string; dateTo: string }) =>
      vendorProfitabilityService.requestAiComparison(asked).then((result) => ({ period: `${asked.dateFrom}|${asked.dateTo}`, result })),
    onSuccess: (answer) => setAiResult(answer),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const hasRows = !!data && data.rows.length > 0;
  const currency = data?.totals.currency ?? 'INR';
  const money = (value: number) => formatAmountIn(value, currency);
  // Other currencies stand beside the main one: they are never added to it.
  const otherCurrencies = (field: 'customerQuoteAmount' | 'vendorInvoiceAmount' | 'profitAmount') =>
    (data?.totalsByCurrency ?? [])
      .filter((t) => t.currency !== currency)
      .map((t) => `+ ${formatAmountIn(t[field], t.currency)}`)
      .join(' ');
  const quotes = (n: number, rest: string) => `${n} quote${n === 1 ? '' : 's'} ${rest}`;
  const leftOut = data
    ? [
        data.incompleteCount > 0 && quotes(data.incompleteCount, 'with vendor costs still missing'),
        data.notApprovedCount > 0 && quotes(data.notApprovedCount, 'the customer hasn’t approved'),
        data.currencyMismatchCount > 0 && quotes(data.currencyMismatchCount, 'whose invoices are in another currency'),
      ].filter((x): x is string => !!x)
    : [];

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = (data?.rows ?? []).filter(
      (r) =>
        !q ||
        // Each invoice inside the row too: a quote with three vendors is found by any of them.
        [r.customerName, r.vendorName, r.customerQuoteNo, r.vendorInvoiceNumber, ...r.invoices.flatMap((inv) => [inv.vendorName, inv.vendorInvoiceNumber])].some(
          (f) => f?.toLowerCase().includes(q),
        ),
    );
    return sortRows(rows, sortMode);
  }, [data, query, sortMode]);

  const handleViewInvoice = async (transactionId: string) => {
    setViewingId(transactionId);
    try {
      await financeDocumentsService.viewFile(transactionId);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setViewingId(null);
    }
  };

  return (
    <div className={styles.tabContent}>
      {leftOut.length > 0 && <div className={biStyles.coverageNote}>Not in the totals: {leftOut.join(' · ')}.</div>}
      {data && data.coverage.unlinked > 0 && (
        <div className={biStyles.coverageNote}>
          {data.coverage.unlinked} of {data.coverage.invoices} vendor invoices in this period aren’t linked to a customer quote, so no profit here includes them.
        </div>
      )}

      {isLoading || !data ? (
        <Skeleton height={100} />
      ) : (
        <div className={statStyles.grid}>
          <StatCard
            icon={FiTrendingUp}
            label="Customer quoted"
            value={<AnimatedNumber value={data.totals.customerQuoteAmount} format={money} />}
            note={otherCurrencies('customerQuoteAmount') || (data.totals.customerQuoteAmount > 0 ? 'approved quotes with complete costs' : 'no complete, approved quotes yet')}
          />
          <StatCard
            icon={FiPackage}
            label="Vendor invoiced"
            value={<AnimatedNumber value={data.totals.vendorInvoiceAmount} format={money} />}
            note={otherCurrencies('vendorInvoiceAmount') || (hasRows ? 'for those quotes' : 'awaiting linked invoices')}
          />
          <StatCard
            icon={FiArrowUpRight}
            label="Profit"
            value={<AnimatedNumber value={data.totals.profitAmount} format={money} />}
            note={otherCurrencies('profitAmount') || (hasRows ? 'quotes minus vendor invoices' : 'awaiting linked invoices')}
          />
          <StatCard
            icon={FiTarget}
            label="Profit margin"
            value={
              data.totals.profitMarginPct !== null ? (
                <span className={marginClass(data.totals.profitMarginPct)}>{data.totals.profitMarginPct}%</span>
              ) : (
                '—'
              )
            }
            note={data.totals.profitMarginPct !== null ? 'of customer quote amount' : 'not enough data'}
          />
        </div>
      )}

      <Card className={panelStyles.card}>
        <div className={panelStyles.header}>
          <div className={panelStyles.headerText}>
            <div className={panelStyles.label}>Cost Intelligence</div>
            <div className={panelStyles.title}>Vendor profitability</div>
            <p className={panelStyles.subtitle}>How much we quoted the customer, what every linked vendor invoice cost, and the resulting profit — per customer quote.</p>
          </div>
          {hasRows && (
            <div className={panelStyles.headerActions}>
              <button
                type="button"
                className={panelStyles.aiBtn}
                disabled={aiCompare.isPending}
                aria-busy={aiCompare.isPending}
                onClick={() => aiCompare.mutate({ dateFrom, dateTo })}
              >
                <FiZap size={13} className={aiCompare.isPending ? panelStyles.aiBtnPulse : undefined} />
                {aiCompare.isPending ? 'Comparing…' : comparison ? 'Compare again' : 'AI Compare'}
              </button>
            </div>
          )}
        </div>

        <div className={panelStyles.divider} />

        {/* Right under the button that asked for it (it used to land below the whole table, out of sight). */}
        <AnimatePresence initial={false}>
          {aiCompare.isPending && !comparison && (
            <motion.div
              key="ai-loading"
              className={panelStyles.aiPanel}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            >
              <span className={biStyles.aiInsightLabel}>
                <FiZap size={14} className={panelStyles.aiBtnPulse} /> Comparing quotes with vendor costs…
              </span>
              <Skeleton height={14} />
              <Skeleton height={14} width="70%" />
            </motion.div>
          )}
          {comparison && (
            <motion.div
              key="ai-result"
              className={panelStyles.aiPanel}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            >
              <div className={panelStyles.aiPanelHeader}>
                <span className={biStyles.aiInsightLabel}>
                  <FiZap size={14} /> AI Pricing Comparison
                </span>
                <button type="button" className={panelStyles.aiClose} onClick={() => setAiResult(null)} aria-label="Close the AI comparison">
                  <FiX />
                </button>
              </div>
              <p className={panelStyles.aiNarrative}>{comparison.aggregateNarrative}</p>
              {(comparison.flaggedTransactions.length > 0 || comparison.transactionNotes.length > 0) && (
                <div className={panelStyles.aiColumns}>
                  {comparison.flaggedTransactions.length > 0 && (
                    <div className={panelStyles.aiGroup}>
                      <span className={panelStyles.aiGroupTitle} data-tone="flag">
                        Flagged for review <span className={panelStyles.aiCount}>{comparison.flaggedTransactions.length}</span>
                      </span>
                      {comparison.flaggedTransactions.map((f, i) => (
                        <div key={`${f.dealId}-${i}`} className={panelStyles.aiItem} data-tone="flag">
                          <span className={panelStyles.aiItemTitle}>{transactionName(f.dealId)}</span>
                          <span className={panelStyles.aiItemText}>{f.reason}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {comparison.transactionNotes.length > 0 && (
                    <div className={panelStyles.aiGroup}>
                      <span className={panelStyles.aiGroupTitle}>
                        Notes <span className={panelStyles.aiCount}>{comparison.transactionNotes.length}</span>
                      </span>
                      {comparison.transactionNotes.map((n, i) => (
                        <div key={`${n.dealId}-${i}`} className={panelStyles.aiItem}>
                          <span className={panelStyles.aiItemTitle}>{transactionName(n.dealId)}</span>
                          <span className={panelStyles.aiItemText}>{n.commentary}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {isLoading || !data ? (
          <Skeleton height={140} />
        ) : !hasRows ? (
          <div className={panelStyles.emptyState}>
            <span className={panelStyles.emptyIconBadge}>
              <FiPackage size={20} />
            </span>
            <div className={panelStyles.emptyBody}>
              <div className={panelStyles.emptyTitle}>Nothing to compare yet</div>
              <p className={panelStyles.emptySubtitle}>
                Link a vendor invoice to a customer quote via Finance AI's "Customer Quote No" field to see it here.
              </p>
            </div>
            <button type="button" className={panelStyles.learnBtn} onClick={() => navigate(ROUTES.finance)}>
              Go to Finance AI
              <FiHelpCircle size={14} />
            </button>
          </div>
        ) : (
          <>
            <div className={panelStyles.tableToolbar}>
              <label className={panelStyles.tableSearch}>
                <FiSearch aria-hidden />
                <input value={query} placeholder="Search customer, vendor or number" onChange={(e) => setQuery(e.target.value)} />
              </label>
              <div className={panelStyles.sortGroup} role="radiogroup" aria-label="Sort transactions">
                {(Object.keys(SORT_LABEL) as SortMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={sortMode === m}
                    className={clsx(panelStyles.sortButton, sortMode === m && panelStyles.sortButtonActive)}
                    onClick={() => setSortMode(m)}
                  >
                    {SORT_LABEL[m]}
                  </button>
                ))}
              </div>
            </div>
            {visibleRows.length === 0 ? (
              <EmptyState compact icon={FiSearch} title="No transactions match that search" />
            ) : (
              <div className={panelStyles.tableWrap}>
                <table className={panelStyles.table}>
                  <thead>
                    <tr>
                      <th>Customer Name</th>
                      <th>Customer Quote No</th>
                      <th className={panelStyles.num}>Customer Quote Amount</th>
                      <th>Vendor Invoices</th>
                      <th className={panelStyles.num}>Vendor Cost</th>
                      <th className={panelStyles.num}>Profit</th>
                      <th className={panelStyles.num}>Profit Margin</th>
                      <th>Quote Date</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((r, i) => (
                      <motion.tr
                        key={r.transactionId}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.25, delay: Math.min(i, 12) * 0.02 }}
                      >
                        <td className={panelStyles.dealCell}>{r.customerName ?? '—'}</td>
                        <td>{r.customerQuoteNo ?? '—'}</td>
                        <td className={panelStyles.num}>{formatAmountIn(r.customerQuoteAmount, r.quoteCurrency)}</td>
                        <td>
                          <ul className={panelStyles.invoiceList}>
                            {r.invoices.map((inv) => (
                              <li key={inv.documentId} className={panelStyles.invoiceLine}>
                                <span className={panelStyles.invoiceText}>
                                  <span>{inv.vendorName ?? 'Unknown vendor'}</span>
                                  <span className={panelStyles.invoiceMeta}>
                                    {[inv.vendorInvoiceNumber, inv.invoiceDate].filter(Boolean).join(' · ') || '—'}
                                  </span>
                                </span>
                                <span
                                  className={clsx(panelStyles.invoiceAmount, !inv.included && panelStyles.invoiceExcluded)}
                                  title={inv.excludedReason ? EXCLUDED_LABEL[inv.excludedReason] : undefined}
                                >
                                  {formatAmountIn(inv.vendorInvoiceAmount, inv.vendorCurrency)}
                                </span>
                                <button
                                  type="button"
                                  className={panelStyles.invoiceView}
                                  disabled={viewingId === inv.documentId}
                                  onClick={() => void handleViewInvoice(inv.documentId)}
                                  aria-label={`View invoice ${inv.vendorInvoiceNumber ?? ''} from ${inv.vendorName ?? 'vendor'}`}
                                  title="View invoice"
                                >
                                  <FiDownload size={13} />
                                </button>
                              </li>
                            ))}
                          </ul>
                        </td>
                        <td className={panelStyles.num}>
                          {r.costStatus === 'none' ? '—' : formatAmountIn(r.vendorInvoiceAmount, r.vendorCurrency)}
                          {r.invoices.some((inv) => !inv.included) && (
                            <div className={panelStyles.invoiceMeta}>{r.invoices.filter((inv) => !inv.included).length} not counted</div>
                          )}
                        </td>
                        <td className={clsx(panelStyles.num, r.profitAmount !== null && r.profitAmount < 0 && panelStyles.loss)}>
                          <ProfitCell row={r} />
                        </td>
                        <td className={panelStyles.num}>
                          {r.profitMarginPct !== null ? (
                            <span className={clsx(panelStyles.marginChip, marginClass(r.profitMarginPct))}>{r.profitMarginPct}%</span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{r.quoteDate ? dayjs(r.quoteDate).format('YYYY-MM-DD') : '—'}</td>
                        <td>
                          <Badge variant={statusVariant(r.status)}>{STATUS_LABEL[r.status] ?? r.status}</Badge>
                        </td>
                      </motion.tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
