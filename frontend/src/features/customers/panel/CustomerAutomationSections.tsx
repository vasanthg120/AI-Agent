import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Badge, Button } from '@/components/ui';
import type { BadgeVariant } from '@/components/ui';
import {
  customerAutomationService,
  type Remittance,
  type RemittanceEvidence,
  type RemittanceStatus,
  type SourceStatus,
} from '@/services/customerAutomationService';
import { customersService } from '@/services/customersService';
import { useAuthStore } from '@/stores/authStore';
import { hasRole } from '@/utils/roles';
import { extractErrorMessage } from '@/utils/errors';
import { formatDate, formatMoney } from '../format';
import styles from './customer360.module.css';
import own from './customerAutomation.module.css';

// Customer Intelligence automation on the 360° tab: remittances (with their evidence and verification), where each
// connected source stands, and the follow-up → Tasks automation. Nothing here contacts the customer.

const REMITTANCE_VARIANT: Record<RemittanceStatus, BadgeVariant> = {
  received: 'warning',
  awaiting_verification: 'info',
  verified: 'accent',
  rejected: 'danger',
  paid: 'success',
};
const SOURCE_VARIANT: Record<SourceStatus['status'], BadgeVariant> = {
  ok: 'success',
  error: 'danger',
  needs_reauth: 'danger',
  incomplete_setup: 'warning',
  not_connected: 'neutral',
  never_run: 'neutral',
  disabled: 'neutral',
};
const SOURCE_LABEL: Record<SourceStatus['status'], string> = {
  ok: 'Syncing',
  error: 'Sync error',
  needs_reauth: 'Reconnect needed',
  incomplete_setup: 'Setup incomplete',
  not_connected: 'Not connected',
  never_run: 'Not run yet',
  disabled: 'Off',
};
const MECHANISM_LABEL: Record<SourceStatus['mechanism'], string> = {
  webhook: 'Real time (webhook)',
  webhook_and_polling: 'Real time (webhook) + re-check',
  polling: 'Scheduled sync',
  nightly_polling: 'Nightly sync',
  manual: 'Entered in Haive',
};

function Section({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h4 className={styles.sectionTitle}>
        {title}
        {action && <span className={own.sectionAction}>{action}</span>}
      </h4>
      {children}
    </section>
  );
}

async function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function RemittanceForm({ initial, onSubmit, busy, withNumber }: { initial?: Remittance; onSubmit: (v: { invoiceNumber?: string; amount?: number; paymentDate?: string; reference?: string }) => void; busy: boolean; withNumber?: boolean }) {
  const [invoiceNumber, setInvoiceNumber] = useState(initial?.invoiceNumber ?? initial?.quoteNumber ?? '');
  const [amount, setAmount] = useState(initial?.amount?.toString() ?? '');
  const [paymentDate, setPaymentDate] = useState(initial?.paymentDate ? initial.paymentDate.slice(0, 10) : '');
  const [reference, setReference] = useState(initial?.reference ?? '');
  return (
    <form
      className={own.form}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          ...(withNumber && invoiceNumber.trim() ? { invoiceNumber: invoiceNumber.trim() } : {}),
          ...(amount ? { amount: Number(amount) } : {}),
          ...(paymentDate ? { paymentDate } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        });
      }}
    >
      {withNumber && (
        <label>
          Quotation / invoice number
          <input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} required />
        </label>
      )}
      <label>
        Amount
        <input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>
        Payment date
        <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
      </label>
      <label>
        Remittance / bank reference
        <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={200} />
      </label>
      <Button size="sm" type="submit" loading={busy}>
        Save
      </Button>
    </form>
  );
}

function RemittanceItem({ r, customerId, onChanged }: { r: Remittance; customerId: string; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => onChanged(),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const open = r.status === 'received' || r.status === 'awaiting_verification';
  const download = (e: RemittanceEvidence) =>
    customerAutomationService
      .downloadEvidence(customerId, e)
      .then((blob) => saveBlob(blob, e.name ?? 'remittance'))
      .catch((err) => toast.error(extractErrorMessage(err)));

  return (
    <li className={own.item} data-testid={`remittance-${r.id}`}>
      <div className={own.itemHead}>
        <Badge variant={REMITTANCE_VARIANT[r.status]}>{r.statusLabel}</Badge>
        <strong>{r.quoteNumber ? `Quotation ${r.quoteNumber}` : r.invoiceNumber ? `Invoice ${r.invoiceNumber}` : 'Not linked yet'}</strong>
        <span className={styles.muted}>
          {typeof r.amount === 'number' ? formatMoney(r.amount, r.currency ?? 'AUD') : 'amount not entered'}
          {r.paymentDate && ` · paid ${formatDate(r.paymentDate)}`}
          {r.reference && ` · ref ${r.reference}`}
          {` · from ${r.sourceLabel}`}
        </span>
        {r.countedInPayments ? (
          <Badge variant="success" title="Counted in the paid / outstanding figures.">Counted</Badge>
        ) : (
          <Badge variant="neutral" title="A remittance is a claim until it is verified or a connected payment source shows the money.">Not counted</Badge>
        )}
      </div>
      {r.signals.length > 0 && <p className={styles.muted}>Seen in: {r.signals.map((s) => s.signal).join(' · ')}</p>}
      {r.settlement && (
        <p className={styles.muted}>
          Settlement confirmed {r.settlement.by === 'provider' ? `by ${r.settlement.provider} payment ${r.settlement.paymentId}` : `by ${r.settlement.confirmedByName ?? 'a team member'}${r.settlement.note ? ` — ${r.settlement.note}` : ''}`}
        </p>
      )}
      {r.verifiedBy && r.status !== 'rejected' && (
        <p className={styles.muted}>
          Verified by {r.verifiedBy}
          {r.verifiedAt && ` on ${formatDate(r.verifiedAt)}`}
        </p>
      )}
      {r.rejectionReason && <p className={own.reject}>Rejected: {r.rejectionReason}</p>}
      <div className={own.evidence}>
        <span className={styles.muted}>Evidence:</span>
        {r.evidence.length === 0 && <span className={styles.muted}>none attached</span>}
        {r.evidence.map((e, i) =>
          e.fileId ? (
            <button key={i} type="button" className={own.link} onClick={() => void download(e)}>
              {e.name ?? 'file'}
            </button>
          ) : (
            <span key={i} className={own.chip} title="Provider attachment reference">
              {e.reference}
            </span>
          ),
        )}
      </div>
      {open && r.gaps.length > 0 && (
        <ul className={own.gaps}>
          {r.gaps.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
      )}
      {editing && open && (
        <RemittanceForm
          initial={r}
          busy={run.isPending}
          onSubmit={(v) => run.mutate(() => customerAutomationService.updateRemittance(r.id, v).then(() => setEditing(false)))}
        />
      )}
      <div className={own.actions}>
        {open && (
          <>
            <Button size="sm" variant="ghost" onClick={() => setEditing((v) => !v)}>
              {editing ? 'Close' : 'Enter details'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => fileInput.current?.click()} loading={run.isPending}>
              Attach remittance file
            </Button>
            <input
              ref={fileInput}
              type="file"
              hidden
              accept="image/*,application/pdf"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) run.mutate(async () => customerAutomationService.addEvidence(r.id, { kind: 'customer_file', fileId: (await customersService.uploadFile(customerId, file)).id }));
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const reference = window.prompt('Provider attachment reference (e.g. the Hoops attachment name or link):');
                if (reference?.trim()) run.mutate(() => customerAutomationService.addEvidence(r.id, { kind: 'provider_reference', reference: reference.trim() }));
              }}
            >
              Add provider reference
            </Button>
          </>
        )}
        {r.canVerify && open && (
          <Button size="sm" variant="secondary" disabled={r.gaps.length > 0} title={r.gaps.join(' ')} loading={run.isPending} onClick={() => run.mutate(() => customerAutomationService.act(r.id, 'verify'))}>
            Verify
          </Button>
        )}
        {r.canVerify && r.status === 'verified' && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const note = window.prompt('How was settlement confirmed? (e.g. “seen on the bank statement of 12 Dec”)');
              if (note?.trim()) run.mutate(() => customerAutomationService.act(r.id, 'confirm_settlement', { note: note.trim() }));
            }}
          >
            Confirm settlement
          </Button>
        )}
        {r.canVerify && r.status !== 'rejected' && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const reason = window.prompt('Why is this remittance rejected?');
              if (reason?.trim()) run.mutate(() => customerAutomationService.act(r.id, 'reject', { reason: reason.trim() }));
            }}
          >
            Reject
          </Button>
        )}
        {r.canVerify && r.status === 'rejected' && (
          <Button size="sm" variant="ghost" onClick={() => run.mutate(() => customerAutomationService.act(r.id, 'reopen'))}>
            Reopen
          </Button>
        )}
      </div>
      {r.history.length > 0 && (
        <details className={own.history}>
          <summary>History ({r.history.length})</summary>
          <ul>
            {r.history.map((h, i) => (
              <li key={i}>
                {formatDate(h.at)} · {h.byName ?? 'system'} · {h.action.replace(/_/g, ' ')}
                {h.to ? ` → ${h.to.replace(/_/g, ' ')}` : ''}
                {h.note ? ` — ${h.note}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

export function RemittancesSection({ customerId }: { customerId: string }) {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const query = useQuery({ queryKey: ['remittances', customerId], queryFn: () => customerAutomationService.remittances({ customerId }), staleTime: 30_000 });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['remittances', customerId] });
    void queryClient.invalidateQueries({ queryKey: ['customer360', customerId] });
  };
  const create = useMutation({
    mutationFn: customerAutomationService.createRemittance,
    onSuccess: () => {
      setAdding(false);
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const items = query.data ?? [];
  return (
    <Section
      title="Remittances"
      action={
        <Button size="sm" variant="ghost" onClick={() => setAdding((v) => !v)}>
          {adding ? 'Cancel' : 'Add remittance'}
        </Button>
      }
    >
      <p className={styles.muted}>A remittance advice is a claim until an authorised person verifies its evidence or a connected payment source (Square, Xero, Zoho Books, MYOB) shows the money. Only then is it counted.</p>
      {adding && <RemittanceForm withNumber busy={create.isPending} onSubmit={(v) => create.mutate(v)} />}
      {query.isLoading ? (
        <p className={styles.muted}>Loading…</p>
      ) : query.isError ? (
        <p className={styles.muted}>Remittances couldn’t be loaded: {extractErrorMessage(query.error)}</p>
      ) : items.length === 0 ? (
        <p className={styles.muted}>No remittances recorded for this customer.</p>
      ) : (
        <ul className={own.list}>
          {items.map((r) => (
            <RemittanceItem key={r.id} r={r} customerId={customerId} onChanged={refresh} />
          ))}
        </ul>
      )}
    </Section>
  );
}

export function ConnectedSourcesSection() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['customer-sync-status'], queryFn: customerAutomationService.syncStatus, staleTime: 60_000 });
  const sync = useMutation({
    // The two syncs return different shapes; nothing below reads the result.
    mutationFn: (key: string): Promise<unknown> => (key === 'gmail' ? customerAutomationService.syncGmail() : customerAutomationService.syncAccounting(key as 'xero' | 'zohobooks' | 'myob')),
    onSuccess: () => {
      toast.success('Sync finished');
      void queryClient.invalidateQueries({ queryKey: ['customer-sync-status'] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const sources = query.data?.sources ?? [];
  return (
    <Section title="Connected sources">
      <p className={styles.muted}>How each system reaches Haive. Only webhook sources update in real time; the others are as fresh as their last sync.</p>
      {query.isError && <p className={styles.muted}>Sync status couldn’t be loaded: {extractErrorMessage(query.error)}</p>}
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Source</th>
            <th>How it syncs</th>
            <th>Last successful sync</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sources.map((s) => (
            <tr key={s.key} data-testid={`source-${s.key}`}>
              <td>{s.label}</td>
              <td title={s.mechanismNote}>{MECHANISM_LABEL[s.mechanism]}</td>
              <td>{s.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString() : '—'}</td>
              <td>
                <Badge variant={SOURCE_VARIANT[s.status]} title={s.message}>
                  {SOURCE_LABEL[s.status]}
                </Badge>
                {s.message && <div className={own.sourceMessage}>{s.message}</div>}
              </td>
              <td>
                {s.connected && (s.kind === 'accounting' || s.key === 'gmail') && (
                  <Button size="sm" variant="ghost" loading={sync.isPending && sync.variables === s.key} onClick={() => sync.mutate(s.key)}>
                    Sync now
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

export function FollowUpAutomationSection({ customerId }: { customerId: string }) {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['followup-automation-settings'], queryFn: customerAutomationService.automationSettings, staleTime: 60_000 });
  const history = useQuery({ queryKey: ['followup-history', customerId], queryFn: () => customerAutomationService.followUpHistory(customerId), staleTime: 30_000 });
  const optOut = useMutation({
    mutationFn: (v: boolean) => customerAutomationService.setOptOut(customerId, v, v ? (window.prompt('Reason (optional):') ?? undefined) : undefined),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['followup-history', customerId] }),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => customerAutomationService.saveAutomationSettings({ enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['followup-automation-settings'] }),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const user = useAuthStore.getState().user;
  const canConfigure = hasRole(user, 'owner') || hasRole(user, 'admin');
  const enabled = settings.data?.enabled ?? false;
  const optedOut = history.data?.optedOut ?? false;
  return (
    <Section title="Follow-up automation">
      <p className={styles.muted}>
        {enabled
          ? 'On: due follow-ups become Tasks for the team (inside working hours), and close by themselves when the customer replies, the quotation is decided or the balance is paid.'
          : 'Off: the plan above is shown but no Tasks are created. An owner or admin can turn it on.'}{' '}
        It never sends emails or messages.
      </p>
      <div className={own.actions}>
        {canConfigure && (
          <Button size="sm" variant="ghost" loading={toggle.isPending} onClick={() => toggle.mutate(!enabled)}>
            {enabled ? 'Turn automation off' : 'Turn automation on'}
          </Button>
        )}
        <Button size="sm" variant="ghost" loading={optOut.isPending} onClick={() => optOut.mutate(!optedOut)}>
          {optedOut ? 'Allow follow-ups for this customer' : 'Opt this customer out'}
        </Button>
        {optedOut && <Badge variant="warning">Opted out{history.data?.optOutReason ? `: ${history.data.optOutReason}` : ''}</Badge>}
      </div>
      {(history.data?.log.length ?? 0) > 0 && (
        <ul className={own.log}>
          {history.data!.log.slice(0, 20).map((l) => (
            <li key={l.id}>
              {formatDate(l.at)} · {l.action.replace(/_/g, ' ')}
              {l.note ? ` — ${l.note}` : ''}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
