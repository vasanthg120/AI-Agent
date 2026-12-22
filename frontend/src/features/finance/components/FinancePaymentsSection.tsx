import { useRef, useState } from 'react';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { Badge, Button, Input } from '@/components/ui';
import {
  PAYMENT_METHODS,
  financeDocumentsService,
  type FinanceDocument,
  type FinancePayment,
  type RecordPaymentPayload,
} from '@/services/financeDocumentsService';
import { formatAmountIn } from '@/utils/currency';
import { extractErrorMessage } from '@/utils/errors';
import financeStyles from '../finance.module.css';
import styles from './FinanceDocumentReviewModal.module.css';

const KIND_LABEL = { payment: 'Payment', credit: 'Vendor credit', reversal: 'Reversal' } as const;
const newKey = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// What has been paid on a document, what is still owed, and writing down a
// payment or a vendor's credit. It is a record only: no money moves. A mistake
// is taken back with a reversal, so the history always adds up.
export function FinancePaymentsSection({ document, onSaved }: { document: FinanceDocument; onSaved: (doc: FinanceDocument) => void }) {
  const [kind, setKind] = useState<'payment' | 'credit' | null>(null);
  const [amount, setAmount] = useState('');
  const [paidOn, setPaidOn] = useState('');
  const [method, setMethod] = useState('');
  const [reference, setReference] = useState('');
  const [saving, setSaving] = useState(false);
  // One key per entry being written: a second click, or a retry after a lost answer, records nothing twice.
  const key = useRef<string>(newKey());

  const money = (value: number) => formatAmountIn(value, document.currency);
  const status = document.effectiveStatus ?? document.paymentStatus;
  const outstanding = document.outstandingAmount ?? 0;
  const payments = document.payments ?? [];
  const reversed = new Set(payments.map((p) => p.reversesPaymentId).filter(Boolean));
  const canRecord = document.documentKind !== 'credit_note' && status !== 'cancelled' && outstanding > 0 && !document.possibleDuplicate;

  const record = async (payload: Omit<RecordPaymentPayload, 'idempotencyKey'>) => {
    setSaving(true);
    try {
      const saved = await financeDocumentsService.recordPayment(document._id, { ...payload, idempotencyKey: key.current });
      key.current = newKey();
      setKind(null);
      setAmount('');
      setReference('');
      toast.success(`${KIND_LABEL[payload.kind]} recorded`);
      onSaved(saved);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const open = (next: 'payment' | 'credit') => {
    key.current = newKey();
    setKind(next);
    setAmount(next === 'payment' ? String(outstanding) : '');
  };

  const reverse = (p: FinancePayment) => {
    if (!window.confirm(`Take back this ${KIND_LABEL[p.kind].toLowerCase()} of ${money(p.amount)}? Both entries stay in the history.`)) return;
    key.current = `reverse-${p._id}`;
    void record({ kind: 'reversal', reversesPaymentId: p._id });
  };

  return (
    <>
      <span className={financeStyles.reviewSectionTitle}>Payments</span>
      <div className={styles.balance}>
        <span>
          Paid <strong>{money(document.paidAmount ?? 0)}</strong>
        </span>
        {!!document.amountCredited && (
          <span>
            Credited <strong>{money(document.amountCredited)}</strong>
          </span>
        )}
        <span>
          Still to pay <strong>{money(outstanding)}</strong>
        </span>
        {status === 'overdue' && <Badge variant="danger">Overdue</Badge>}
        {document.paidAmountUnknown && <Badge variant="warning">Part paid, amount not recorded</Badge>}
      </div>

      {payments.map((p) => (
        <div key={p._id} className={styles.payment}>
          <span className={clsx(reversed.has(p._id) && styles.paymentReversed)}>
            {KIND_LABEL[p.kind]} {money(p.amount)} · {p.paidOn}
            {p.reference ? ` · ${p.reference}` : ''}
          </span>
          {p.kind !== 'reversal' && !reversed.has(p._id) && (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => reverse(p)}>
              Reverse
            </Button>
          )}
        </div>
      ))}

      {canRecord && !kind && (
        <div className={styles.footerActions}>
          <Button type="button" variant="secondary" size="sm" onClick={() => open('payment')}>
            Record a payment
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => open('credit')}>
            Record a vendor credit
          </Button>
        </div>
      )}

      {kind && (
        <div className={styles.quoteLinkBox}>
          <div className={styles.row}>
            <Input label={`${KIND_LABEL[kind]} amount (${document.currency})`} type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <Input label="Date (today if empty)" type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          </div>
          <div className={styles.row}>
            <Input label="Reference" placeholder="e.g. bank reference" maxLength={120} value={reference} onChange={(e) => setReference(e.target.value)} />
            {kind === 'payment' && (
              <label className={styles.label}>
                Paid by
                <select className={styles.select} value={method} onChange={(e) => setMethod(e.target.value)}>
                  <option value="">— Not set —</option>
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {m.replace('_', ' ')}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className={styles.footerActions}>
            <Button
              type="button"
              size="sm"
              loading={saving}
              disabled={!(Number(amount) > 0)}
              onClick={() =>
                void record({
                  kind,
                  amount: Number(amount),
                  paidOn: paidOn || undefined,
                  method: kind === 'payment' ? method || undefined : undefined,
                  reference: reference.trim() || undefined,
                })
              }
            >
              Save {KIND_LABEL[kind].toLowerCase()}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setKind(null)}>
              Cancel
            </Button>
          </div>
          <span className={financeStyles.coverageNote}>This only writes it down. HaiVE does not send any money.</span>
        </div>
      )}
    </>
  );
}
