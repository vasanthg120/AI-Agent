import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { ChatGateway } from '../chat/chat.gateway';
import { PaymentEvents } from '../common/payments/payment-events';
import { IntegrationsService } from '../integrations/integrations.service';
import { PANTHERAS_POS, PosPaymentFields, posPaymentOf, PosQuotation } from './pantheras-pos-payments';
import { PantherasPosService, POS_PAGE_SIZE, posErrorMessage } from './pantheras-pos.service';
import { PantherasPosPayment, PantherasPosPaymentDocument } from './schemas/pantheras-pos-payment.schema';
import { PantherasPosSyncState, PantherasPosSyncStateDocument } from './schemas/pantheras-pos-sync-state.schema';

export interface PosSyncResult {
  /** Quotations read. */
  read: number;
  /** Quotations with money received. */
  payments: number;
  /** Payments that were new or different from what HaiVE had. */
  changed: number;
  /** Quotations that could not be stored; they never stop the rest. */
  failed: number;
}

/**
 * Pulls the POS's payments every 30 minutes (it has no webhooks), and on demand. Each run re-reads what changed since the
 * last successful run, with an overlap; a row is always rewritten from what the POS states, so re-reading one changes nothing.
 */
@Injectable()
export class PantherasPosSyncService {
  private readonly logger = new Logger(PantherasPosSyncService.name);
  private readonly running = new Map<string, Promise<PosSyncResult>>();
  private static readonly OVERLAP_MS = 6 * 60 * 60 * 1000;
  private static readonly MAX_PAGES = 1000;

  constructor(
    private pos: PantherasPosService,
    private integrations: IntegrationsService,
    @InjectModel(PantherasPosPayment.name) private paymentModel: Model<PantherasPosPaymentDocument>,
    @InjectModel(PantherasPosSyncState.name) private stateModel: Model<PantherasPosSyncStateDocument>,
    @Optional() private paymentEvents?: PaymentEvents,
    @Optional() private chat?: ChatGateway,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  @ReportsJobFailures('pantheras_pos_sync')
  async syncAll(): Promise<void> {
    for (const organizationId of await this.integrations.listConnectedOrganizationIds(PANTHERAS_POS)) {
      try {
        await this.sync(organizationId);
      } catch (err) {
        // The message only: an HTTP error object carries the request, and with it the API key.
        reportJobFailure(new Error(posErrorMessage(err)), 'pantheras_pos_sync', organizationId);
        this.logger.error(`Pantheras POS sync failed for org ${organizationId}: ${posErrorMessage(err)}`);
      }
    }
  }

  /** One run at a time per organization; a second caller shares the running one. */
  sync(organizationId: string, options: { full?: boolean } = {}): Promise<PosSyncResult> {
    const active = this.running.get(organizationId);
    if (active) return active;
    const run = this.run(organizationId, !!options.full).finally(() => this.running.delete(organizationId));
    this.running.set(organizationId, run);
    return run;
  }

  private async run(organizationId: string, full: boolean): Promise<PosSyncResult> {
    const startedAt = new Date();
    const result: PosSyncResult = { read: 0, payments: 0, changed: 0, failed: 0 };
    try {
      const creds = await this.pos.credentials(organizationId);
      const since = full ? undefined : (await this.stateModel.findOne({ organizationId }).lean())?.lastSuccessAt;
      // Oldest first: a quotation created while this runs lands on the last page instead of shifting the others.
      const params = {
        limit: POS_PAGE_SIZE,
        sort: 'createdAt',
        ...(since ? { updatedSince: new Date(since.getTime() - PantherasPosSyncService.OVERLAP_MS).toISOString() } : {}),
      };
      for (let page = 1, hasMore = true; hasMore; page += 1) {
        if (page > PantherasPosSyncService.MAX_PAGES) throw new Error('Pantheras POS returned more pages than expected');
        const next = await this.pos.quotationPage(creds, { ...params, page }, { retryWhenLimited: true });
        for (const quotation of next.quotations) await this.store(organizationId, quotation, result);
        hasMore = next.hasMore && next.quotations.length > 0;
      }
      // No upsert: a disconnect during the run must not bring the state back.
      await this.stateModel.updateOne({ organizationId }, { $set: { lastSuccessAt: startedAt, lastStatus: 'ok' }, $unset: { lastError: 1 } });
      return result;
    } catch (err) {
      await this.stateModel.updateOne({ organizationId }, { $set: { lastStatus: 'error', lastError: posErrorMessage(err) } });
      throw err;
    } finally {
      if (result.changed > 0) this.announce(organizationId);
    }
  }

  private async store(organizationId: string, quotation: PosQuotation, result: PosSyncResult): Promise<void> {
    result.read += 1;
    const id = typeof quotation?.id === 'string' ? quotation.id : '';
    try {
      if (!id) throw new Error('the quotation has no id');
      const payment = posPaymentOf(quotation);
      const key = { organizationId, providerPaymentId: id };
      if (!payment) {
        // Money this quotation had before (a payment reversed in the POS) must stop counting; nothing is created.
        const reversed = await this.paymentModel.updateOne({ ...key, paymentStatus: { $ne: 'cancelled' } }, { $set: { paymentStatus: 'cancelled', lastSyncedAt: new Date() } });
        result.changed += reversed.modifiedCount;
        return;
      }
      const before = await this.paymentModel.findOne(key).lean();
      // A value the POS no longer states is removed, not left over from an earlier read.
      const gone = Object.fromEntries(
        Object.entries(payment)
          .filter(([, v]) => v === undefined)
          .map(([k]) => [k, 1 as const]),
      );
      await this.paymentModel.updateOne(key, { $set: { ...payment, lastSyncedAt: new Date() }, ...(Object.keys(gone).length ? { $unset: gone } : {}) }, { upsert: true });
      result.payments += 1;
      if (!before || differs(before, payment)) result.changed += 1;
    } catch (err) {
      result.failed += 1;
      this.logger.warn(`Pantheras POS quotation ${id || '(no id)'} was skipped for org ${organizationId}: ${(err as Error).message}`);
    }
  }

  /** Re-reconciles the quotes and refreshes an open Customers page. The rows are already saved, so neither may fail a sync. */
  private announce(organizationId: string): void {
    this.paymentEvents?.notify(organizationId, 'gateway-payment');
    try {
      this.chat?.emitToOrg(organizationId, 'gateway-payment-updated', { provider: PANTHERAS_POS });
    } catch (err) {
      this.logger.warn(`Live push for Pantheras POS payments failed: ${(err as Error).message}`);
    }
  }
}

function differs(before: PantherasPosPayment, now: PosPaymentFields): boolean {
  const plain = (v: unknown) => (v instanceof Date ? v.getTime() : (v ?? undefined));
  return (Object.keys(now) as (keyof PosPaymentFields)[]).some((k) => plain(before[k]) !== plain(now[k]));
}
