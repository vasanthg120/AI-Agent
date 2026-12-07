import { useState } from 'react';
import type { ReactElement } from 'react';
import dayjs from 'dayjs';
import toast from 'react-hot-toast';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Modal } from '@/components/ui';
import type { DropdownItem } from '@/components/ui';
import { customersService } from '@/services/customersService';
import { customerGrowthService, type FollowUp, type FollowUpAction } from '@/services/customerGrowthService';
import { extractErrorMessage } from '@/utils/errors';
import styles from './growth.module.css';

type Dialog = 'mark_contacted' | 'add_note' | 'schedule' | 'assign' | 'mark_lost' | 'close' | 'reopen' | null;

const TITLES: Record<Exclude<Dialog, null>, string> = {
  mark_contacted: 'Mark as contacted',
  add_note: 'Add a follow-up note',
  schedule: 'Schedule the next follow-up',
  assign: 'Assign a salesperson',
  mark_lost: 'Mark the opportunity as lost',
  close: 'Close the opportunity',
  reopen: 'Reopen the opportunity',
};

/** Every follow-up change goes through here: the Follow-ups board and the customer panel share it. */
export function useFollowUpActions({
  canEdit,
  onOpenCustomer,
}: {
  canEdit: boolean;
  /** "View previous orders" / "Create quotation" open the customer's Intelligence tab. */
  onOpenCustomer?: (customerId: string) => void;
}): { menu: (followUp: FollowUp) => DropdownItem[]; dialog: ReactElement | null } {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [followUp, setFollowUp] = useState<FollowUp | null>(null);
  const [note, setNote] = useState('');
  const [date, setDate] = useState(dayjs().add(3, 'day').format('YYYY-MM-DD'));
  const [assignee, setAssignee] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const reps = useQuery({ queryKey: ['customers', 'reps'], queryFn: () => customersService.listReps(), enabled: dialog === 'assign' });

  const open = (target: FollowUp, d: Exclude<Dialog, null>) => {
    setFollowUp(target);
    setNote('');
    setReason('');
    setAssignee(target.assignedUserId ?? '');
    setDate(target.nextFollowUpOn ?? dayjs().add(3, 'day').format('YYYY-MM-DD'));
    setDialog(d);
  };
  const closeDialog = () => setDialog(null);

  const submit = async () => {
    if (!followUp || !dialog) return;
    const body: Parameters<typeof customerGrowthService.updateFollowUp>[1] = { action: dialog as FollowUpAction };
    if (note.trim()) body.note = note.trim();
    if (dialog === 'schedule' || (dialog === 'mark_contacted' && date)) body.nextFollowUpOn = date;
    if (dialog === 'assign') body.assigneeId = assignee || undefined;
    if (dialog === 'mark_lost') body.lostReason = reason.trim();
    setSaving(true);
    try {
      await customerGrowthService.updateFollowUp(followUp.id, body);
      toast.success('Follow-up updated.');
      setDialog(null);
      void queryClient.invalidateQueries({ queryKey: ['customer-growth'] });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setSaving(false);
    }
  };

  const menu = (target: FollowUp): DropdownItem[] => {
    const followUp = target;
    const isOpen = ['not_contacted', 'contacted', 'quotation_sent'].includes(followUp.status);
    const o = (d: Exclude<Dialog, null>) => () => open(followUp, d);
    return [
        ...(onOpenCustomer
          ? [
              { id: 'orders', label: 'View previous orders', onSelect: () => onOpenCustomer(followUp.customerId) },
              ...(canEdit && isOpen ? [{ id: 'quote', label: 'Create quotation', onSelect: () => onOpenCustomer(followUp.customerId) }] : []),
            ]
          : []),
        ...(canEdit
          ? [
              ...(followUp.status === 'not_contacted' ? [{ id: 'contacted', label: 'Mark as contacted', separatorBefore: !!onOpenCustomer, onSelect: o('mark_contacted') }] : []),
              { id: 'note', label: 'Add note', onSelect: o('add_note') },
              ...(isOpen
                ? [
                    { id: 'schedule', label: 'Schedule follow-up', onSelect: o('schedule') },
                    { id: 'assign', label: followUp.assignedUserId ? 'Reassign salesperson' : 'Assign salesperson', onSelect: o('assign') },
                    { id: 'close', label: 'Close opportunity', separatorBefore: true, onSelect: o('close') },
                    { id: 'lost', label: 'Mark as lost…', danger: true, onSelect: o('mark_lost') },
                  ]
                : []),
              ...(followUp.status === 'lost' || followUp.status === 'closed' ? [{ id: 'reopen', label: 'Reopen', onSelect: o('reopen') }] : []),
            ]
          : []),
    ];
  };

  const element =
    dialog && followUp ? (
      <Modal open onClose={closeDialog} title={TITLES[dialog]} description={followUp.customerName} maxWidth={480}>
        <div className={styles.form}>
          {(dialog === 'schedule' || dialog === 'mark_contacted') && (
            <label className={styles.field}>
              {dialog === 'schedule' ? 'Next follow-up' : 'Next follow-up (optional)'}
              <input type="date" className={styles.dateInput} value={date} min={dayjs().format('YYYY-MM-DD')} onChange={(e) => setDate(e.target.value)} />
            </label>
          )}
          {dialog === 'assign' && (
            <label className={styles.field}>
              Salesperson
              <select className={styles.select} value={assignee} onChange={(e) => setAssignee(e.target.value)} disabled={reps.isLoading}>
                <option value="">Nobody</option>
                {(reps.data ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {dialog === 'mark_lost' && (
            <label className={styles.field}>
              Why was it lost? (required)
              <input className={styles.dateInput} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Moved to another supplier" />
            </label>
          )}
          {dialog !== 'assign' && (
            <label className={styles.field}>
              {dialog === 'add_note' ? 'Note' : 'Note (optional)'}
              <textarea className={styles.textarea} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
            </label>
          )}
          <div className={styles.actionsRow}>
            <Button type="button" variant="ghost" onClick={closeDialog}>
              Cancel
            </Button>
            <Button
              type="button"
              variant={dialog === 'mark_lost' ? 'danger' : 'primary'}
              loading={saving}
              disabled={(dialog === 'add_note' && !note.trim()) || (dialog === 'mark_lost' && !reason.trim()) || (dialog === 'schedule' && !date)}
              onClick={() => void submit()}
            >
              Save
            </Button>
          </div>
        </div>
      </Modal>
    ) : null;

  return { menu, dialog: element };
}
