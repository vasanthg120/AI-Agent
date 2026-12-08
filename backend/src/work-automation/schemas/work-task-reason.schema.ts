import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type WorkTaskReasonDocument = WorkTaskReason & Document<Types.ObjectId>;

// The employee's own explanation of why a task is not finished or is blocked
// ("Customer did not answer the call"). Kept apart from the task on purpose:
// writing one never changes the task's status, its evidence, or anything in the
// source platform. Append-only — a later reason is a new row, the latest wins on
// display, and the history stays for managers.
@Schema({ timestamps: { createdAt: 'createdAt', updatedAt: false }, collection: 'work_task_reasons' })
export class WorkTaskReason {
  @Prop({ required: true, index: true }) organizationId: string;
  @Prop({ required: true, index: true }) taskId: string;
  // The assignee who wrote it (always the task's assignee at the time).
  @Prop({ required: true, index: true }) userId: string;
  // Business day it was written for ("YYYY-MM-DD", organization timezone) — the EOD it belongs to.
  @Prop({ required: true }) date: string;
  @Prop({ required: true, maxlength: 1000 }) reason: string;
  // The task's computed status when the reason was written, for context only.
  @Prop() statusAtSubmission?: string;
  createdAt: Date;
}

export const WorkTaskReasonSchema = SchemaFactory.createForClass(WorkTaskReason);
WorkTaskReasonSchema.index({ organizationId: 1, userId: 1, date: 1 });
WorkTaskReasonSchema.index({ organizationId: 1, taskId: 1, createdAt: -1 });
