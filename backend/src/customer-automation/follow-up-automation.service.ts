import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { validTimeZone } from '../common/business-day';
import { Customer360Service } from '../customer-intelligence/customer-360.service';
import { CustomerDirectoryService, TASKS_COLLECTION } from '../customer-intelligence/customer-directory.service';
import { AutomationSettings, cleanSettings, decide, OpenAutomationTask } from './follow-up-automation';

export const AUTOMATION_SETTINGS = 'customer_followup_automation_settings';
export const AUTOMATION_LOG = 'customer_followup_log';
export const AUTOMATION_OPTOUTS = 'customer_followup_optouts';
const SYSTEM = 'system:follow-up-automation';
const SYSTEM_NAME = 'Follow-up automation';
/** Customers looked at per organization per run (those with an open quotation or money owed, most recent first). */
const MAX_CUSTOMERS_PER_RUN = 300;

type Doc = Record<string, any>;

/**
 * Turns the Customer 360° follow-up plan into the team's Tasks (customer_tasks — the very tasks the customer's Tasks
 * tab and the board already show), and closes them by itself when they stop being needed: the customer replied, the
 * quotation was accepted / rejected / expired, the balance was paid, or the follow-up was sent.
 *
 * Off until an administrator turns it on. Never sends anything: external email / WhatsApp sending is not part of this
 * and stays with a person. Hourly; one run per organization at a time (lease); a task per follow-up cycle, enforced by
 * a unique index, so retries and parallel servers cannot duplicate one. Every create / close is logged.
 */
@Injectable()
export class FollowUpAutomationService {
  private readonly logger = new Logger(FollowUpAutomationService.name);
  private indexesReady = false;
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private directory: CustomerDirectoryService,
    private c360: Customer360Service,
  ) {}

  private async ensureIndexes() {
    if (this.indexesReady) return;
    await Promise.all([
      this.connection.collection(TASKS_COLLECTION).createIndex(
        { organizationId: 1, 'automation.cycleKey': 1, customerId: 1 },
        { unique: true, partialFilterExpression: { 'automation.cycleKey': { $type: 'string' } }, name: 'followup_automation_cycle' },
      ),
      this.connection.collection(AUTOMATION_SETTINGS).createIndex({ organizationId: 1 }, { unique: true }),
      this.connection.collection(AUTOMATION_OPTOUTS).createIndex({ organizationId: 1, customerId: 1 }, { unique: true }),
      this.connection.collection(AUTOMATION_LOG).createIndex({ organizationId: 1, customerId: 1, at: -1 }),
    ]);
    this.indexesReady = true;
  }

  async getSettings(organizationId: string): Promise<AutomationSettings> {
    const doc = await this.connection.collection(AUTOMATION_SETTINGS).findOne({ organizationId });
    return cleanSettings(doc as Partial<AutomationSettings> | null);
  }

  async saveSettings(caller: JwtPayload, patch: Partial<AutomationSettings>): Promise<AutomationSettings> {
    await this.ensureIndexes();
    const next = cleanSettings({ ...(await this.getSettings(caller.organizationId)), ...patch });
    await this.connection.collection(AUTOMATION_SETTINGS).updateOne(
      { organizationId: caller.organizationId },
      { $set: { ...next, organizationId: caller.organizationId, updatedBy: caller.sub, updatedAt: new Date() } },
      { upsert: true },
    );
    await this.log(caller.organizationId, undefined, { action: 'settings_changed', by: caller.sub, note: `enabled=${next.enabled}` });
    return next;
  }

  async setOptOut(caller: JwtPayload, customerId: string, optedOut: boolean, reason?: string) {
    await this.ensureIndexes();
    const index = await this.directory.automationIndex(caller.organizationId);
    const customer = index.customers.find((c) => c.id === customerId);
    if (!customer) return { optedOut: false, found: false };
    if (optedOut) {
      await this.connection.collection(AUTOMATION_OPTOUTS).updateOne(
        { organizationId: caller.organizationId, customerId },
        { $set: { organizationId: caller.organizationId, customerId, emails: customer.emails, reason: reason ?? null, by: caller.sub, at: new Date() } },
        { upsert: true },
      );
    } else {
      await this.connection.collection(AUTOMATION_OPTOUTS).deleteOne({ organizationId: caller.organizationId, customerId });
    }
    await this.log(caller.organizationId, customerId, { action: optedOut ? 'opted_out' : 'opt_out_removed', by: caller.sub, note: reason });
    return { optedOut, found: true };
  }

  async history(organizationId: string, customerId: string) {
    const [log, optOut] = await Promise.all([
      this.connection.collection(AUTOMATION_LOG).find({ organizationId, customerId }).sort({ at: -1 }).limit(100).toArray(),
      this.connection.collection(AUTOMATION_OPTOUTS).findOne({ organizationId, customerId }),
    ]);
    return {
      optedOut: !!optOut,
      optOutReason: optOut?.reason ?? undefined,
      log: log.map((entry) => ({ id: entry._id.toString(), action: String(entry.action ?? ''), at: entry.at as Date, key: entry.key as string | undefined, taskId: entry.taskId as string | undefined, note: entry.note as string | undefined })),
    };
  }

  private async log(organizationId: string, customerId: string | undefined, entry: Doc) {
    await this.connection.collection(AUTOMATION_LOG).insertOne({ organizationId, ...(customerId ? { customerId } : {}), at: new Date(), ...entry }).catch(() => undefined);
  }

  @Cron('25 * * * *')
  @ReportsJobFailures('follow_up_automation')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const enabled = await this.connection.collection(AUTOMATION_SETTINGS).find({ enabled: true }, { projection: { organizationId: 1 } }).toArray();
      for (const s of enabled) {
        try {
          await this.runOrganization(String(s.organizationId));
        } catch (err) {
          reportJobFailure(err, 'follow_up_automation', String(s.organizationId));
          this.logger.error(`Follow-up automation failed for org ${s.organizationId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** One pass for one organization. Safe to call at any time ("Run now", the hourly tick, a retry). */
  async runOrganization(organizationId: string, now = new Date(), opts: { force?: boolean } = {}) {
    await this.ensureIndexes();
    const settings = await this.getSettings(organizationId);
    if (!settings.enabled && !opts.force) return { enabled: false, customers: 0, created: 0, closed: 0, skipped: 0 };
    const lease = await this.connection.collection(AUTOMATION_SETTINGS).findOneAndUpdate(
      { organizationId, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + 15 * 60_000), lastRunAt: now } },
      { upsert: false, returnDocument: 'after' },
    );
    if (!lease && !opts.force) return { enabled: true, busy: true, customers: 0, created: 0, closed: 0, skipped: 0 };
    try {
      return await this.pass(organizationId, settings, now);
    } finally {
      await this.connection.collection(AUTOMATION_SETTINGS).updateOne({ organizationId }, { $unset: { leaseUntil: '' } });
    }
  }

  private async pass(organizationId: string, settings: AutomationSettings, now: Date) {
    const org = Types.ObjectId.isValid(organizationId) ? await this.connection.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { timezone: 1 } }) : null;
    const timeZone = validTimeZone(org?.timezone as string | undefined);
    const index = await this.directory.automationIndex(organizationId);
    const optOuts = new Set((await this.connection.collection(AUTOMATION_OPTOUTS).find({ organizationId }, { projection: { customerId: 1 } }).toArray()).map((o) => String(o.customerId)));
    const suppressed = new Set(settings.suppressedEmails);
    const automationTasks = await this.connection
      .collection(TASKS_COLLECTION)
      .find({ organizationId, 'automation.cycleKey': { $type: 'string' } }, { projection: { customerId: 1, status: 1, automation: 1 } })
      .toArray();
    const tasksByCustomer = new Map<string, Doc[]>();
    for (const t of automationTasks) tasksByCustomer.set(String(t.customerId), [...(tasksByCustomer.get(String(t.customerId)) ?? []), t]);

    // Candidates: a quotation still out, money owed, or an automation task still open.
    const candidates = index.customers
      .filter((c) => !c.archived)
      .filter((c) => c.quotations.some((q) => q.state === 'sent' || (q.payment && q.payment.outstandingAmount > 0 && q.state === 'accepted')) || (tasksByCustomer.get(c.id) ?? []).some((t) => t.status === 'open'))
      .slice(0, MAX_CUSTOMERS_PER_RUN);

    const names = await this.repNames(organizationId, candidates.map((c) => c.repUserId).filter((x): x is string => !!x));
    let created = 0;
    let closed = 0;
    let skipped = 0;
    for (const customer of candidates) {
      let plan;
      try {
        plan = (await this.c360.followUpPlanFor(organizationId, customer.id)).plan;
      } catch (err) {
        this.logger.warn(`Follow-up plan failed for a customer of org ${organizationId}: ${(err as Error).message}`);
        continue;
      }
      const mine = tasksByCustomer.get(customer.id) ?? [];
      const decision = decide({
        plan,
        openTasks: mine.filter((t) => t.status === 'open').map((t): OpenAutomationTask => ({ id: t._id.toString(), cycleKey: String(t.automation.cycleKey), key: String(t.automation.key) })),
        existingCycleKeys: new Set(mine.map((t) => String(t.automation.cycleKey))),
        optedOut: optOuts.has(customer.id),
        suppressed: customer.emails.some((e) => suppressed.has(e)),
        now,
        settings,
        timeZone,
      });
      for (const { task, reason } of decision.close) {
        const res = await this.connection
          .collection(TASKS_COLLECTION)
          .updateOne({ _id: new Types.ObjectId(task.id), organizationId, status: 'open' }, { $set: { status: 'done', completedAt: now, completedBy: SYSTEM, 'automation.closedReason': reason, 'automation.closedAt': now } });
        if (res.modifiedCount) {
          closed++;
          await this.log(organizationId, customer.id, { action: 'task_closed', taskId: task.id, key: task.key, cycleKey: task.cycleKey, note: reason });
        }
      }
      skipped += decision.skipped.length;
      for (const { item, reason } of decision.skipped) await this.log(organizationId, customer.id, { action: 'skipped', key: item.key, note: reason });
      for (const c of decision.create) {
        if (created >= settings.maxTasksPerRun) break;
        const assigneeId = settings.assignToRep && customer.repUserId && names.has(customer.repUserId) ? customer.repUserId : undefined;
        const doc = {
          organizationId,
          customerId: customer.id,
          customerKeys: customer.keys,
          title: c.title,
          dueDate: c.dueDate,
          ...(assigneeId ? { assigneeId, assigneeName: names.get(assigneeId) } : {}),
          status: 'open',
          createdBy: SYSTEM,
          createdByName: SYSTEM_NAME,
          createdAt: now,
          automation: { key: c.item.key, cycleKey: c.cycleKey, kind: c.item.kind, refId: c.item.refId, reason: c.item.reason, provenance: c.item.provenance },
        };
        try {
          const { insertedId } = await this.connection.collection(TASKS_COLLECTION).insertOne(doc);
          created++;
          await this.log(organizationId, customer.id, { action: 'task_created', taskId: insertedId.toString(), key: c.item.key, cycleKey: c.cycleKey, note: c.item.reason });
        } catch (err) {
          if ((err as { code?: number }).code !== 11000) throw err; // already created by a parallel run
        }
      }
    }
    if (created + closed > 0) this.directory.invalidate(organizationId);
    return { enabled: settings.enabled, customers: candidates.length, created, closed, skipped };
  }

  private async repNames(organizationId: string, ids: string[]): Promise<Map<string, string>> {
    const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
    if (!valid.length) return new Map();
    const users = await this.connection
      .collection('users')
      .find({ _id: { $in: valid.map((id) => new Types.ObjectId(id)) }, organizationId }, { projection: { name: 1, email: 1 } })
      .toArray();
    return new Map(users.map((u) => [u._id.toString(), String(u.name || u.email || 'Team member')]));
  }
}
