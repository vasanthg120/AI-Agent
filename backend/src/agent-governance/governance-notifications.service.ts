// Tells people about approvals and spending limits, through the existing
// NotificationsService (in-app, plus email and push where the person and the
// organization allow them).
//
// python-agent opens approval requests and billing raises budget alerts, so this
// reads what they stored once a minute and calls neither. Each notice is claimed
// by one conditional update before it is sent, so repeated ticks and several
// processes never send it twice. The price of that: a send that fails after its
// claim isn't retried.

import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';
import { ApprovalRecord } from './approvals.service';
import { BudgetCounter } from './budget-governance.service';
import { APPROVALS, BUDGET_COUNTERS, governanceEnabled, POLICIES } from './governance.constants';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';

// Older news isn't announced, so turning this on doesn't flood anyone.
const RECENT_MS = 24 * 3600_000;
const BATCH = 200;
const MAX_RECIPIENTS = 25;
const SOURCE = 'agent-governance';
const WHERE = 'Open Settings, then Agent governance.';

const OUTCOMES: Record<string, { stamp: 'decided' | 'expired'; title: string; text: string }> = {
  approved: { stamp: 'decided', title: 'Approval granted', text: 'was approved. An approval must be used within 24 hours.' },
  rejected: { stamp: 'decided', title: 'Approval refused', text: 'was rejected.' },
  changes_requested: { stamp: 'decided', title: 'Changes requested', text: 'was sent back for changes.' },
  expired: { stamp: 'expired', title: 'Approval expired', text: 'expired before it was used. Nothing was run.' },
};

const BUDGET_NAMES: Record<string, string> = {
  organization: 'organization', user: 'personal', agent: 'agent', workflow: 'workflow',
};

type Notified = ApprovalRecord & { notified?: Record<string, Date> };
type Counter = BudgetCounter & { notifiedAlerts?: number[] };

@Injectable()
export class GovernanceNotificationsService {
  private readonly logger = new Logger(GovernanceNotificationsService.name);
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  @ReportsJobFailures('governance_notifications')
  async tick(now = new Date()): Promise<void> {
    if (!governanceEnabled() || this.running) return;
    this.running = true;
    try {
      const rows = await this.connection
        .collection<{ _id: string; enabled?: boolean }>(POLICIES)
        .find({ enabled: true }, { projection: { _id: 1 } })
        .toArray();
      const organizations = rows.map((row) => String(row._id));
      if (!organizations.length) return;
      await this.approvalRequests(organizations, now);
      await this.approvalOutcomes(organizations, now);
      await this.budgetAlerts(organizations, now);
    } catch (err) {
      reportJobFailure(err, 'governance_notifications');
      this.logger.error(`Governance notifications failed: ${(err as Error).name}`);
    } finally {
      this.running = false;
    }
  }

  private approvals() {
    return this.connection.collection<Notified>(APPROVALS);
  }

  /** True for the one caller that may send this notice. */
  private async claim(id: string, stamp: string, now: Date): Promise<boolean> {
    const result = await this.approvals().updateOne(
      { _id: id, [`notified.${stamp}`]: { $exists: false } },
      { $set: { [`notified.${stamp}`]: now } },
    );
    return result.modifiedCount === 1;
  }

  /** The organization's own active people with one of these roles. */
  private async peopleWith(organizationId: string, roles: string[]): Promise<string[]> {
    const users = await this.connection
      .collection('users')
      .find(
        { organizationId, roles: { $in: roles }, active: { $ne: false }, linkedLoginUserId: { $exists: false } },
        { projection: { _id: 1 } },
      )
      .limit(MAX_RECIPIENTS)
      .toArray();
    return users.map((u) => String(u._id));
  }

  /** Only ever an active account of that organization. */
  private async member(organizationId: string, userId: string) {
    if (!isValidObjectId(userId)) return null;
    return this.connection
      .collection('users')
      .findOne({ _id: new Types.ObjectId(userId), organizationId, active: { $ne: false } }, { projection: { name: 1, email: 1 } });
  }

  private async send(userId: string, organizationId: string, kind: 'system' | 'warning', title: string, description: string) {
    try {
      await this.notifications.create(userId, { kind, title, description, source: SOURCE }, organizationId);
    } catch (err) {
      this.logger.warn(`A governance notification couldn't be sent: ${(err as Error).name}`);
    }
  }

  /** To everyone who could decide it. Names the action, never its input. */
  private async approvalRequests(organizations: string[], now: Date): Promise<void> {
    const waiting = await this.approvals()
      .find({
        organizationId: { $in: organizations }, status: 'pending', expiresAt: { $gt: now },
        'notified.pending': { $exists: false },
      })
      .limit(BATCH)
      .toArray();
    for (const request of waiting) {
      if (!(await this.claim(request._id, 'pending', now))) continue;
      const requester = await this.member(request.organizationId, request.requestedBy);
      const roles = request.approverLevel === 'manager' ? ['owner', 'admin', 'manager'] : ['owner', 'admin'];
      const approvers = (await this.peopleWith(request.organizationId, roles)).filter(
        (id) => id !== request.requestedBy || request.allowSelfApproval === true,
      );
      const who = String(requester?.name ?? requester?.email ?? 'Someone');
      for (const userId of approvers) {
        await this.send(
          userId, request.organizationId, 'warning', 'Approval needed',
          `${who} needs approval to run “${request.tool}”. ${WHERE}`,
        );
      }
    }
  }

  /** To the person who asked: the decision, or that time ran out. */
  private async approvalOutcomes(organizations: string[], now: Date): Promise<void> {
    // As ApprovalsService and python-agent do when they next look.
    await this.approvals().updateMany(
      { organizationId: { $in: organizations }, open: true, expiresAt: { $lte: now } },
      { $set: { status: 'expired', open: false } },
    );
    const since = new Date(now.getTime() - RECENT_MS);
    for (const [status, outcome] of Object.entries(OUTCOMES)) {
      const rows = await this.approvals()
        .find({
          organizationId: { $in: organizations }, status,
          [outcome.stamp === 'expired' ? 'expiresAt' : 'decidedAt']: { $gte: since },
          [`notified.${outcome.stamp}`]: { $exists: false },
        })
        .limit(BATCH)
        .toArray();
      for (const request of rows) {
        if (!(await this.claim(request._id, outcome.stamp, now))) continue;
        if (!(await this.member(request.organizationId, request.requestedBy))) continue;
        await this.send(
          request.requestedBy, request.organizationId, status === 'approved' ? 'system' : 'warning', outcome.title,
          `Your request to run “${request.tool}” ${outcome.text} ${WHERE}`,
        );
      }
    }
  }

  /** To owners and admins, and to the person a personal budget is for. Provider
   * budgets are left out: customers are never shown provider names. */
  private async budgetAlerts(organizations: string[], now: Date): Promise<void> {
    const collection = this.connection.collection<Counter>(BUDGET_COUNTERS);
    const counters = await collection
      .find({
        organizationId: { $in: organizations }, scope: { $ne: 'provider' }, 'alerts.0': { $exists: true },
        updatedAt: { $gte: new Date(now.getTime() - RECENT_MS) },
        $expr: { $gt: [{ $size: { $setDifference: ['$alerts', { $ifNull: ['$notifiedAlerts', []] }] } }, 0] },
      })
      .limit(BATCH)
      .toArray();
    for (const counter of counters) {
      const fresh = counter.alerts.filter((t) => !(counter.notifiedAlerts ?? []).includes(t));
      if (!fresh.length) continue;
      const highest = Math.max(...fresh);
      const claimed = await collection.updateOne(
        { _id: counter._id, notifiedAlerts: { $ne: highest } },
        { $addToSet: { notifiedAlerts: { $each: fresh } } },
      );
      if (!claimed.modifiedCount) continue;
      const recipients = new Set(await this.peopleWith(counter.organizationId, ['owner', 'admin']));
      if (counter.scope === 'user' && (await this.member(counter.organizationId, counter.scopeId))) {
        recipients.add(counter.scopeId);
      }
      const name = BUDGET_NAMES[counter.scope] ?? counter.scope;
      const period = counter.periodKey === 'total' ? '' : ` for ${counter.periodKey}`;
      for (const userId of recipients) {
        await this.send(
          userId, counter.organizationId, 'warning',
          highest >= 100 ? 'AI budget limit reached' : 'AI budget warning',
          `A${/^[aeiou]/.test(name) ? 'n' : ''} ${name} AI budget has reached ${highest}% of its limit${period}. ${WHERE}`,
        );
      }
    }
  }
}
