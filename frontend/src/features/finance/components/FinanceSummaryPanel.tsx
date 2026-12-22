import { useState } from 'react';
import toast from 'react-hot-toast';
import { AnimatePresence, motion } from 'framer-motion';
import { FiAlertTriangle, FiChevronRight, FiClock, FiZap } from 'react-icons/fi';
import { Button, Skeleton } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { formatAmountIn } from '@/utils/currency';
import type { FinanceSummaryResult } from '@/services/financeDashboardService';
import styles from '../finance.module.css';

const EASE = [0.16, 1, 0.3, 1] as const;

// One line of the summary: a payment to prioritize or an anomaly. It opens its document when it names one.
function SummaryItem({
  title,
  detail,
  amount,
  tone,
  index,
  onOpen,
}: {
  title: string;
  detail: string;
  amount?: string;
  tone: 'priority' | 'anomaly';
  index: number;
  onOpen?: () => void;
}) {
  const body = (
    <>
      <span className={styles.summaryItemIcon} data-tone={tone} aria-hidden>
        {tone === 'anomaly' ? <FiAlertTriangle /> : <FiClock />}
      </span>
      <span className={styles.listItemMain}>
        <span className={styles.summaryItemTitle}>{title}</span>
        <span className={styles.listItemMeta}>{detail}</span>
      </span>
      {amount && <span className={styles.summaryItemAmount}>{amount}</span>}
      {onOpen && <FiChevronRight className={styles.rankChevron} aria-hidden />}
    </>
  );
  const motionProps = {
    initial: { opacity: 0, y: 6 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.3, ease: EASE, delay: Math.min(index, 8) * 0.04 },
  };
  return onOpen ? (
    <motion.button type="button" className={styles.summaryItem} data-tone={tone} onClick={onOpen} {...motionProps}>
      {body}
    </motion.button>
  ) : (
    <motion.div className={styles.summaryItem} data-tone={tone} {...motionProps}>
      {body}
    </motion.div>
  );
}

// Adapted clone of deal-performance/components/CustomerActivitySummaryPanel.tsx
// — not a shared generic component, since the two result shapes genuinely
// differ (prioritizedPayments/flaggedAnomalies vs. prioritization/
// missedImportantEmails). Deliberately NOT the passive always-on
// .aiInsightCard pattern used elsewhere on this page — this is a real,
// non-instant, button-triggered LLM call.
export function FinanceSummaryPanel({
  summary,
  onGenerate,
  onOpenDocument,
}: {
  summary: FinanceSummaryResult | null;
  onGenerate: (regenerate: boolean) => Promise<void>;
  // Opens a document the summary points to (a payment to prioritize, an anomaly).
  onOpenDocument?: (documentId: string) => void;
}) {
  const [loading, setLoading] = useState(false);

  const handleClick = async () => {
    setLoading(true);
    try {
      await onGenerate(!!summary);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const open = (id?: string) => (id && onOpenDocument ? () => onOpenDocument(id) : undefined);

  return (
    <div className={styles.aiSummaryCard} aria-busy={loading}>
      <div className={styles.aiSummaryHeader}>
        <span className={styles.aiSummaryHeading}>
          <span className={styles.aiInsightIcon} aria-hidden>
            <FiZap />
          </span>
          <span className={styles.aiInsightBody}>
            <span className={styles.aiInsightLabel}>AI Summary</span>
            <span className={styles.aiSummaryTitle}>Today's vendor payment activity</span>
          </span>
        </span>
        <Button type="button" size="sm" variant={summary ? 'ghost' : 'primary'} loading={loading} leftIcon={<FiZap />} onClick={() => void handleClick()}>
          {summary ? 'Regenerate' : 'Generate AI Summary'}
        </Button>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {loading ? (
          <motion.div key="loading" className={styles.summaryLoading} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <span className={styles.fadeCaption}>Reading today's payments, due dates and anything unusual…</span>
            <Skeleton height={14} />
            <Skeleton height={14} width="82%" />
            <Skeleton height={44} />
          </motion.div>
        ) : !summary ? (
          <motion.span key="intro" className={styles.fadeCaption} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            Generates a real AI pass over today's vendor payment activity — prioritization and anomaly flags, not the instant rule-based
            insight shown elsewhere.
          </motion.span>
        ) : (
          <motion.div
            key={summary.generatedAt}
            className={styles.summaryResult}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.35, ease: EASE }}
          >
            <p className={styles.aiSummaryText}>{summary.aiSummary}</p>
            <span className={styles.fadeCaption}>Generated at {new Date(summary.generatedAt).toLocaleTimeString()}</span>

            {(summary.prioritizedPayments.length > 0 || summary.flaggedAnomalies.length > 0) && (
              <div className={styles.summaryColumns}>
                {summary.prioritizedPayments.length > 0 && (
                  <div className={styles.section}>
                    <span className={styles.sectionTitle}>
                      Payments to prioritize <span className={styles.countPill}>{summary.prioritizedPayments.length}</span>
                    </span>
                    {summary.prioritizedPayments.map((p, i) => (
                      <SummaryItem
                        key={`${p.documentId}-${i}`}
                        tone="priority"
                        index={i}
                        title={p.vendorName}
                        detail={p.rationale}
                        amount={p.amount !== undefined && p.currency ? formatAmountIn(p.amount, p.currency) : undefined}
                        onOpen={open(p.documentId)}
                      />
                    ))}
                  </div>
                )}

                {summary.flaggedAnomalies.length > 0 && (
                  <div className={styles.section}>
                    <span className={styles.sectionTitle}>
                      Flagged anomalies <span className={styles.countPill} data-tone="anomaly">{summary.flaggedAnomalies.length}</span>
                    </span>
                    {summary.flaggedAnomalies.map((a, i) => (
                      <SummaryItem
                        key={`${a.documentId ?? 'anomaly'}-${i}`}
                        tone="anomaly"
                        index={i}
                        title={`${a.vendorName} — ${a.anomalyType}`}
                        detail={a.note}
                        onOpen={open(a.documentId)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
