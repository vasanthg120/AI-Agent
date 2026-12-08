import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button, Modal } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { workAutomationService } from '@/services/workAutomationService';
import { platformLabel } from './workUtils';
import styles from './Work.module.css';

interface Props {
  taskId: string;
  taskTitle: string;
  sourcePlatform: string;
  hasReason: boolean;
  onSaved?: () => void;
}

/**
 * The single employee input of the automatic To-Do / EOD: a reason for
 * unfinished or blocked work. Saving it never changes the task's status,
 * evidence or the source record (the server enforces this too).
 */
export function ReasonButton({ taskId, taskTitle, sourcePlatform, hasReason, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');

  const mutation = useMutation({
    mutationFn: (text: string) => workAutomationService.submitReason(taskId, text),
    onSuccess: () => {
      setOpen(false);
      setReason('');
      toast.success('Reason saved. The task status is still decided by its source.');
      onSaved?.();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        {hasReason ? 'Update reason' : 'Add reason'}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Why isn’t this finished?" description={taskTitle} maxWidth={460}>
        <p className={styles.meta}>
          This only records your explanation for your manager and the EOD report. It does not change the task’s status or anything in {platformLabel(sourcePlatform)}.
        </p>
        <textarea
          className={styles.noteInput}
          aria-label="Reason"
          placeholder="e.g. Customer did not answer the call."
          maxLength={1000}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <div className={styles.modalActions}>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={reason.trim().length < 3} loading={mutation.isPending} onClick={() => mutation.mutate(reason.trim())}>
            Save reason
          </Button>
        </div>
      </Modal>
    </>
  );
}
