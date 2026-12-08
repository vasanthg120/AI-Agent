import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { businessDayOf } from '../common/business-day';
import { AutomationConfigService } from './automation-config.service';
import { WorkTaskEvent, WorkTaskEventDocument } from './schemas/work-task-event.schema';
import { WorkTaskReason, WorkTaskReasonDocument } from './schemas/work-task-reason.schema';
import { WorkTask, WorkTaskDocument } from './schemas/work-task.schema';
import { effectiveStatus } from './task-lifecycle';

export interface ReasonRow {
  id: string;
  taskId: string;
  userId: string;
  date: string;
  reason: string;
  statusAtSubmission?: string;
  at: Date;
}

const toRow = (r: WorkTaskReasonDocument): ReasonRow => ({
  id: r._id.toString(),
  taskId: r.taskId,
  userId: r.userId,
  date: r.date,
  reason: r.reason,
  statusAtSubmission: r.statusAtSubmission,
  at: r.createdAt,
});

/**
 * The single thing an employee may write in the automatic To-Do / EOD system:
 * why a task of theirs is not finished or is blocked. A reason is stored in its
 * own collection and the task's history; it never changes the task's status,
 * evidence or verification, and nothing is ever written to the source platform.
 */
@Injectable()
export class TaskReasonService {
  constructor(
    @InjectModel(WorkTask.name) private tasks: Model<WorkTaskDocument>,
    @InjectModel(WorkTaskReason.name) private reasons: Model<WorkTaskReasonDocument>,
    @InjectModel(WorkTaskEvent.name) private events: Model<WorkTaskEventDocument>,
    private config: AutomationConfigService,
  ) {}

  async submit(caller: JwtPayload, taskId: string, text: string, now = new Date()): Promise<ReasonRow> {
    const reason = (text ?? '').trim();
    if (reason.length < 3) throw new BadRequestException('Write a short reason (at least 3 characters).');
    if (reason.length > 1000) throw new BadRequestException('Keep the reason under 1000 characters.');
    if (!isValidObjectId(taskId)) throw new NotFoundException('Task not found.');
    // Organization isolation is part of the lookup itself.
    const task = await this.tasks.findOne({ _id: taskId, organizationId: caller.organizationId }).exec();
    if (!task) throw new NotFoundException('Task not found.');
    if (task.assignedTo !== caller.sub) throw new ForbiddenException('Only the person this task is assigned to can explain why it is not finished.');
    if (task.status === 'completed') throw new BadRequestException('This task is already completed; a reason is only for unfinished or blocked work.');

    const timezone = await this.config.effectiveTimezone(caller.organizationId);
    const status = effectiveStatus(task, now);
    const row = await this.reasons.create({
      organizationId: caller.organizationId,
      taskId,
      userId: caller.sub,
      date: businessDayOf(timezone, now),
      reason,
      statusAtSubmission: status,
    });
    // Immutable history of the task; the task document itself is not touched.
    await this.events.create({ organizationId: caller.organizationId, taskId, userId: caller.sub, type: 'reason_submitted', actor: caller.sub, note: reason });
    return toRow(row);
  }

  /** All reasons one person gave on one business day (EOD view). */
  async forDay(organizationId: string, userId: string, date: string): Promise<ReasonRow[]> {
    const rows = await this.reasons.find({ organizationId, userId, date }).sort({ createdAt: -1 }).limit(500).exec();
    return rows.map(toRow);
  }

  /** Reasons one person gave for any of these tasks, newest first (an EOD report's unfinished work, whenever explained). */
  async forTasks(organizationId: string, userId: string, taskIds: string[]): Promise<ReasonRow[]> {
    if (taskIds.length === 0) return [];
    const rows = await this.reasons.find({ organizationId, userId, taskId: { $in: taskIds } }).sort({ createdAt: -1 }).limit(500).exec();
    return rows.map(toRow);
  }

  /** Every reason given for one task, newest first (task history). */
  async forTask(organizationId: string, taskId: string): Promise<ReasonRow[]> {
    const rows = await this.reasons.find({ organizationId, taskId }).sort({ createdAt: -1 }).limit(100).exec();
    return rows.map(toRow);
  }
}
