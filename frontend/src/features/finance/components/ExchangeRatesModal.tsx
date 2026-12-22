import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiTrash2 } from 'react-icons/fi';
import { Button, Input, Modal, Skeleton } from '@/components/ui';
import { financeDashboardService } from '@/services/financeDashboardService';
import { extractErrorMessage } from '@/utils/errors';
import financeStyles from '../finance.module.css';
import styles from './FinanceDocumentReviewModal.module.css';

const RATES_KEY = ['finance-exchange-rates'];

// The business's own exchange rates. Nothing is converted without one, and each
// converted figure names the rate, its date and where it came from.
export function ExchangeRatesModal({
  reportingCurrency,
  currencies,
  canEdit,
  onClose,
  onChanged,
}: {
  reportingCurrency: string;
  currencies: string[];
  canEdit: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const firstForeign = currencies.find((c) => c !== reportingCurrency && c !== 'UNKNOWN') ?? '';
  const [from, setFrom] = useState(firstForeign);
  const [rate, setRate] = useState('');
  const [asOf, setAsOf] = useState('');
  const [source, setSource] = useState('');
  const { data: rates, isLoading, error } = useQuery({ queryKey: RATES_KEY, queryFn: () => financeDashboardService.listExchangeRates() });

  const changed = () => {
    void queryClient.invalidateQueries({ queryKey: RATES_KEY });
    onChanged();
  };
  const save = useMutation({
    mutationFn: () =>
      financeDashboardService.saveExchangeRate({ fromCurrency: from.trim().toUpperCase(), toCurrency: reportingCurrency, rate: Number(rate), asOf, source: source.trim() }),
    onSuccess: () => {
      toast.success('Rate saved');
      setRate('');
      changed();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => financeDashboardService.deleteExchangeRate(id),
    onSuccess: changed,
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const ready = /^[A-Za-z]{3}$/.test(from.trim()) && Number(rate) > 0 && !!asOf && !!source.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) save.mutate();
  };

  return (
    <Modal open onClose={onClose} title={`Exchange rates to ${reportingCurrency}`} maxWidth={560}>
      <div className={styles.form}>
        <span className={financeStyles.coverageNote}>
          A document uses the newest rate dated on or before its invoice date. Documents without such a rate are left out of the converted figures.
        </span>
        {error ? (
          <div className={financeStyles.emptyState}>{extractErrorMessage(error)}</div>
        ) : isLoading || !rates ? (
          <Skeleton height={60} />
        ) : rates.length === 0 ? (
          <div className={financeStyles.emptyState}>No rates entered yet.</div>
        ) : (
          rates.map((r) => (
            <div key={r._id} className={styles.payment}>
              <span>
                1 {r.fromCurrency} = {r.rate} {r.toCurrency} · {r.asOf} · {r.source}
              </span>
              {canEdit && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  leftIcon={<FiTrash2 />}
                  loading={remove.isPending && remove.variables === r._id}
                  onClick={() => remove.mutate(r._id)}
                  aria-label={`Remove the ${r.fromCurrency} rate of ${r.asOf}`}
                >
                  Remove
                </Button>
              )}
            </div>
          ))
        )}
        {canEdit && (
          <form onSubmit={submit} className={styles.quoteLinkBox}>
            <div className={styles.row}>
              <Input label="From currency" placeholder="USD" maxLength={3} value={from} onChange={(e) => setFrom(e.target.value)} />
              <Input label={`1 of it in ${reportingCurrency}`} type="number" step="any" min={0} value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
            <div className={styles.row}>
              <Input label="Date of the rate" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
              <Input label="Where it comes from" placeholder="e.g. RBI reference rate" maxLength={120} value={source} onChange={(e) => setSource(e.target.value)} />
            </div>
            <div>
              <Button type="submit" size="sm" loading={save.isPending} disabled={!ready}>
                Save rate
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
