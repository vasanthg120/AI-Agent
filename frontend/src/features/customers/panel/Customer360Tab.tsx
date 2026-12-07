import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { getSocket } from '@/api/socketClient';
import { Badge, Button, EmptyState, Skeleton } from '@/components/ui';
import type { BadgeVariant } from '@/components/ui';
import { customer360Service, type Customer360, type PaymentLedgerRow, type PaymentProgress, type Provenance } from '@/services/customer360Service';
import { useAuthStore } from '@/stores/authStore';
import { hasRole } from '@/utils/roles';
import { extractErrorMessage } from '@/utils/errors';
import { formatDate, formatMoney } from '../format';
import styles from './customer360.module.css';
import { ConnectedSourcesSection, FollowUpAutomationSection, RemittancesSection } from './CustomerAutomationSections';

// Customer 360°: one customer, kept up to date by itself. Everything here is recalculated on the server from what the
// connected systems recorded (CRM, mailbox, Square…) — there is no Sync or Refresh button to press. The page refetches
// when a payment lands (the app's socket), when the window regains focus, and every few minutes while open.
// Each figure says whether a system stated it, HaiVE calculated it, or HaiVE inferred it.

const PROVENANCE: Record<Provenance, { label: string; title: string }> = {
  source: { label: 'Source', title: 'Stated by a connected system (CRM, mailbox, payment provider).' },
  calculated: { label: 'Calculated', title: 'Worked out by HaiVE from source figures.' },
  inferred: { label: 'Inferred', title: 'A link or reading HaiVE made that no system states — check before relying on it.' },
};
const PROGRESS_VARIANT: Record<PaymentProgress['status'], BadgeVariant> = {
  nothing_due: 'neutral',
  unpaid: 'warning',
  partially_paid: 'info',
  paid: 'success',
  overpaid: 'accent',
};
const PROGRESS_LABEL: Record<PaymentProgress['status'], string> = {
  nothing_due: 'Nothing due',
  unpaid: 'Unpaid',
  partially_paid: 'Partially Paid',
  paid: 'Paid',
  overpaid: 'Overpaid',
};
const BAND_VARIANT: Record<Customer360['health']['band'], BadgeVariant> = { healthy: 'success', needs_attention: 'warning', at_risk: 'danger', not_enough_data: 'neutral' };
const PLAN_VARIANT = { due: 'danger', scheduled: 'info', suppressed: 'neutral', limit_reached: 'warning' } as const;
const PLAN_LABEL = { due: 'Due', scheduled: 'Scheduled', suppressed: 'Stopped', limit_reached: 'Limit reached' } as const;
const COMM_LABEL = { customer_responded: 'Customer responded', awaiting_customer: 'Awaiting customer', awaiting_us: 'Reply owed by us', no_linked_email: 'No email found' } as const;
const PRIORITY_VARIANT = { high: 'danger', medium: 'warning', low: 'neutral' } as const;

const REFRESH_MS = 3 * 60_000;
const pct = (value: number | null) => (value === null ? '—' : `${value}%`);

function Tag({ kind }: { kind: Provenance }) {
  return (
    <span className={clsx(styles.tag, styles[kind])} title={PROVENANCE[kind].title}>
      {PROVENANCE[kind].label}
    </span>
  );
}

function Section({ title, provenance, children }: { title: string; provenance?: Provenance; children: React.ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h4 className={styles.sectionTitle}>
        {title}
        {provenance && <Tag kind={provenance} />}
      </h4>
      {children}
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className={styles.figure}>
      <span className={styles.figureLabel}>{label}</span>
      <strong className={styles.figureValue}>{value}</strong>
      {hint && <span className={styles.figureHint}>{hint}</span>}
    </div>
  );
}

/** Paid vs outstanding as one bar; an overpayment fills it and says so. */
export function PaymentBar({ progress, currency }: { progress: PaymentProgress; currency: string }) {
  const width = Math.min(100, Math.max(0, progress.paidPct ?? 0));
  return (
    <div className={styles.barWrap}>
      <div
        className={styles.bar}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(width)}
        aria-label={`${pct(progress.paidPct)} paid`}
      >
        <span className={clsx(styles.barFill, progress.status === 'paid' && styles.barDone, progress.status === 'overpaid' && styles.barOver)} style={{ width: `${width}%` }} />
      </div>
      <div className={styles.barLegend}>
        <span>
          {formatMoney(progress.paid, currency)} paid · {pct(progress.paidPct)}
        </span>
        <span>
          {formatMoney(progress.outstanding, currency)} outstanding · {pct(progress.outstandingPct)}
          {progress.overpaidBy > 0 && ` · overpaid by ${formatMoney(progress.overpaidBy, currency)}`}
        </span>
      </div>
    </div>
  );
}

function LedgerRow({ row }: { row: PaymentLedgerRow }) {
  const title = `${row.kind === 'quotation' ? 'Quotation' : 'Invoice'} ${row.number ?? ''}`.trim();
  return (
    <li className={styles.ledgerRow} data-testid={`ledger-${row.kind}-${row.id}`}>
      <div className={styles.ledgerHead}>
        <strong>{title}</strong>
        <span className={styles.ledgerMeta}>
          {formatMoney(row.progress.total, row.currency)}
          {row.related?.number && ` · ${row.related.kind === 'invoice' ? 'invoice' : 'quotation'} ${row.related.number}`}
          {row.dueDate && ` · due ${formatDate(row.dueDate)}`}
        </span>
        <Badge variant={PROGRESS_VARIANT[row.progress.status]}>{PROGRESS_LABEL[row.progress.status]}</Badge>
        {row.overdueDays !== null && <Badge variant="danger">{row.overdueDays} days overdue</Badge>}
        {row.unverified && (
          <Badge variant="warning" title="The CRM says more was paid than any transaction proves.">
            CRM-reported, unverified
          </Badge>
        )}
      </div>
      {row.basis !== 'none' ? (
        <PaymentBar progress={row.progress} currency={row.currency} />
      ) : (
        <p className={styles.muted}>Payments are not recorded for this invoice.</p>
      )}
      {row.transactions.length > 0 && (
        <ul className={styles.txList}>
          {row.transactions.map((t) => (
            <li key={t.id} className={clsx(!t.counted && styles.txSkipped)}>
              {formatDate(t.date)} · {t.source}
              {t.method ? ` · ${t.method}` : ''} · {formatMoney(t.net, row.currency)}
              {t.refunded > 0 && ` (refunded ${formatMoney(t.refunded, row.currency)})`}
              {!t.counted && ' · same money as another record — counted once'}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function Customer360Tab({ customerId }: { customerId: string }) {
  const queryClient = useQueryClient();
  // The remittance, sync-status and follow-up automation endpoints are owner / admin / manager only.
  const user = useAuthStore.getState().user;
  const canManage = hasRole(user, 'owner') || hasRole(user, 'admin') || hasRole(user, 'manager');
  const query = useQuery({
    queryKey: ['customer360', customerId],
    queryFn: () => customer360Service.get(customerId),
    staleTime: 30_000,
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
  });

  // A payment landing (Square webhook or the reconciliation) refreshes this customer without anyone pressing anything.
  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    if (!socket.connected) socket.connect();
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ['customer360', customerId] });
    socket.on('gateway-payment-updated', refresh);
    return () => {
      socket.off('gateway-payment-updated', refresh);
    };
  }, [queryClient, customerId]);

  const decide = useMutation({
    mutationFn: ({ key, decision }: { key: string; decision: 'accepted' | 'dismissed' }) => customer360Service.decide(customerId, key, decision),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['customer360', customerId] }),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  if (query.isLoading) return <Skeleton height={320} />;
  if (query.isError || !query.data)
    return <EmptyState title="Customer 360° couldn’t be loaded" description={query.error ? extractErrorMessage(query.error) : undefined} compact />;

  const d = query.data;
  const currency = d.paymentIntelligence.currency || d.business.currency;
  const pay = d.paymentIntelligence;
  const comm = d.communication;
  const upcoming = d.followUpPlan.filter((f) => f.status === 'due' || f.status === 'scheduled');

  return (
    <div className={styles.root}>
      <p className={styles.updated}>
        Updated automatically · last calculated {new Date(d.generatedAt).toLocaleTimeString()}
        {query.isFetching && ' · updating…'}
      </p>

      {/* A. Overview */}
      <Section title="Overview">
        <div className={styles.badges}>
          <Badge variant="accent">{d.lifecycle.stage}</Badge>
          {d.relationship.badges.map((b) => (
            <Badge key={b.key} variant={b.tone} title={b.reasons.join(' ')}>
              {b.label}
            </Badge>
          ))}
        </div>
        <div className={styles.figures}>
          <Figure label="Health score" value={d.health.score === null ? '—' : String(d.health.score)} hint={d.health.bandLabel} />
          <Figure label="Lifetime revenue" value={formatMoney(d.revenue.lifetimeRevenue, currency)} hint={`${d.revenue.completedOrders} orders`} />
          <Figure label="Quotations" value={String(d.quotations.length)} hint={`${d.revenue.openQuotes} open`} />
          <Figure label="Total invoiced" value={pay.tracked ? formatMoney(pay.totals.total, currency) : '—'} />
          <Figure label="Total paid" value={pay.tracked ? formatMoney(pay.totals.paid, currency) : '—'} hint={pay.tracked ? `${pct(pay.totals.paidPct)} paid` : 'Not recorded'} />
          <Figure label="Outstanding" value={pay.tracked ? formatMoney(pay.totals.outstanding, currency) : '—'} hint={pay.totals.overdue > 0 ? `${formatMoney(pay.totals.overdue, currency)} overdue` : undefined} />
          <Figure label="Upcoming follow-ups" value={String(upcoming.length)} hint={upcoming[0]?.dueAt ? `next ${formatDate(upcoming[0].dueAt)}` : undefined} />
        </div>
      </Section>

      {/* Health, and why it moved */}
      <Section title="Health" provenance="calculated">
        <div className={styles.badges}>
          <Badge variant={BAND_VARIANT[d.health.band]}>{d.health.bandLabel}</Badge>
        </div>
        <p className={styles.muted}>{d.health.explanation}</p>
        <ul className={styles.parts}>
          {d.health.parts.map((p) => (
            <li key={p.key}>
              <span>{p.label}</span>
              <strong>{p.score === null ? 'No data' : p.score}</strong>
              <span className={styles.muted}>{p.reason}</span>
            </li>
          ))}
        </ul>
        {d.healthChange && (
          <div className={styles.change} data-testid="health-change">
            Since {d.healthChange.sinceDay}: {d.healthChange.from ?? '—'} → {d.healthChange.to ?? '—'}
            <ul>
              {d.healthChange.changes.map((c) => (
                <li key={c.key}>
                  {c.label}: {c.from ?? 'no data'} → {c.to ?? 'no data'} — {c.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      {/* D. Payment intelligence */}
      <Section title="Payments" provenance="calculated">
        {!pay.tracked ? (
          <p className={styles.muted}>No payment is recorded for this business, so nothing is shown as unpaid.</p>
        ) : (
          <>
            <div className={styles.badges}>
              <Badge variant={PROGRESS_VARIANT[pay.totals.status]}>{PROGRESS_LABEL[pay.totals.status]}</Badge>
              {pay.maxOverdueDays !== null && <Badge variant="danger">Up to {pay.maxOverdueDays} days overdue</Badge>}
            </div>
            <PaymentBar progress={pay.totals} currency={currency} />
            {pay.quotations.length + pay.invoices.length > 0 ? (
              <ul className={styles.ledger}>
                {pay.quotations.map((r) => (
                  <LedgerRow key={`q-${r.id}`} row={r} />
                ))}
                {pay.invoices.map((r) => (
                  <LedgerRow key={`i-${r.id}`} row={r} />
                ))}
              </ul>
            ) : (
              <p className={styles.muted}>Nothing invoiced or accepted yet.</p>
            )}
          </>
        )}
      </Section>

      {canManage && <RemittancesSection customerId={customerId} />}

      {/* C. Quotation intelligence */}
      <Section title="Quotations">
        {d.quotations.length === 0 ? (
          <p className={styles.muted}>No quotation yet.</p>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Quotation</th>
                <th>Amount</th>
                <th>
                  Status <Tag kind="source" />
                </th>
                <th>
                  Emails <Tag kind="inferred" />
                </th>
                <th>Customer response</th>
              </tr>
            </thead>
            <tbody>
              {d.quotations.map((q) => {
                const c = comm.quotations.find((x) => x.quotationId === q.id);
                return (
                  <tr key={q.id}>
                    <td>
                      {q.number ?? q.name ?? 'Quotation'}
                      {q.date && <div className={styles.muted}>{formatDate(q.date)}</div>}
                    </td>
                    <td>{formatMoney(q.amount, currency)}</td>
                    <td>{q.stateLabel}</td>
                    <td>{c && c.status !== 'no_linked_email' ? `${c.initialEmails} sent · ${c.followUpsSent} follow-up${c.followUpsSent === 1 ? '' : 's'}` : '—'}</td>
                    <td>
                      {c ? COMM_LABEL[c.status] : '—'}
                      {c?.repliedAfterFollowUps ? <div className={styles.muted}>after {c.repliedAfterFollowUps} follow-up(s)</div> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>

      {/* B. Communication intelligence */}
      <Section title="Communication" provenance="source">
        <div className={styles.figures}>
          <Figure label="Emails received" value={String(comm.received)} />
          <Figure label="Emails sent" value={String(comm.sent)} />
          <Figure label="Follow-ups sent" value={String(comm.followUpsSent)} hint={`${comm.unansweredFollowUps} unanswered`} />
          <Figure label="Customer replies" value={String(comm.customerReplies)} hint={comm.avgCustomerResponseHours !== null ? `avg ${comm.avgCustomerResponseHours} h to reply` : undefined} />
          <Figure label="Replies we owe" value={String(comm.pendingOurReplies)} />
          <Figure label="Last response" value={comm.daysSinceLastResponse === null ? '—' : `${comm.daysSinceLastResponse} days ago`} />
          <Figure label="Calls" value={String(d.calls.stats.total)} hint={`${d.calls.stats.missed} missed`} />
        </div>
        <p className={styles.muted}>{comm.delivery.note}</p>
      </Section>

      {/* Follow-up plan */}
      <Section title="Follow-up plan" provenance="calculated">
        <p className={styles.muted}>Worked out from the emails really sent and received. Nothing is sent automatically.</p>
        {d.followUpPlan.length === 0 ? (
          <p className={styles.muted}>Nothing to follow up.</p>
        ) : (
          <ul className={styles.list}>
            {d.followUpPlan.map((f) => (
              <li key={f.key} className={styles.listRow}>
                <Badge variant={PLAN_VARIANT[f.status]}>{PLAN_LABEL[f.status]}</Badge>
                <strong>{f.label}</strong>
                {f.dueAt && <span className={styles.muted}>{formatDate(f.dueAt)}</span>}
                <span className={styles.muted}>
                  {f.attempts}/{f.maxAttempts} sent
                </span>
                <Tag kind={f.provenance} />
                <span className={styles.reason}>{f.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {canManage && <FollowUpAutomationSection customerId={customerId} />}

      {/* Lifecycle */}
      <Section title="Lifecycle">
        <ol className={styles.steps}>
          {d.lifecycle.steps.map((s) => (
            <li key={s.key} className={clsx(styles.step, styles[`step_${s.state}`])}>
              <strong>{s.label}</strong>
              {s.at && <span className={styles.muted}> · {formatDate(s.at)}</span>}
              <Tag kind={s.provenance} />
              <div className={styles.muted}>{s.detail}</div>
            </li>
          ))}
        </ol>
      </Section>

      {/* H. Next best actions */}
      <Section title="Next best actions">
        {d.actions.length === 0 ? (
          <p className={styles.muted}>Nothing needs doing right now.</p>
        ) : (
          <ul className={styles.list}>
            {d.actions.map((a) => (
              <li key={a.key} className={styles.action}>
                <div className={styles.listRow}>
                  <Badge variant={PRIORITY_VARIANT[a.priority]}>{a.priority}</Badge>
                  <strong>{a.action}</strong>
                  <span className={styles.muted}>by {a.deadline}</span>
                  <Tag kind={a.source === 'ai' ? 'inferred' : 'calculated'} />
                  {a.status !== 'open' && <Badge variant="success">{a.status === 'follow_up' ? 'Follow-up created' : 'Accepted'}</Badge>}
                </div>
                <div className={styles.reason}>
                  {a.reason} {a.outcome}
                  {a.evidence.length > 0 && <span className={styles.muted}> Evidence: {a.evidence.map((e) => e.label).join(', ')}.</span>}
                </div>
                {a.status === 'open' && (
                  <div className={styles.actionButtons}>
                    <Button size="sm" variant="secondary" loading={decide.isPending} onClick={() => decide.mutate({ key: a.key, decision: 'accepted' })}>
                      Accept
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => decide.mutate({ key: a.key, decision: 'dismissed' })}>
                      Dismiss
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* F. AI analysis (kept from the existing report; written only when someone asks) */}
      {d.report?.summary && (
        <Section title="AI customer analysis" provenance="inferred">
          <p>{d.report.summary}</p>
          <p className={styles.muted}>
            Written {formatDate(d.report.generatedAt)}
            {d.report.stale && ' · the records have changed since — it may be out of date'}
          </p>
        </Section>
      )}

      {/* G. Activity timeline */}
      <Section title="Activity timeline" provenance="source">
        {d.timeline.length === 0 ? (
          <p className={styles.muted}>Nothing recorded yet.</p>
        ) : (
          <ol className={styles.timeline}>
            {d.timeline.slice(0, 60).map((e, i) => (
              <li key={`${e.at}-${i}`} className={clsx(e.attention && styles.attention)}>
                <span className={styles.muted}>{formatDate(e.at)}</span>
                <span className={styles.kind}>{e.group.replace('_', ' ')}</span>
                <strong>{e.title}</strong>
                {e.amount ? <span>{formatMoney(e.amount, currency)}</span> : null}
                {e.detail && <span className={styles.muted}>{e.detail}</span>}
              </li>
            ))}
          </ol>
        )}
      </Section>

      {canManage && <ConnectedSourcesSection />}

      {d.gaps.length > 0 && (
        <Section title="Unresolved / missing information">
          <ul className={styles.gaps}>
            {d.gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
