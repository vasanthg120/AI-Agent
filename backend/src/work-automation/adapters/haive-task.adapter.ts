import { Injectable } from '@nestjs/common';
import { SourceTask, TaskPriority } from '../task-types';
import { CollectContext, CollectResult, MAX_SOURCE_ROWS, RecordReader, SourceConnection, TaskSourceAdapter } from './task-source-adapter';

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSED_LOOKBACK_DAYS = 3;

const PRIORITY: Record<string, TaskPriority> = { urgent: 'urgent', high: 'high', normal: 'medium', medium: 'medium', low: 'low' };

/**
 * Haive CRM's own task system (customer_tasks): tasks a manager gave the
 * employee, tasks on a customer, job or deal, follow-up plans and deal-AI
 * actions. The assignee is the task's own assigneeId (set by Haive, never a
 * name match). Read-only here: the To-Do never writes back to these tasks.
 *
 * Completion evidence: a task closed by the system (follow-up automation saw the
 * follow-up happen) or by someone other than the assignee counts as verified. A
 * task the assignee ticked off themself is NOT proof of completion — it reads
 * "Unable to verify" with that explanation, so a self-declared status change can
 * never complete To-Do work.
 */
@Injectable()
export class HaiveTaskAdapter implements TaskSourceAdapter {
  readonly id = 'haive_tasks';
  readonly label = 'Haive CRM tasks';
  readonly sourceTypes = ['haive_task'] as const;
  readonly description = 'Tasks given to the employee in Haive — by their manager, on a customer, job or deal, or by the follow-up automation. Completion is accepted only when the system or someone other than the employee closed the task.';

  constructor(private reader: RecordReader) {}

  async connection(): Promise<SourceConnection> {
    // Built into Haive: always available to every employee.
    return { state: 'connected', platforms: ['haive'] };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const closedSince = new Date(ctx.now.getTime() - CLOSED_LOOKBACK_DAYS * DAY_MS);
    const assignee = ctx.userId ? ctx.userId : { $exists: true, $nin: [null, ''] };
    const rows = await this.reader.find(
      'customer_tasks',
      { organizationId: ctx.organizationId, assigneeId: assignee, $or: [{ status: 'open' }, { status: 'done', completedAt: { $gte: closedSince } }] },
      { limit: MAX_SOURCE_ROWS, sort: { createdAt: -1 } },
    );
    const complete = rows.length < MAX_SOURCE_ROWS;
    const tasks: SourceTask[] = [];
    for (const t of rows) {
      const assignedTo = String(t.assigneeId ?? '');
      if (!assignedTo) continue;
      const due = t.dueDate ? new Date(t.dueDate) : undefined;
      const common = {
        sourcePlatform: 'haive',
        sourceType: 'haive_task',
        sourceRecordId: String(t._id),
        assignedTo,
        title: String(t.title ?? 'Task'),
        description: [t.note, t.createdByName && t.createdBy !== assignedTo ? `Given by ${t.createdByName}` : '', t.customerName ? `Customer: ${t.customerName}` : '']
          .filter(Boolean)
          .join(' · ') || undefined,
        priority: PRIORITY[String(t.priority ?? '').toLowerCase()] ?? 'medium',
        dueDate: due && !Number.isNaN(due.getTime()) ? due : undefined,
        sourceUrl: Array.isArray(t.customerKeys) && t.customerKeys.length ? '/customers' : undefined,
        sourceUpdatedAt: t.completedAt ? new Date(t.completedAt) : t.startedAt ? new Date(t.startedAt) : t.createdAt ? new Date(t.createdAt) : undefined,
      };
      if (t.status === 'open') {
        tasks.push({ ...common, sourceStatus: t.startedAt ? 'in_progress' : 'open', state: 'open', workState: t.startedAt ? 'in_progress' : 'pending' });
        continue;
      }
      // status === 'done'
      const closedBy = t.completedBy ? String(t.completedBy) : '';
      const at = new Date(t.completedAt ?? ctx.now);
      if (closedBy && closedBy !== assignedTo) {
        const automated = !/^[0-9a-f]{24}$/i.test(closedBy);
        const reason = t.automation?.closedReason ? `: ${String(t.automation.closedReason)}` : '';
        tasks.push({
          ...common,
          sourceStatus: 'done',
          state: 'closed',
          closure: {
            kind: 'completed',
            evidence: {
              type: 'source_status',
              detail: automated ? `Closed by Haive automation${reason}.` : 'Closed in Haive by someone other than the assignee.',
              at,
              sourceRef: String(t._id),
              ...(automated ? {} : { verifiedBy: closedBy }),
            },
          },
        });
      } else {
        // Self-declared: kept open, read as "Unable to verify" until the look-back window passes.
        tasks.push({ ...common, sourceStatus: 'done_by_assignee', state: 'open', unverifiable: 'Marked done in Haive by the assignee; there is no independent evidence that it was completed.' });
      }
    }
    return { tasks, complete, unresolved: 0 };
  }
}
