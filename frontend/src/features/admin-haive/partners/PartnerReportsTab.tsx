import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Badge, Button, Input, Skeleton, StatTile } from '@/components/ui';
import {
  partnerAdminService,
  type PartnerSubscription,
  type RevenueReport,
  type UsageReport,
} from '@/services/partnerAdminService';
import { apiError, formatDate, isoDay, MoneyByCurrency } from './partnerShared';
import { OrganizationCell } from '../components/OrganizationCell';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';
import { formatCurrency, statusLabel } from '@/utils/format';

const daysAgo = (n: number) => isoDay(new Date(Date.now() - n * 86_400_000));

// Read-only aggregation by partnerId over existing usage, payment and subscription
// records. Nothing here writes, and amounts in different currencies are never added.
export function PartnerReportsTab({ partnerId, view }: { partnerId: string; view: 'usage' | 'revenue' }) {
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(isoDay(new Date()));
  const [organizationId, setOrganizationId] = useState('');
  const [planId, setPlanId] = useState('');
  const [paymentStatus, setPaymentStatus] = useState('');
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [revenue, setRevenue] = useState<RevenueReport | null>(null);
  const [subs, setSubs] = useState<{ items: PartnerSubscription[]; mrr: Record<string, number> } | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const q = { from, to, organizationId: organizationId.trim() || undefined, planId: planId.trim() || undefined, paymentStatus: paymentStatus || undefined };
    try {
      if (view === 'usage') setUsage(await partnerAdminService.usage(partnerId, q));
      else {
        const [r, s] = await Promise.all([partnerAdminService.revenue(partnerId, q), partnerAdminService.subscriptions(partnerId, q)]);
        setRevenue(r);
        setSubs(s);
      }
    } catch (e) {
      toast.error(apiError(e, 'Could not load the report.'));
    } finally {
      setLoading(false);
    }
  }, [partnerId, view, from, to, organizationId, planId, paymentStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className={styles.stack}>
      <div className={styles.filters}>
        <Input label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <Input label="Organization ID" value={organizationId} onChange={(e) => setOrganizationId(e.target.value)} />
        {view === 'revenue' && (
          <>
            <Input label="Plan ID" value={planId} onChange={(e) => setPlanId(e.target.value)} />
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Payment status</span>
              <select className={styles.select} value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value)}>
                <option value="">All</option>
                <option value="captured">Captured</option>
                <option value="refunded">Refunded</option>
                <option value="partially_refunded">Partially refunded</option>
                <option value="failed">Failed</option>
              </select>
            </label>
          </>
        )}
        <Button variant="secondary" onClick={load} loading={loading}>
          Refresh
        </Button>
      </div>

      {view === 'usage' && (
        <>
          {!usage && <Skeleton height={90} />}
          {usage && (
            <>
              <div className={styles.stats}>
                <StatTile label="Credits consumed" value={usage.totals.creditsConsumed} />
                <StatTile label="AI requests" value={usage.totals.requests} />
                <StatTile label="Provider cost (USD)" value={usage.totals.providerCostUsd} />
              </div>
              <div className={shared.tableWrap}>
                <table className={shared.table}>
                  <thead>
                    <tr>
                      <th>Organization</th>
                      <th>Credits</th>
                      <th>Requests</th>
                      <th>Provider cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.byOrganization.length === 0 && (
                      <tr>
                        <td colSpan={4} className={shared.emptyState}>
                          No AI usage in this range.
                        </td>
                      </tr>
                    )}
                    {usage.byOrganization.map((o) => (
                      <tr key={o.organizationId}>
                        <td>{o.name}</td>
                        <td>{o.creditsConsumed.toLocaleString()}</td>
                        <td>{o.requests.toLocaleString()}</td>
                        <td>{formatCurrency(o.providerCostUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {view === 'revenue' && (
        <>
          {!revenue && <Skeleton height={90} />}
          {revenue && (
            <>
              <div className={styles.stats}>
                <div className={styles.card}>
                  <span className={styles.cardHint}>Net revenue</span>
                  <strong>
                    <MoneyByCurrency values={Object.fromEntries(Object.entries(revenue.revenueByCurrency).map(([c, v]) => [c, v.net]))} />
                  </strong>
                </div>
                <div className={styles.card}>
                  <span className={styles.cardHint}>Commission accrued</span>
                  <strong>
                    <MoneyByCurrency values={revenue.commissionByCurrency} />
                  </strong>
                </div>
                <div className={styles.card}>
                  <span className={styles.cardHint}>Monthly recurring</span>
                  <strong>
                    <MoneyByCurrency values={subs?.mrr} />
                  </strong>
                </div>
                <div className={styles.card}>
                  <span className={styles.cardHint}>Outstanding</span>
                  <strong>
                    {revenue.outstanding.pendingPayments} pending · {revenue.outstanding.pastDueSubscriptions} past due
                  </strong>
                </div>
              </div>
              {revenue.notes.map((n) => (
                <p key={n} className={styles.notice}>
                  {n}
                </p>
              ))}

              <h3 className={styles.cardTitle}>Subscriptions</h3>
              <div className={shared.tableWrap}>
                <table className={shared.table}>
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>Plan</th>
                      <th>Status</th>
                      <th>Amount</th>
                      <th>Renews</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subs?.items.length === 0 && (
                      <tr>
                        <td colSpan={5} className={shared.emptyState}>
                          No subscriptions.
                        </td>
                      </tr>
                    )}
                    {subs?.items.map((s) => (
                      <tr key={s.id}>
                        <td>{s.organizationName}</td>
                        <td>{s.planName ?? s.planId}</td>
                        <td>
                          <Badge variant={s.status === 'active' ? 'success' : 'warning'}>{statusLabel(s.status)}</Badge>
                        </td>
                        <td>{s.amount != null && s.currency ? <MoneyByCurrency values={{ [s.currency]: s.amount }} /> : '—'}</td>
                        <td>{formatDate(s.currentPeriodEnd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <h3 className={styles.cardTitle}>Payments</h3>
              <div className={shared.tableWrap}>
                <table className={shared.table}>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Organization</th>
                      <th>Amount</th>
                      <th>Refunded</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {revenue.payments.length === 0 && (
                      <tr>
                        <td colSpan={5} className={shared.emptyState}>
                          No payments in this range.
                        </td>
                      </tr>
                    )}
                    {revenue.payments.map((p) => (
                      <tr key={p.id}>
                        <td>{formatDate(p.createdAt)}</td>
                        <OrganizationCell id={p.organizationId} name={p.organizationName} />
                        <td>
                          <MoneyByCurrency values={{ [p.currency]: p.amount }} />
                          {p.simulated && ' (simulated)'}
                        </td>
                        <td>{p.refundedAmount ? <MoneyByCurrency values={{ [p.currency]: p.refundedAmount }} /> : '—'}</td>
                        <td>{statusLabel(p.status)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
