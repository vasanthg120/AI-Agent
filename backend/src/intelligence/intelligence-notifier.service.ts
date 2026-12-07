import { Injectable, Logger } from '@nestjs/common';
import { ChatGateway } from '../chat/chat.gateway';
import { InsightsService } from './insights.service';

/** What changed, for the open pages to refetch. Never carries the findings themselves. */
export interface IntelligenceUpdate {
  organizationId: string;
  reason: 'scan' | 'run' | 'action' | 'insight';
  agent?: string;
  status?: string;
  at: string;
}

// Tells every open tab of the people concerned that Haive's picture of a
// business changed, over the app's existing socket (the same per-user rooms as
// chat and notifications). The page then refetches through the normal,
// permission-checked routes; the event itself names no figures, so nobody
// learns anything from it they couldn't already see.
@Injectable()
export class IntelligenceNotifierService {
  private readonly logger = new Logger(IntelligenceNotifierService.name);

  constructor(
    private gateway: ChatGateway,
    private insights: InsightsService,
  ) {}

  async changed(update: Omit<IntelligenceUpdate, 'at'>, subjectUserIds: string[] = []): Promise<void> {
    try {
      const people = await this.insights.audience(update.organizationId, subjectUserIds);
      const payload: IntelligenceUpdate = { ...update, at: new Date().toISOString() };
      for (const userId of people) this.gateway.emitToUser(userId, 'intelligence:update', payload);
    } catch (err) {
      // Live updates are a convenience: the pages also refresh on their own.
      this.logger.warn(`Intelligence update not sent: ${(err as Error).message}`);
    }
  }
}
