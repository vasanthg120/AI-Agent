import { Button } from '@/components/ui';
import type { FinanceDashboardOverview } from '@/services/financeDashboardService';
import { formatAmountIn } from '@/utils/currency';
import styles from '../finance.module.css';

const documents = (n: number, rest: string) => `${n} document${n === 1 ? '' : 's'} ${rest}`;

// What the totals above do and don't include: documents left out and why, and
// the converted figures, always beside the originals and with their rates.
export function FinanceTotalsNotes({ overview, onExchangeRates }: { overview: FinanceDashboardOverview; onExchangeRates: () => void }) {
  const { excluded, converted, currencies, reportingCurrency } = overview;
  const leftOut = [
    excluded.duplicate > 0 && documents(excluded.duplicate, 'uploaded twice'),
    excluded.processing > 0 && documents(excluded.processing, 'still being read'),
    excluded.extractionFailed > 0 && documents(excluded.extractionFailed, 'that couldn’t be read'),
    excluded.cancelled > 0 && documents(excluded.cancelled, 'cancelled'),
  ].filter((x): x is string => !!x);
  const foreign = currencies.some((c) => c !== reportingCurrency);

  return (
    <>
      {leftOut.length > 0 && <p className={styles.coverageNote}>Not in any total: {leftOut.join(', ')}.</p>}
      {overview.partPaymentsWithoutAmount > 0 && (
        <p className={styles.coverageNote}>
          {documents(overview.partPaymentsWithoutAmount, 'marked partially paid without saying how much')}, so the full amount counts as still to pay. Open{' '}
          {overview.partPaymentsWithoutAmount === 1 ? 'it' : 'them'} to record the payment.
        </p>
      )}
      {converted && (
        <p className={styles.coverageNote}>
          <strong>Converted to {converted.currency}:</strong> billed {formatAmountIn(converted.totalVendorPayments, converted.currency)}, paid{' '}
          {formatAmountIn(converted.totalExpenses, converted.currency)}, still to pay {formatAmountIn(converted.pendingPayments, converted.currency)}, overdue{' '}
          {formatAmountIn(converted.overduePayments, converted.currency)}.
          {converted.rates.length > 0 && (
            <> Rates: {converted.rates.map((r) => `1 ${r.fromCurrency} = ${r.rate} ${r.toCurrency} (${r.source}, ${r.asOf})`).join('; ')}.</>
          )}
          {converted.missingRates.length > 0 && (
            <> Without {converted.missingRates.map((c) => (c === 'UNKNOWN' ? 'documents that name no currency' : c)).join(', ')}: no rate has been entered.</>
          )}
        </p>
      )}
      {foreign && (
        <p className={styles.coverageNote}>
          Each currency is totalled on its own.{' '}
          <Button type="button" variant="ghost" size="sm" onClick={onExchangeRates}>
            Exchange rates
          </Button>
        </p>
      )}
    </>
  );
}
