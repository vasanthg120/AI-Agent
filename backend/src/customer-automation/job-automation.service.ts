import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { PaymentEvents } from '../common/payments/payment-events';
import { CustomerDirectoryService, JOBS_COLLECTION } from '../customer-intelligence/customer-directory.service';
import type { QuotePaymentSummary } from '../customer-intelligence/quote-payment-status';
import { decideColumn, jobFacts } from './job-automation';

export const JOB_AUTOMATION_STATE = 'job_automation_state';
const SYSTEM = 'system:job-automation';
const LEASE_MS = 10 * 60_000;
/** A payment signal is followed by one run a little later, once the payment reconciliation has re-read the sources. */
const AFTER_PAYMENT_MS = 15_000;
const HISTORY_LIMIT = 300; // the job's own history cap (customer-jobs.service.ts)

type Doc = Record<string, any>;
const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

export interface JobAutomationResult {
  status: 'ok' | 'disabled' | 'busy';
  jobs: number;
  changed: number;
  notes: number;
}

/**
 * Keeps three Job board columns in step with the systems that already know the answer (rules: job-automation.ts):
 * Active Clients from Hoops' job, Overall Status from provider-confirmed payments, Purchasing from the job's own POs.
 * Every change is a line in the job's history ("Hoops (automatic)"), and the chip says it was set automatically.
 *
 * On by default; an owner/admin can turn it off per organization. Every 15 minutes, and shortly after any payment
 * signal (Square webhook, ledger sync, recorded payment). One run per organization at a time (lease). Each write is
 * guarded on the column's value as read, so a person changing it at the same moment wins. Edge-triggered: the same
 * provider fact is acted on once, so a later change by a person is kept until the provider says something new.
 */
@Injectable()
export class JobAutomationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobAutomationService.name);
  private running = false;
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(
    @InjectConnection() private connection: Connection,
    private directory: CustomerDirectoryService,
    @Optional() private paymentEvents?: PaymentEvents,
  ) {}

  onModuleInit() {
    this.paymentEvents?.subscribe((organizationId) => this.soon(organizationId));
  }

  onModuleDestroy() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private soon(organizationId: string) {
    if (process.env.NODE_ENV === 'test') return;
    const existing = this.timers.get(organizationId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(organizationId);
      this.runOrganization(organizationId).catch((err) => this.logger.warn(`Job automation after a payment failed for org ${organizationId}: ${(err as Error).message}`));
    }, AFTER_PAYMENT_MS);
    timer.unref?.();
    this.timers.set(organizationId, timer);
  }

  @Cron('*/15 * * * *')
  @ReportsJobFailures('job_automation')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const organizationIds = (await this.connection.collection(JOBS_COLLECTION).distinct('organizationId', { voided: { $ne: true } })).map(String);
      for (const organizationId of organizationIds) {
        try {
          await this.runOrganization(organizationId);
        } catch (err) {
          reportJobFailure(err, 'job_automation', organizationId);
          this.logger.error(`Job automation failed for org ${organizationId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  async state(organizationId: string) {
    const doc = await this.connection.collection(JOB_AUTOMATION_STATE).findOne({ organizationId }, { projection: { _id: 0, leaseUntil: 0 } });
    return {
      enabled: doc?.enabled !== false,
      lastRunAt: doc?.lastRunAt as Date | undefined,
      lastSuccessAt: doc?.lastSuccessAt as Date | undefined,
      lastStatus: doc?.lastStatus as string | undefined,
      lastMessage: (doc?.lastMessage as string | null | undefined) ?? undefined,
      lastCounts: doc?.lastCounts as { jobs: number; changed: number; notes: number } | undefined,
    };
  }

  async setEnabled(caller: JwtPayload, enabled: boolean) {
    await this.connection.collection(JOB_AUTOMATION_STATE).updateOne(
      { organizationId: caller.organizationId },
      { $set: { enabled, updatedBy: caller.sub, updatedAt: new Date() }, $setOnInsert: { organizationId: caller.organizationId, createdAt: new Date() } },
      { upsert: true },
    );
    return this.state(caller.organizationId);
  }

  /** One pass for one organization. Safe to call at any time (the 15-minute tick, after a payment, "Run now", a retry). */
  async runOrganization(organizationId: string, now = new Date()): Promise<JobAutomationResult> {
    const state = this.connection.collection(JOB_AUTOMATION_STATE);
    await state.updateOne({ organizationId }, { $setOnInsert: { organizationId, createdAt: now } }, { upsert: true });
    const claimed = await state.findOneAndUpdate(
      { organizationId, enabled: { $ne: false }, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), lastRunAt: now } },
      { returnDocument: 'after' },
    );
    if (!claimed) {
      const doc = await state.findOne({ organizationId }, { projection: { enabled: 1 } });
      return { status: doc?.enabled === false ? 'disabled' : 'busy', jobs: 0, changed: 0, notes: 0 };
    }
    try {
      const counts = await this.pass(organizationId, now);
      await state.updateOne({ organizationId }, { $set: { lastStatus: 'ok', lastMessage: null, lastSuccessAt: now, lastCounts: counts }, $unset: { leaseUntil: '' } });
      return { status: 'ok', ...counts };
    } catch (err) {
      await state.updateOne({ organizationId }, { $set: { lastStatus: 'error', lastMessage: `${(err as Error).message}`.slice(0, 300) }, $unset: { leaseUntil: '' } });
      throw err;
    }
  }

  private async pass(organizationId: string, now: Date): Promise<{ jobs: number; changed: number; notes: number }> {
    const c = (name: string) => this.connection.collection(name);
    const jobs = await c(JOBS_COLLECTION)
      .find({ organizationId, voided: { $ne: true } }, { projection: { statuses: 1, automation: 1, dealId: 1, quotationId: 1, purchaseOrders: 1 } })
      .toArray();
    if (jobs.length === 0) return { jobs: 0, changed: 0, notes: 0 };

    // The CRM transaction behind each job: the job's own dealId, else its quotation's.
    const missingDeal = [...new Set(jobs.filter((j) => !text(j.dealId)).map((j) => text(j.quotationId)).filter((id) => Types.ObjectId.isValid(id)))];
    const quotes = missingDeal.length
      ? await c('crm_quotes').find({ organizationId, _id: { $in: missingDeal.map((id) => new Types.ObjectId(id)) } }, { projection: { dealId: 1 } }).toArray()
      : [];
    const dealOfQuote = new Map(quotes.map((q) => [q._id.toString(), text(q.dealId)]));
    const dealIdOf = (job: Doc) => text(job.dealId) || dealOfQuote.get(text(job.quotationId)) || '';
    const dealIds = [...new Set(jobs.map(dealIdOf).filter((id) => Types.ObjectId.isValid(id)))];
    const deals = dealIds.length
      ? await c('crm_deals').find({ organizationId, _id: { $in: dealIds.map((id) => new Types.ObjectId(id)) } }, { projection: { sourceProvider: 1, sourceData: 1 } }).toArray()
      : [];
    const dealById = new Map(deals.map((d) => [d._id.toString(), d]));

    // Each quotation's payment summary, as the shared payment calculation produced it (the same figures every page shows).
    const payments = new Map<string, QuotePaymentSummary>();
    try {
      const index = await this.directory.automationIndex(organizationId);
      for (const customer of index.customers) for (const q of customer.quotations) if (q.payment) payments.set(q.id, q.payment as QuotePaymentSummary);
    } catch (err) {
      // Without the payment summaries only the payment column waits for the next run; the others still update.
      this.logger.warn(`Job automation: payment summaries unavailable for org ${organizationId}: ${(err as Error).message}`);
    }

    let changed = 0;
    let notes = 0;
    let progressChanged = false;
    for (const job of jobs) {
      for (const fact of jobFacts(job, dealById.get(dealIdOf(job)), payments.get(text(job.quotationId)))) {
        const current = text(job.statuses?.[fact.key]) || undefined;
        const memory = job.automation?.[fact.key] as Doc | undefined;
        const decision = decideColumn(fact, current, memory);
        if (!decision.remember) continue;
        const applied = decision.set ?? (text(memory?.applied) || undefined);
        const line = decision.set ? fact.said : decision.note;
        const update: Doc = {
          $set: {
            [`automation.${fact.key}`]: { fact: fact.fact, source: fact.source, at: now, ...(applied ? { applied } : {}) },
            ...(decision.set ? { [`statuses.${fact.key}`]: decision.set, updatedAt: now } : {}),
          },
          ...(line ? { $push: { history: { $each: [{ at: now, by: SYSTEM, byName: `${fact.source} (automatic)`, text: line }], $slice: -HISTORY_LIMIT } } } : {}),
        };
        // Written only if the column still holds what was read: a person's change made meanwhile is never overwritten.
        const res = await c(JOBS_COLLECTION).updateOne({ _id: job._id, organizationId, [`statuses.${fact.key}`]: current ?? { $in: [null, ''] } }, update);
        if (res.modifiedCount === 0) continue;
        if (decision.set) {
          changed++;
          if (fact.key === 'progress') progressChanged = true;
        } else if (line) notes++;
      }
    }
    // Whether a job is done shows on its customer too (the same rule customer-jobs.service setStatus follows).
    if (progressChanged) this.directory.invalidate(organizationId);
    return { jobs: jobs.length, changed, notes };
  }
}
