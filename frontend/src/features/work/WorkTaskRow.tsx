import clsx from 'clsx';
import { Badge } from '@/components/ui';
import type { WorkTask } from '@/services/workAutomationService';
import { ReasonButton } from './ReasonButton';
import { canGiveReason, dueLabel, evidenceLabel, platformLabel, PRIORITY_VARIANT, STATUS_LABEL, STATUS_VARIANT } from './workUtils';
import styles from './Work.module.css';

interface Props {
  task: WorkTask;
  /** The signed-in person; only the assignee may add a reason for unfinished work. */
  viewerId: string;
  /** Called after a reason was saved, so the list can show it. */
  onReasonSaved?: () => void;
}

const fmtTime = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

/**
 * One automatically collected task: what it is, where it came from, its
 * system-determined status, and what proves it (or why it can't be verified).
 * Nothing here changes the task. The assignee may only add a reason for
 * unfinished or blocked work, which is stored separately.
 */
export function WorkTaskRow({ task, viewerId, onReasonSaved }: Props) {
  const external = task.sourceUrl?.startsWith('http');
  const mine = task.assignedTo === viewerId;

  return (
    <div className={clsx(styles.row, task.effectiveStatus === 'overdue' && styles.rowOverdue)} data-testid="work-task-row">
      <div className={styles.rowMain}>
        <span className={styles.title}>{task.title}</span>
        <div className={styles.meta}>
          <Badge variant={STATUS_VARIANT[task.effectiveStatus]}>{STATUS_LABEL[task.effectiveStatus]}</Badge>
          <Badge variant={PRIORITY_VARIANT[task.priority]}>{task.priority}</Badge>
          <span>{platformLabel(task.sourcePlatform)}</span>
          {task.dueDate && <span>{dueLabel(task.dueDate)}</span>}
          {task.assignedDate && <span>Assigned {task.assignedDate}</span>}
          {task.lastVerifiedAt && task.effectiveStatus !== 'unable_to_verify' && <span title="When the source last confirmed this task">Verified {fmtTime(task.lastVerifiedAt)}</span>}
          {task.sourceUrl && (
            <a className={styles.link} href={task.sourceUrl} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})} title="Open the source record">
              Open source
            </a>
          )}
        </div>
        {task.description && <span className={styles.evidence}>{task.description}</span>}
        {task.status === 'completed' && task.completionEvidence && (
          <span className={styles.evidence} data-testid="task-evidence">
            {evidenceLabel(task.completionEvidence.type)}: {task.completionEvidence.detail}
          </span>
        )}
        {task.effectiveStatus === 'unable_to_verify' && task.verificationNote && (
          <span className={styles.evidence} data-testid="task-unverifiable">
            Can’t be verified: {task.verificationNote}
          </span>
        )}
        {task.reason && (
          <span className={styles.evidence} data-testid="task-reason">
            {mine ? 'Your reason' : 'Employee’s reason'} ({task.reason.date}): {task.reason.reason}
          </span>
        )}
      </div>
      {canGiveReason(task, viewerId) && (
        <div className={styles.actions}>
          <ReasonButton taskId={task.id} taskTitle={task.title} sourcePlatform={task.sourcePlatform} hasReason={!!task.reason} onSaved={onReasonSaved} />
        </div>
      )}
    </div>
  );
}
