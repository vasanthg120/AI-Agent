import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';
import { businessDayOf, validTimeZone } from '../common/business-day';
import { CustomerGrowthService, RUNS } from './customer-growth.service';

const LEASE_MS = 30 * 60_000;
const MAX_ATTEMPTS = 3;

/** The hour (0-23) it is now in the zone. */
export function localHour(timeZone: string, at = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit' }).format(at));
}

// Customer Growth's daily run (Phase 10): once a day per business, at its own
// local hour (settings.dailyRunHour, in the business's timezone), bring every
// reorder opportunity in step with the records and send what is due. Checked
// hourly; a run is claimed per business per local day in customer_growth_runs
// (unique), so two servers — or a restart — never run it twice, and a failed
// run is retried on a later tick, at most MAX_ATTEMPTS times. Deterministic
// only: no AI is called here.
@Injectable()
export class CustomerGrowthScheduler {
  private readonly logger = new Logger(CustomerGrowthScheduler.name);
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private growth: CustomerGrowthService,
  ) {}

  @Cron('7 * * * *')
  @ReportsJobFailures('customer_growth_daily')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const orgs = await this.connection
        .collection('organizations')
        .find({ archivedAt: { $exists: false } }, { projection: { timezone: 1 } })
        .toArray();
      for (const org of orgs) {
        const organizationId = org._id.toString();
        try {
          await this.runIfDue(organizationId, validTimeZone(org.timezone as string | undefined));
        } catch (err) {
          reportJobFailure(err, 'customer_growth_daily', organizationId);
          this.logger.error(`Customer Growth daily run failed for org ${organizationId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Runs today's pass for one business if it is due and nobody else has it. Returns whether it ran. */
  async runIfDue(organizationId: string, timeZone: string, now = new Date()): Promise<boolean> {
    const settings = await this.growth.settings(organizationId);
    if (localHour(timeZone, now) < settings.dailyRunHour) return false;
    const day = businessDayOf(timeZone, now);
    if (!(await this.claim(organizationId, day, now))) return false;
    const runs = this.connection.collection(RUNS);
    try {
      const analysis = await this.growth.analysis(organizationId, true);
      const result = await this.growth.syncCustomers(analysis, undefined, true);
      await runs.updateOne({ organizationId, day }, { $set: { status: 'done', finishedAt: new Date(), result } });
      // Counts only — never customer names or amounts.
      this.logger.log(
        `Customer Growth ${day} org ${organizationId}: ${result.customers} customers, ${result.created} new, ${result.converted} converted, ${result.notifications} notifications`,
      );
      return true;
    } catch (err) {
      await runs.updateOne({ organizationId, day }, { $set: { status: 'failed', failedAt: new Date(), error: (err as Error).message.slice(0, 300) } });
      throw err;
    }
  }

  /** Claims (organization, day): first claim wins; a failed or abandoned run may be claimed again, a few times. */
  private async claim(organizationId: string, day: string, now: Date): Promise<boolean> {
    const runs = this.connection.collection(RUNS);
    try {
      await runs.insertOne({ organizationId, day, status: 'running', attempts: 1, startedAt: now, leaseUntil: new Date(now.getTime() + LEASE_MS) });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    const retried = await runs.findOneAndUpdate(
      {
        organizationId,
        day,
        attempts: { $lt: MAX_ATTEMPTS },
        $or: [{ status: 'failed' }, { status: 'running', leaseUntil: { $lt: now } }],
      },
      { $set: { status: 'running', startedAt: now, leaseUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    );
    return !!retried;
  }
}
