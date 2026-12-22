import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { CallCopilotGateway } from './call-copilot.gateway';
import { CallCopilotService } from './call-copilot.service';
import { CallSession, CallSessionDocument } from './schemas/call-session.schema';

/** A live call sends a part every ~7 seconds, quiet or not. This long without one, nobody is coming back to it. */
export const CALL_DROPPED_AFTER_MS = 20 * 60_000;
const BATCH = 10;

/**
 * Live calls that were never ended (the tab was closed, the connection never came back, the server
 * stopped while ending one): finished from what was saved, so their audio, summary and credit hold
 * aren't left hanging. Safe on several servers at once: endSession claims each call atomically, and
 * only if still no part has arrived.
 *
 * Calls from before `lastPartAt` was kept are left as they are: finishing them now would run AI work
 * on old calls nobody asked for.
 */
@Injectable()
export class CallRecoveryService {
  private readonly logger = new Logger(CallRecoveryService.name);

  constructor(
    @InjectModel(CallSession.name) private sessionModel: Model<CallSessionDocument>,
    private calls: CallCopilotService,
    private gateway: CallCopilotGateway,
  ) {}

  @Cron('*/5 * * * *')
  @ReportsJobFailures('call-recovery')
  async recoverDroppedCalls(now = new Date()): Promise<number> {
    const inactiveSince = new Date(now.getTime() - CALL_DROPPED_AFTER_MS);
    const dropped = await this.sessionModel.find({ status: 'active', lastPartAt: { $lt: inactiveSince } }).sort({ lastPartAt: 1 }).limit(BATCH).exec();
    let recovered = 0;
    for (const session of dropped) {
      try {
        if (!session.transcript.length) {
          await this.calls.errorSession(session, 'This call ended before any audio was saved.');
          continue;
        }
        const ended = await this.calls.endSession(session, { inactiveSince });
        if (ended.status !== 'ended') continue;
        this.gateway.finishRecording(ended);
        recovered++;
        this.logger.log(`call.recovered org=${ended.organizationId} session=${ended._id.toString()} parts=${ended.transcript.length}`);
      } catch (err) {
        this.logger.error(`Dropped call ${session._id.toString()} not finished: ${(err as Error).message}`);
      }
    }
    return recovered;
  }
}
