import { Fragment, useState } from 'react';
import toast from 'react-hot-toast';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { FiAlertCircle, FiCpu, FiDollarSign, FiMessageCircle, FiMoreHorizontal, FiRepeat, FiShoppingCart, FiTarget, FiTrendingUp } from 'react-icons/fi';
import { Badge, Button, Dropdown, EmptyState, Modal, SectionCard, Skeleton } from '@/components/ui';
import { Pagination } from '@/components/board';
import type { CustomerDetail } from '@/services/customersService';
import {
  customerGrowthService,
  FOLLOW_UP_STATUS_LABEL,
  FOLLOW_UP_STATUS_VARIANT,
  REORDER_STATUS_LABEL,
  type AssistantAnswer,
  type CustomerIntelligence,
} from '@/services/customerGrowthService';
import { quotesService } from '@/services/quotesService';
import { formatCurrency } from '@/utils/currency';
import { extractErrorMessage } from '@/utils/errors';
import { useFollowUpActions } from '../growth/FollowUpActions';
import styles from '../growth/growth.module.css';

const day = (value?: string | null) => (value ? value.slice(0, 10) : '—');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EXAMPLES = [
  'How much business have we done with this customer?',
  'What was our average margin?',
  'When is this customer likely to reorder?',
  'What should I offer this customer now?',
  'Does this customer have outstanding payments?',
];

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className={styles.figure}>
      <span className={styles.figureLabel}>{label}</span>
      <span className={styles.figureValue}>{value}</span>
      {hint && <span className={styles.figureHint}>{hint}</span>}
    </div>
  );
}

// The customer panel's Intelligence tab (Customer Growth, additive): what they
// bought, what it earned, when they'll likely buy again, the follow-up for it,
// what to offer next — and a place to ask about them. Every figure comes from
// the backend (customer-growth/); a missing cost is shown as missing.
export function IntelligenceTab({ customerId, detail }: { customerId: string; detail: CustomerDetail }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['customer-growth', 'customer', customerId, page],
    queryFn: () => customerGrowthService.customer(customerId, page, 20),
    placeholderData: keepPreviousData,
  });

  if (isLoading) {
    return (
      <div className={styles.stack}>
        <Skeleton height={90} />
        <Skeleton height={220} />
      </div>
    );
  }
  if (isError || !data) {
    return (
      <EmptyState
        compact
        icon={FiAlertCircle}
        title="Couldn’t load customer intelligence"
        description={extractErrorMessage(error)}
        action={
          <Button type="button" variant="secondary" size="sm" onClick={() => void refetch()}>
            Try again
          </Button>
        }
      />
    );
  }
  const reload = () => void queryClient.invalidateQueries({ queryKey: ['customer-growth'] });
  return (
    <div className={styles.stack}>
      <Overview data={data} />
      <ReorderCard data={data} customerId={customerId} onChanged={reload} />
      <OpportunityCard data={data} detail={detail} onChanged={reload} />
      <PurchaseHistory data={data} onPage={setPage} />
      <MarginCard data={data} />
      <RecommendationsCard data={data} customerId={customerId} />
      <AssistantCard customerId={customerId} />
    </div>
  );
}

function Overview({ data }: { data: CustomerIntelligence }) {
  const s = data.summary;
  const c = s.currency;
  const m = (v: number | null) => (v === null ? 'Not calculated' : formatCurrency(v, c));
  return (
    <SectionCard title="Purchase overview" icon={FiShoppingCart} info="Orders are the same ones the Customers page counts. Net sales are after tax as split on each order’s quotation; profit and margin use only costs recorded on the order’s invoice.">
      <div className={styles.grid}>
        <Figure label="Orders" value={String(s.totalOrders)} />
        <Figure label="Total sales (as billed)" value={formatCurrency(s.totalSales, c)} />
        <Figure label="Net sales (ex tax)" value={formatCurrency(s.totalNetSales, c)} />
        <Figure label="Cost of goods" value={s.totalCost === null ? 'Cost unavailable' : formatCurrency(s.totalCost, c)} hint={s.totalCost === null ? undefined : `${s.ordersWithCost} of ${s.totalOrders} orders`} />
        <Figure label="Gross profit" value={m(s.grossProfit)} />
        <Figure label="Average gross margin" value={s.averageMarginPct === null ? 'Not calculated' : `${s.averageMarginPct}%`} />
        <Figure label="First purchase" value={day(s.firstPurchaseAt)} />
        <Figure label="Last purchase" value={day(s.lastPurchaseAt)} />
        <Figure label="Avg. days between purchases" value={s.averageDaysBetweenPurchases === null ? '—' : String(s.averageDaysBetweenPurchases)} />
        <Figure
          label="Payments"
          value={s.payment.label}
          hint={s.payment.outstanding === null ? 'Payments not recorded' : `Paid ${formatCurrency(s.payment.paid ?? 0, c)} · Outstanding ${formatCurrency(s.payment.outstanding, c)}${s.payment.overdueAmount > 0 ? ` · Overdue ${formatCurrency(s.payment.overdueAmount, c)}` : ''}`}
        />
      </div>
      {s.notes.length > 0 && (
        <ul className={styles.list}>
          {s.notes.map((n) => (
            <li key={n} className={styles.muted}>
              {n}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function ReorderCard({ data, customerId, onChanged }: { data: CustomerIntelligence; customerId: string; onChanged: () => void }) {
  const r = data.reorder;
  const [date, setDate] = useState(r.method === 'manual' ? (r.expectedOn ?? '') : '');
  const [saving, setSaving] = useState(false);
  const save = async (value: string | null) => {
    setSaving(true);
    try {
      await customerGrowthService.setExpectedReorder(customerId, value);
      toast.success(value ? 'Expected reorder date set.' : 'Back to the calculated date.');
      onChanged();
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setSaving(false);
    }
  };
  const variant = r.status === 'overdue' ? 'danger' : r.status === 'due_today' ? 'warning' : r.status === 'upcoming' ? 'accent' : 'neutral';
  return (
    <SectionCard title="Reorder prediction" icon={FiRepeat} info="Worked out from the days this customer actually ordered on, in your business’s timezone. With too little history the default interval is used and shown as an estimate.">
      <div className={styles.stack}>
        <div className={styles.row}>
          <Badge variant={variant}>{REORDER_STATUS_LABEL[r.status]}</Badge>
          {r.method && <Badge variant={r.method === 'predicted' ? 'accent' : r.method === 'manual' ? 'info' : 'neutral'}>{r.method === 'predicted' ? `Predicted${r.confidence ? ` · ${r.confidence} confidence` : ''}` : r.method === 'manual' ? 'Set by hand' : 'Estimated'}</Badge>}
          {r.flags.decliningFrequency && <Badge variant="warning">Declining frequency</Badge>}
          {r.flags.notPurchasedRecently && <Badge variant="danger">Not purchased recently</Badge>}
          {r.flags.repeatOpportunity && <Badge variant="success">Repeat-order opportunity</Badge>}
        </div>
        <div className={styles.grid}>
          <Figure label="Expected reorder" value={day(r.expectedOn)} hint={r.daysUntil === null ? undefined : r.daysUntil < 0 ? `${-r.daysUntil} days overdue` : r.daysUntil === 0 ? 'Today' : `In ${r.daysUntil} days`} />
          <Figure label="Usual interval" value={r.intervalDays === null ? '—' : `${r.intervalDays} days`} />
          <Figure label="Days since last order" value={r.daysSinceLastPurchase === null ? '—' : String(r.daysSinceLastPurchase)} />
          <Figure label="Likely order value" value={r.estimatedOrderValue === null ? '—' : formatCurrency(r.estimatedOrderValue, data.customer.currency)} hint="Median of their recent orders (net)" />
        </div>
        <ul className={styles.list}>
          {r.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
          {r.seasonalMonths.length > 0 && <li>Seasonal months: {r.seasonalMonths.map((m) => MONTHS[m - 1]).join(', ')}.</li>}
        </ul>
        {r.products.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Product</th>
                  <th className={styles.num}>Times bought</th>
                  <th className={styles.num}>Every (days)</th>
                  <th>Last bought</th>
                  <th>Next expected</th>
                  <th className={styles.num}>Usual qty</th>
                </tr>
              </thead>
              <tbody>
                {r.products.map((p) => (
                  <tr key={p.key}>
                    <td>{p.name}</td>
                    <td className={styles.num}>{p.purchases}</td>
                    <td className={styles.num}>{p.medianIntervalDays}</td>
                    <td>{p.lastPurchasedOn}</td>
                    <td>{p.expectedOn}</td>
                    <td className={styles.num}>{p.typicalQuantity ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.canAdjustReorder && (
          <div className={styles.row}>
            <label className={styles.field} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              Adjust expected date
              <input type="date" className={styles.dateInput} style={{ width: 170 }} value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
            <Button type="button" size="sm" variant="secondary" loading={saving} disabled={!date} onClick={() => void save(date)}>
              Save date
            </Button>
            {r.method === 'manual' && (
              <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => (setDate(''), void save(null))}>
                Use calculated date
              </Button>
            )}
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function OpportunityCard({ data, detail, onChanged }: { data: CustomerIntelligence; detail: CustomerDetail; onChanged: () => void }) {
  const o = data.opportunity;
  const { menu, dialog } = useFollowUpActions({ canEdit: data.canEdit });
  const [confirming, setConfirming] = useState(false);
  const [creating, setCreating] = useState(false);
  const priced = data.recommendations.items.filter((i) => i.suggestedUnitPrice !== null && i.suggestedQuantity !== null && i.availability !== 'inactive');
  const isOpen = !!o && ['not_contacted', 'contacted', 'quotation_sent'].includes(o.status);

  // A DRAFT quotation through the existing quotation API — nothing is sent; the team reviews and prices it on the SalesBoard.
  const createQuotation = async () => {
    setCreating(true);
    try {
      const quote = await quotesService.create({
        clientDetails: { companyName: detail.company, contactName: detail.name, email: detail.email, phone: detail.phone },
        quoteName: `Reorder — ${detail.company ?? detail.name}`,
        currency: data.customer.currency,
        items: priced.map((i) => ({ productId: i.productId, description: i.name, quantity: i.suggestedQuantity!, unitPrice: i.suggestedUnitPrice! })),
      });
      if (o && isOpen) await customerGrowthService.updateFollowUp(o.id, { action: 'quotation_created', quotationId: quote._id });
      toast.success(`Draft quotation ${quote.quoteNumber ?? ''} created — review it on the SalesBoard before sending.`);
      setConfirming(false);
      onChanged();
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setCreating(false);
    }
  };

  return (
    <SectionCard
      title="Sales opportunity"
      icon={FiTarget}
      action={
        o && data.canEdit ? (
          <Dropdown
            align="right"
            trigger={
              <Button type="button" variant="secondary" size="sm" rightIcon={<FiMoreHorizontal />}>
                Follow-up
              </Button>
            }
            items={menu(o)}
          />
        ) : undefined
      }
    >
      {!o ? (
        <p className={styles.muted}>No reorder opportunity yet — one opens automatically as their next reorder approaches.</p>
      ) : (
        <div className={styles.stack}>
          <div className={styles.row}>
            <Badge variant={FOLLOW_UP_STATUS_VARIANT[o.status]}>{FOLLOW_UP_STATUS_LABEL[o.status]}</Badge>
            {o.quotationNumber && <Badge variant="accent">Quotation {o.quotationNumber}</Badge>}
            {o.lostReason && <span className={styles.muted}>Lost: {o.lostReason}</span>}
          </div>
          <div className={styles.grid}>
            <Figure label="Expected reorder" value={o.expectedReorderOn} />
            <Figure label="Next follow-up" value={o.nextFollowUpOn ?? '—'} />
            <Figure label="Salesperson" value={o.assignedName ?? 'Unassigned'} />
            <Figure label="Estimated value" value={o.estimatedValue === null ? '—' : formatCurrency(o.estimatedValue, o.currency)} />
            <Figure label="Estimated gross profit" value={o.estimatedGrossProfit === null ? 'Not calculated' : formatCurrency(o.estimatedGrossProfit, o.currency)} />
          </div>
          {o.notes.length > 0 && (
            <ul className={styles.list}>
              {[...o.notes].reverse().map((n) => (
                <li key={n.id}>
                  {n.text} <span className={styles.muted}>— {n.byName}, {day(n.at)}</span>
                </li>
              ))}
            </ul>
          )}
          {data.canEdit && isOpen && (
            <div className={styles.row}>
              <Button type="button" size="sm" disabled={priced.length === 0} onClick={() => setConfirming(true)}>
                Create quotation
              </Button>
              {priced.length === 0 && <span className={styles.note}>No priced recommendation to put on a quotation.</span>}
            </div>
          )}
        </div>
      )}
      {dialog}
      {confirming && (
        <Modal open onClose={() => setConfirming(false)} title="Create a draft quotation" description="Nothing is sent to the customer." maxWidth={520}>
          <div className={styles.form}>
            <ul className={styles.list}>
              {priced.map((i) => (
                <li key={i.key}>
                  {i.name} — {i.suggestedQuantity} × {formatCurrency(i.suggestedUnitPrice!, data.customer.currency)}
                </li>
              ))}
            </ul>
            <p className={styles.note}>Prices are the ones this customer last paid (or the catalog price). Review and adjust them on the SalesBoard before sending.</p>
            <div className={styles.actionsRow}>
              <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button type="button" loading={creating} onClick={() => void createQuotation()}>
                Create draft
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </SectionCard>
  );
}

function PurchaseHistory({ data, onPage }: { data: CustomerIntelligence; onPage: (page: number) => void }) {
  const c = data.customer.currency;
  const m = (v: number | null) => (v === null ? null : formatCurrency(v, c));
  return (
    <SectionCard title="Purchase history" icon={FiShoppingCart} info="One row per order (bold), then its items. Sales value is after discount and tax. HaiVE records cost per order, so a line shows a cost only when the order held that one item.">
      {data.orders.total === 0 ? (
        <p className={styles.muted}>No order recorded yet.</p>
      ) : (
        <>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Order number</th>
                  <th>Date</th>
                  <th>Product</th>
                  <th className={styles.num}>Quantity</th>
                  <th className={styles.num}>Sales value</th>
                  <th className={styles.num}>Cost</th>
                  <th className={styles.num}>Gross profit</th>
                  <th className={styles.num}>Margin</th>
                </tr>
              </thead>
              <tbody>
                {data.orders.items.map((o) => (
                  <Fragment key={o.id}>
                    <tr className={styles.orderRow}>
                      <td>{o.number}</td>
                      <td>{day(o.date)}</td>
                      <td>
                        {o.itemised ? `${o.lines.length} item${o.lines.length === 1 ? '' : 's'}` : o.lines[0]?.product}
                        {!o.taxRecorded && !o.fromWonDeal && <span className={styles.note}> · no tax recorded</span>}
                        {o.outstanding > 0 && <span className={styles.warningText}> · {formatCurrency(o.outstanding, c)} outstanding</span>}
                      </td>
                      <td className={styles.num}>—</td>
                      <td className={styles.num}>{formatCurrency(o.netSales, c)}</td>
                      <td className={styles.num}>{m(o.cost) ?? <span className={styles.muted}>Cost unavailable</span>}</td>
                      <td className={styles.num}>{m(o.grossProfit) ?? <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num}>{o.marginPct === null ? <span className={styles.muted}>Not calculated</span> : `${o.marginPct}%`}</td>
                    </tr>
                    {o.itemised &&
                      o.lines.map((l, i) => (
                        <tr key={`${o.id}-${i}`}>
                          <td />
                          <td />
                          <td>{l.product}</td>
                          <td className={styles.num}>{l.quantity ?? '—'}</td>
                          <td className={styles.num}>{formatCurrency(l.salesValue, c)}</td>
                          <td className={styles.num}>{m(l.cost) ?? <span className={styles.muted}>{l.costLabel}</span>}</td>
                          <td className={styles.num}>{m(l.grossProfit) ?? <span className={styles.muted}>—</span>}</td>
                          <td className={styles.num}>{l.marginPct === null ? <span className={styles.muted}>{l.marginLabel}</span> : `${l.marginPct}%`}</td>
                        </tr>
                      ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={data.orders.page} pageSize={data.orders.pageSize} total={data.orders.total} itemLabel="orders" onPageChange={onPage} />
        </>
      )}
      {data.products.length > 0 && (
        <div className={styles.tableWrap} style={{ marginTop: 12 }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Most purchased products</th>
                <th className={styles.num}>Orders</th>
                <th className={styles.num}>Quantity</th>
                <th className={styles.num}>Net sales</th>
                <th>Last bought</th>
                <th>Previous selling prices</th>
              </tr>
            </thead>
            <tbody>
              {data.products.slice(0, 10).map((p) => (
                <tr key={p.key}>
                  <td>{p.name}</td>
                  <td className={styles.num}>{p.orders}</td>
                  <td className={styles.num}>{p.quantity}</td>
                  <td className={styles.num}>{formatCurrency(p.netSales, c)}</td>
                  <td>{day(p.lastPurchasedAt)}</td>
                  <td>
                    {p.priceHistory
                      .slice(-4)
                      .map((h) => formatCurrency(h.unitPrice, c))
                      .join(' → ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SectionCard>
  );
}

function MarginCard({ data }: { data: CustomerIntelligence }) {
  const g = data.margin;
  const c = data.customer.currency;
  return (
    <SectionCard title="Profit & margin" icon={FiDollarSign} info="Gross profit = net sales − cost of goods sold. Gross margin = gross profit ÷ net sales × 100. Only orders with a recorded cost are counted.">
      <div className={styles.stack}>
        <div className={styles.grid}>
          <Figure label="Revenue (net sales)" value={formatCurrency(g.revenue, c)} />
          <Figure label="Cost of goods sold" value={g.costOfGoodsSold === null ? 'Cost unavailable' : formatCurrency(g.costOfGoodsSold, c)} />
          <Figure label="Gross profit" value={g.grossProfit === null ? 'Not calculated' : formatCurrency(g.grossProfit, c)} hint={`On ${g.coverage.ordersWithCost} of ${g.coverage.orders} orders`} />
          <Figure label="Average gross margin" value={g.averageMarginPct === null ? 'Not calculated' : `${g.averageMarginPct}%`} />
          <Figure label="Highest-margin order" value={g.highestMarginOrder ? `${g.highestMarginOrder.number} · ${g.highestMarginOrder.marginPct}%` : '—'} />
          <Figure label="Lowest-margin order" value={g.lowestMarginOrder ? `${g.lowestMarginOrder.number} · ${g.lowestMarginOrder.marginPct}%` : '—'} />
        </div>
        {(g.mostProfitableProducts.length > 0 || g.leastProfitableProducts.length > 0) && (
          <div className={styles.grid}>
            <div>
              <strong>Most profitable products</strong>
              <ul className={styles.list}>
                {g.mostProfitableProducts.map((p) => (
                  <li key={p.key}>
                    {p.name}: {formatCurrency(p.grossProfit, c)}
                    {p.marginPct !== null ? ` (${p.marginPct}%)` : ''}
                  </li>
                ))}
              </ul>
            </div>
            {g.leastProfitableProducts.length > 0 && (
              <div>
                <strong>Least profitable products</strong>
                <ul className={styles.list}>
                  {g.leastProfitableProducts.map((p) => (
                    <li key={p.key}>
                      {p.name}: {formatCurrency(p.grossProfit, c)}
                      {p.marginPct !== null ? ` (${p.marginPct}%)` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {g.sellingPriceTrends.length > 0 && (
          <div>
            <strong>Selling price trends</strong>
            <ul className={styles.list}>
              {g.sellingPriceTrends.map((t) => (
                <li key={t.key}>
                  {t.name}: {t.points.map((p) => formatCurrency(p.unitPrice, c)).join(' → ')}
                  {t.changePct !== null ? ` (${t.changePct > 0 ? '+' : ''}${t.changePct}%)` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        {g.marginTrend.length > 0 && (
          <div>
            <strong>Margin trend</strong>
            <p className={styles.note}>{g.marginTrend.map((p) => `${p.orderNumber} (${day(p.date)}): ${p.marginPct}%`).join(' → ')}</p>
          </div>
        )}
        {g.notes.map((n) => (
          <p key={n} className={styles.note}>
            {n}
          </p>
        ))}
      </div>
    </SectionCard>
  );
}

function RecommendationsCard({ data, customerId }: { data: CustomerIntelligence; customerId: string }) {
  const queryClient = useQueryClient();
  const r = data.recommendations;
  const c = r.currency;
  const [loading, setLoading] = useState(false);
  const insight = data.aiInsight;
  const explain = async (refresh: boolean) => {
    setLoading(true);
    try {
      await customerGrowthService.insight(customerId, refresh);
      void queryClient.invalidateQueries({ queryKey: ['customer-growth', 'customer', customerId] });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setLoading(false);
    }
  };
  const aiByKey = new Map((insight && !insight.stale ? insight.items : []).map((i) => [i.key, i]));
  const m = (v: number | null) => (v === null ? null : formatCurrency(v, c));
  return (
    <SectionCard
      title="AI sales recommendations"
      icon={FiTrendingUp}
      info="Quantities and prices come from this customer’s own orders (or the catalog). Costs appear only where one was recorded — HaiVE holds no supplier price list or stock count. The AI explains and ranks; it never changes a price or sends anything."
      action={
        r.items.length > 0 ? (
          <Button type="button" size="sm" variant="secondary" leftIcon={<FiCpu />} loading={loading} onClick={() => void explain(!!insight && !insight.stale)}>
            {insight && !insight.stale ? 'Refresh AI insight' : 'Explain with AI'}
          </Button>
        ) : undefined
      }
    >
      {r.items.length === 0 ? (
        <ul className={styles.list}>
          {r.notes.map((n) => (
            <li key={n} className={styles.muted}>
              {n}
            </li>
          ))}
          {r.eligible && <li className={styles.muted}>No itemised product in their orders yet, so there is nothing to recommend.</li>}
        </ul>
      ) : (
        <div className={styles.stack}>
          {insight && (
            <div className={styles.answer}>
              {insight.stale && <p className={styles.note}>Their records changed since this was written — refresh for an up-to-date reading.</p>}
              {insight.summary}
              {insight.cautions.length > 0 && (
                <ul className={styles.list}>
                  {insight.cautions.map((x) => (
                    <li key={x} className={styles.warningText}>
                      {x}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Type</th>
                  <th className={styles.num}>Suggested qty</th>
                  <th className={styles.num}>Suggested price</th>
                  <th className={styles.num}>Est. sales</th>
                  <th className={styles.num}>Est. cost</th>
                  <th className={styles.num}>Exp. gross profit</th>
                  <th className={styles.num}>Exp. margin</th>
                  <th>Why</th>
                </tr>
              </thead>
              <tbody>
                {r.items.map((i) => {
                  const ai = aiByKey.get(i.key);
                  return (
                    <tr key={i.key}>
                      <td>
                        {i.name}
                        {i.availability !== 'active' && (
                          <Badge variant="warning">{i.availability === 'inactive' ? 'Inactive in catalog' : 'Not in catalog'}</Badge>
                        )}
                      </td>
                      <td>{i.kind === 'repeat' ? 'Buy again' : 'Cross-sell'}</td>
                      <td className={styles.num} title={i.quantityBasis}>
                        {i.suggestedQuantity ?? '—'}
                      </td>
                      <td className={styles.num} title={i.priceBasis}>
                        {m(i.suggestedUnitPrice) ?? '—'}
                      </td>
                      <td className={styles.num}>{m(i.estimatedSales) ?? '—'}</td>
                      <td className={styles.num} title={i.costBasis}>
                        {m(i.estimatedCost) ?? <span className={styles.muted}>Cost unavailable</span>}
                      </td>
                      <td className={styles.num}>{m(i.expectedGrossProfit) ?? <span className={styles.muted}>—</span>}</td>
                      <td className={styles.num}>{i.expectedMarginPct === null ? <span className={styles.muted}>Not calculated</span> : `${i.expectedMarginPct}%`}</td>
                      <td style={{ whiteSpace: 'normal', minWidth: 240 }}>
                        {ai ? <strong>#{ai.rank} </strong> : null}
                        {ai?.reason ?? i.reasons.join(' ')}
                        {ai?.talkingPoint && <div className={styles.note}>Say: “{ai.talkingPoint}”</div>}
                        {i.belowMinimumMarkup && <div className={styles.warningText}>Below the customer’s minimum markup.</div>}
                        {i.missing.length > 0 && <div className={styles.note}>{i.missing.join(' ')}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className={styles.grid}>
            <Figure label="Estimated total sales" value={m(r.totals.estimatedSales) ?? '—'} hint={`${r.totals.pricedItems} priced item(s)`} />
            <Figure label="Estimated total cost" value={m(r.totals.estimatedCost) ?? 'Cost unavailable'} />
            <Figure label="Estimated gross profit" value={m(r.totals.expectedGrossProfit) ?? 'Not calculated'} />
            <Figure label="Suggested gross margin" value={r.targetMargin ? `${r.targetMargin.pct}%` : 'Not set'} hint={r.targetMargin?.basis} />
          </div>
          {r.notes.map((n) => (
            <p key={n} className={styles.note}>
              {n}
            </p>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

function AssistantCard({ customerId }: { customerId: string }) {
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<(AssistantAnswer & { question: string }) | null>(null);
  const ask = async (q: string) => {
    const text = q.trim();
    if (text.length < 3) return;
    setAsking(true);
    try {
      const result = await customerGrowthService.ask(customerId, text);
      setAnswer({ ...result, question: text });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setAsking(false);
    }
  };
  return (
    <SectionCard title="Ask about this customer" icon={FiMessageCircle} info="Answered by AI from this customer’s own records only. Each question is a billed AI call.">
      <div className={styles.form}>
        <div className={styles.row}>
          {EXAMPLES.map((e) => (
            <button key={e} type="button" className={styles.viewChip} onClick={() => setQuestion(e)}>
              {e}
            </button>
          ))}
        </div>
        <textarea
          className={styles.textarea}
          style={{ minHeight: 60 }}
          value={question}
          maxLength={500}
          placeholder="e.g. What selling price should I propose?"
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void ask(question);
            }
          }}
        />
        <div className={styles.actionsRow}>
          <Button type="button" size="sm" loading={asking} disabled={question.trim().length < 3} onClick={() => void ask(question)}>
            Ask
          </Button>
        </div>
        {answer && (
          <div className={styles.answer}>
            <p className={styles.note}>Q: {answer.question}</p>
            {answer.answer}
            {!answer.grounded && <p className={styles.warningText}>This answer cites no record — treat it with care.</p>}
            {answer.unavailable.length > 0 && <p className={styles.note}>Not recorded: {answer.unavailable.join('; ')}</p>}
            {answer.evidence.length > 0 && <p className={styles.note}>Based on: {answer.evidence.map((e) => e.label).join(', ')}</p>}
          </div>
        )}
      </div>
    </SectionCard>
  );
}
