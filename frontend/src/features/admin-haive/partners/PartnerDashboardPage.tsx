import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Button, Input, Skeleton, StatTile } from '@/components/ui';
import { ADMIN_ROUTES } from '@/constants/routes';
import { partnerAdminService, type PartnerSummary } from '@/services/partnerAdminService';
import { apiError, isoDay, MoneyByCurrency } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

const daysAgo = (n: number) => isoDay(new Date(Date.now() - n * 86_400_000));

export function PartnerDashboardPage() {
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(isoDay(new Date()));
  const [data, setData] = useState<PartnerSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await partnerAdminService.summary({ from, to }));
    } catch (e) {
      toast.error(apiError(e, 'Could not load the partner summary.'));
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className={shared.page}>
      <div className={shared.headerRow}>
        <div>
          <h1 className={shared.pageTitle}>Partner overview</h1>
          <p className={shared.pageSubtitle}>
            Across all partners. <Link to={ADMIN_ROUTES.partners}>View partners</Link>
          </p>
        </div>
        <div className={styles.filters}>
          <Input label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <Input label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <Button variant="secondary" loading={loading} onClick={load}>
            Refresh
          </Button>
        </div>
      </div>

      {!data && <Skeleton height={120} />}
      {data && (
        <>
          <div className={styles.stats}>
            <StatTile label="Partners" value={data.partners.total} />
            <StatTile label="Active partners" value={data.partners.active} />
            <StatTile label="Pending" value={data.partners.pending} />
            <StatTile label="Suspended" value={data.partners.suspended} />
            <StatTile label="Partner customers" value={data.customers} />
            <StatTile label="Live subscriptions" value={data.subscriptions.live} />
            <StatTile label="AI credits used" value={data.usage.creditsConsumed} />
            <StatTile label="AI requests" value={data.usage.requests} />
          </div>
          <div className={styles.stats}>
            <div className={styles.card}>
              <span className={styles.cardHint}>Revenue in range</span>
              <strong>
                <MoneyByCurrency values={data.revenueByCurrency} />
              </strong>
            </div>
            <div className={styles.card}>
              <span className={styles.cardHint}>Monthly recurring</span>
              <strong>
                <MoneyByCurrency values={data.subscriptions.mrrByCurrency} />
              </strong>
            </div>
            <div className={styles.card}>
              <span className={styles.cardHint}>Commission accrued</span>
              <strong>
                <MoneyByCurrency values={data.commissionAccruedByCurrency} />
              </strong>
            </div>
            <div className={styles.card}>
              <span className={styles.cardHint}>Outstanding</span>
              <strong>
                {data.outstanding.pendingPayments} pending payments · {data.outstanding.pastDueSubscriptions} past due
              </strong>
            </div>
          </div>
          <p className={styles.notice}>Amounts in different currencies are shown side by side and never added together.</p>
        </>
      )}
    </div>
  );
}
