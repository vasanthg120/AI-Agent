import { EffectiveTaskStatus, TaskStatus, VerificationState } from './task-types';

// Statuses in which a task is still open work (can become overdue).
const OPEN: ReadonlySet<TaskStatus> = new Set(['pending', 'in_progress', 'blocked', 'awaiting_verification']);

export function isOpenStatus(status: TaskStatus): boolean {
  return OPEN.has(status);
}

/**
 * The status a person sees. Every input is system-owned (source state, source
 * evidence, the last synchronization), so nobody can move it by hand:
 *  - completed: the source proved it;
 *  - unable_to_verify: open work whose source could not be read on the last sync
 *    (disconnected, expired credentials, failing CRM sync) or cannot prove the
 *    outcome (e.g. meeting attendance) — shown instead of guessing;
 *  - overdue: open work past its due date;
 *  - otherwise the source's own state (pending / in progress / blocked).
 * Derived on every read, never stored.
 */
export function effectiveStatus(task: { status: TaskStatus; dueDate?: Date | null; verification?: VerificationState | null }, now: Date): EffectiveTaskStatus {
  if (task.status === 'completed') return 'completed';
  if (task.verification === 'unavailable') return 'unable_to_verify';
  if (task.dueDate && isOpenStatus(task.status) && task.dueDate.getTime() < now.getTime()) return 'overdue';
  // A legacy row of the retired manual-verification flow reads as plain pending until the next sync resets it.
  if (task.status === 'awaiting_verification') return 'pending';
  return task.status;
}
