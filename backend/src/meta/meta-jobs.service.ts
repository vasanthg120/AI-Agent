import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { MetaWebhookService } from './meta-webhook.service';
import { MetaOrganizationConnection, MetaOrganizationConnectionDocument } from './schemas/meta.schemas';

const DAY = 24 * 60 * 60 * 1000;

/** Background upkeep: token expiry, Threads token refresh, and webhook retries. Each pass is idempotent and per-connection. */
@Injectable()
export class MetaJobsService {
  private readonly logger = new Logger(MetaJobsService.name);

  constructor(
    private metaConfig: MetaConfigService,
    private connections: MetaConnectionsService,
    private webhooks: MetaWebhookService,
    @InjectModel(MetaOrganizationConnection.name) private connectionModel: Model<MetaOrganizationConnectionDocument>,
  ) {}

  /** Threads long-lived tokens last ~60 days and must be refreshed before they lapse; refresh any inside 10 days. */
  async refreshThreadsTokens(): Promise<{ refreshed: number; failed: number }> {
    const out = { refreshed: 0, failed: 0 };
    const due = await this.connectionModel.find({ productKey: 'threads', connectionStatus: { $in: ['connected', 'pending_selection'] }, tokenExpiry: { $gt: new Date(), $lte: new Date(Date.now() + 10 * DAY) } });
    for (const c of due) {
      try {
        await this.connections.getLiveToken(c.organizationId, 'threads'); // refreshes inside its window
        out.refreshed += 1;
      } catch (err) {
        out.failed += 1;
        await this.connections.markNeedsReauth(c._id, `Threads token refresh failed: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /** Connections whose token has lapsed show "Connection expired" to the customer instead of failing on first use. */
  async markExpired(): Promise<number> {
    const r = await this.connectionModel.updateMany(
      { connectionStatus: { $in: ['connected', 'pending_selection'] }, tokenExpiry: { $lte: new Date() } },
      { $set: { connectionStatus: 'expired', statusReason: 'The Meta authorization expired.' } },
    );
    return r.modifiedCount;
  }

  @Cron(CronExpression.EVERY_HOUR)
  @ReportsJobFailures('meta_token_upkeep')
  async hourly() {
    if (!this.metaConfig.isFeatureEnabled()) return;
    try {
      const expired = await this.markExpired();
      const threads = await this.refreshThreadsTokens();
      if (expired || threads.refreshed || threads.failed) this.logger.log(`Meta upkeep: expired=${expired} threadsRefreshed=${threads.refreshed} threadsFailed=${threads.failed}`);
    } catch (err) {
      this.logger.error(`Meta token upkeep failed: ${(err as Error).message}`);
      throw err; // recorded by ReportsJobFailures (existing failure monitoring), then thrown on as before
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  @ReportsJobFailures('meta_webhook_retry')
  async retryWebhooks() {
    if (!this.metaConfig.isFeatureEnabled()) return;
    try {
      const r = await this.webhooks.retryFailed();
      if (r.retried || r.dead) this.logger.log(`Meta webhook retry: retried=${r.retried} recovered=${r.recovered} dead=${r.dead}`);
    } catch (err) {
      this.logger.error(`Meta webhook retry failed: ${(err as Error).message}`);
      throw err;
    }
  }
}
