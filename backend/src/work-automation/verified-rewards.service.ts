import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { GamificationService } from '../gamification/gamification.service';
import { WorkTask, WorkTaskDocument } from './schemas/work-task.schema';

/** Evidence produced by a source platform itself. A person's say-so (legacy "manual_verified") never earns points. */
export const REWARDABLE_EVIDENCE = ['source_status', 'source_event'] as const;
/** Completions older than this when first seen are not rewarded retroactively. */
const REWARD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Gamification fed only by verified work: a To-Do task earns its assignee points
 * once its source proves it was completed. Each task is rewarded at most once,
 * ever — the atomic `pointsAwardedAt` marker is set before the points are given,
 * so concurrent syncs cannot both award, and a task that is reopened and
 * completed again is not paid twice. If giving the points fails, the marker is
 * removed so the next sync retries.
 */
@Injectable()
export class VerifiedRewardsService {
  private readonly logger = new Logger(VerifiedRewardsService.name);

  constructor(
    @InjectModel(WorkTask.name) private tasks: Model<WorkTaskDocument>,
    @Optional() private gamification?: GamificationService,
  ) {}

  async awardVerified(organizationId: string, opts: { userId?: string; now?: Date } = {}): Promise<number> {
    if (!this.gamification) return 0;
    const now = opts.now ?? new Date();
    const rows = await this.tasks
      .find({
        organizationId,
        status: 'completed',
        pointsAwardedAt: { $exists: false },
        'completionEvidence.type': { $in: [...REWARDABLE_EVIDENCE] },
        completedAt: { $gte: new Date(now.getTime() - REWARD_WINDOW_MS) },
        ...(opts.userId ? { assignedTo: opts.userId } : {}),
      })
      .limit(500)
      .exec();
    let awarded = 0;
    for (const task of rows) {
      const won = await this.tasks.findOneAndUpdate({ _id: task._id, status: 'completed', pointsAwardedAt: { $exists: false } }, { $set: { pointsAwardedAt: now } }).exec();
      if (!won) continue;
      const wasOverdue = !!task.dueDate && !!task.completedAt && task.completedAt.getTime() > task.dueDate.getTime();
      try {
        await this.gamification.recordTaskCompletion(task.assignedTo, organizationId, wasOverdue);
        awarded += 1;
      } catch (err) {
        await this.tasks.updateOne({ _id: task._id, pointsAwardedAt: now }, { $unset: { pointsAwardedAt: '' } }).exec();
        this.logger.warn(`Points for verified task ${task._id.toString()} could not be awarded (retried next sync): ${(err as Error).message}`);
      }
    }
    return awarded;
  }
}
