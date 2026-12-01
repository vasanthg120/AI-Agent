// Budget and usage governance (6.3). Not a second billing system: nothing here
// prices anything or moves credits. ReservationService calls this around the
// wallet's own reserve, enlarge, settle and release, with the credits IT
// computed from the existing trusted pricing.
//
// Each budget period has one counter document:
//   { spentCredits, reservedCredits, spentTokens, holds: [{ requestId, credits, at }] }
// A hold is taken with a single conditional update, so concurrent requests can't
// take the same room twice, and the hold and the reserved total can't disagree.
//
// What a hard limit guarantees: a request is admitted only while its whole hold
// fits under the limit. A delegated run is capped at what its hold covers. A
// plain chat turn is not capped mid-call (the wallet doesn't cap it either), so
// one that costs more than its hold can pass the limit by that difference.
// Token limits are checked at admission; tokens can't be reserved in advance.

import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuditTrailService } from './audit-trail.service';
import {
  BUDGET_COUNTERS,
  BUDGETS,
  BudgetPeriod,
  BudgetScope,
  governanceEnabled,
  POLICIES,
} from './governance.constants';

export interface BudgetContext {
  organizationId: string;
  userId?: string;
  agentId?: string;
  workflowId?: string;
  /** The providers this request may spend with. */
  providers?: string[];
}

export interface Budget {
  _id: Types.ObjectId | string;
  organizationId: string;
  scope: BudgetScope;
  /** A user, agent, workflow or provider id; '' for the organization; '*' for every workflow. */
  scopeId: string;
  period: BudgetPeriod;
  limitCredits: number | null;
  limitTokens: number | null;
  alertThresholdPct: number;
  hardLimit: boolean;
  enabled: boolean;
  managedBy: 'organization' | 'platform';
}

interface Hold {
  requestId: string;
  credits: number;
  at: Date;
}

export interface BudgetCounter {
  _id: string;
  organizationId: string;
  budgetId: string;
  scope: BudgetScope;
  scopeId: string;
  periodKey: string;
  hardLimit: boolean;
  limitCredits: number | null;
  limitTokens: number | null;
  alertThresholdPct: number;
  spentCredits: number;
  reservedCredits: number;
  spentTokens: number;
  holds: Hold[];
  alerts: number[];
  updatedAt: Date;
}

export interface SettledGroup {
  provider: string;
  credits: number;
  tokens: number;
}

// The provider a request spends with unless it says otherwise.
export const DEFAULT_PROVIDERS = ['anthropic'];
const EPSILON = 1e-6;
const round = (value: number) => Math.round(value * 100) / 100;

const SCOPE_LABEL: Record<BudgetScope, string> = {
  organization: 'organization’s', user: 'your', agent: 'this agent’s', workflow: 'this workflow’s', provider: 'organization’s',
};
const PERIOD_LABEL: Record<BudgetPeriod, string> = { daily: 'daily', monthly: 'monthly', total: 'total' };

export function periodKey(period: BudgetPeriod, now: Date, timezone = 'UTC'): string {
  if (period === 'total') return 'total';
  let day: string;
  try {
    day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    day = now.toISOString().slice(0, 10);
  }
  return period === 'daily' ? day : day.slice(0, 7);
}

function budgetRefused(budget: Pick<Budget, 'scope' | 'period'>): HttpException {
  const period = budget.scope === 'workflow' ? '' : `${PERIOD_LABEL[budget.period]} `;
  return new HttpException(
    {
      code: 'BUDGET_LIMIT',
      message: `Your organization’s spending limit was reached: ${SCOPE_LABEL[budget.scope]} ${period}AI budget doesn’t have room for this request. Ask an administrator to review it.`,
      availableCredits: 0,
      requiredCredits: 0,
    },
    HttpStatus.PAYMENT_REQUIRED,
  );
}

@Injectable()
export class BudgetGovernanceService {
  private readonly logger = new Logger(BudgetGovernanceService.name);

  constructor(
    @InjectConnection() private connection: Connection,
    private audit: AuditTrailService,
  ) {}

  private counters() {
    return this.connection.collection<BudgetCounter>(BUDGET_COUNTERS);
  }

  /** The organization's policy when governance applies to it, else null. A read
   * failure throws: nothing is reserved without knowing the limits. */
  private async policy(organizationId: string) {
    if (!governanceEnabled() || !organizationId) return null;
    const policy = await this.connection
      .collection<{ _id: string; enabled?: boolean; maxWorkflowCredits?: number | null; budgetTimezone?: string }>(POLICIES)
      .findOne({ _id: organizationId });
    return policy?.enabled === true ? policy : null;
  }

  private async applicable(context: BudgetContext, maxWorkflowCredits: number | null | undefined): Promise<Budget[]> {
    const rows = await this.connection
      .collection<Budget>(BUDGETS)
      .find({ organizationId: context.organizationId, enabled: true })
      .toArray();
    const providers = context.providers ?? DEFAULT_PROVIDERS;
    const matching = rows.filter((b) => {
      if (b.scope === 'organization') return true;
      if (b.scope === 'user') return !!context.userId && b.scopeId === context.userId;
      if (b.scope === 'agent') return !!context.agentId && b.scopeId === context.agentId;
      if (b.scope === 'workflow') return !!context.workflowId && (b.scopeId === '*' || b.scopeId === context.workflowId);
      return providers.includes(b.scopeId);
    });
    if (context.workflowId && typeof maxWorkflowCredits === 'number' && maxWorkflowCredits > 0) {
      matching.push({
        _id: `policy-workflow:${context.organizationId}`, organizationId: context.organizationId, scope: 'workflow',
        scopeId: '*', period: 'total', limitCredits: maxWorkflowCredits, limitTokens: null, alertThresholdPct: 80,
        hardLimit: true, enabled: true, managedBy: 'organization',
      });
    }
    return matching;
  }

  private async ensureCounter(budget: Budget, context: BudgetContext, key: string): Promise<string> {
    // A rule for every workflow keeps one counter per workflow.
    const subject = budget.scope === 'workflow' ? context.workflowId! : budget.scopeId;
    const id = budget.scope === 'workflow' ? `${budget._id}:wf:${subject}` : `${budget._id}:${key}`;
    const limits = {
      hardLimit: budget.hardLimit,
      limitCredits: budget.limitCredits ?? null,
      limitTokens: budget.limitTokens ?? null,
      alertThresholdPct: budget.alertThresholdPct ?? 80,
    };
    try {
      await this.counters().updateOne(
        { _id: id },
        {
          // The limits as they are now: a changed budget applies at once.
          $set: limits,
          $setOnInsert: {
            organizationId: budget.organizationId, budgetId: String(budget._id), scope: budget.scope, scopeId: subject,
            periodKey: key, spentCredits: 0, reservedCredits: 0, spentTokens: 0, holds: [], alerts: [], updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      await this.counters().updateOne({ _id: id }, { $set: limits });
    }
    return id;
  }

  /** The conditions a hard limit puts on adding `credits` to a counter. */
  private roomFor(budget: Budget, credits: number): Record<string, unknown>[] {
    const conditions: Record<string, unknown>[] = [];
    if (typeof budget.limitCredits === 'number') {
      conditions.push({ $lte: [{ $add: ['$spentCredits', '$reservedCredits', credits] }, budget.limitCredits + EPSILON] });
    }
    if (typeof budget.limitTokens === 'number') conditions.push({ $lt: ['$spentTokens', budget.limitTokens] });
    return conditions;
  }

  /** Holds `credits` against every budget that applies, all or nothing. Throws a
   * 402 naming the limit that has no room. Repeating a requestId holds nothing more. */
  async admit(requestId: string, context: BudgetContext, credits: number, now = new Date()): Promise<void> {
    const policy = await this.policy(context.organizationId);
    if (!policy) return;
    const budgets = await this.applicable(context, policy.maxWorkflowCredits);
    if (!budgets.length) return;
    const taken: string[] = [];
    try {
      for (const budget of budgets) {
        const id = await this.ensureCounter(budget, context, periodKey(budget.period, now, policy.budgetTimezone));
        const conditions = budget.hardLimit ? this.roomFor(budget, credits) : [];
        const result = await this.counters().updateOne(
          {
            _id: id,
            'holds.requestId': { $ne: requestId },
            ...(conditions.length ? { $expr: { $and: conditions } } : {}),
          },
          { $inc: { reservedCredits: credits }, $push: { holds: { requestId, credits, at: now } }, $set: { updatedAt: now } },
        );
        if (result.modifiedCount) {
          taken.push(id);
          continue;
        }
        if (await this.counters().findOne({ _id: id, 'holds.requestId': requestId }, { projection: { _id: 1 } })) continue;
        await this.audit.record(context.organizationId, 'budget_refused', {
          actorUserId: context.userId, correlationId: requestId, agentId: context.agentId, outcome: 'blocked',
          category: budget.scope, reason: `${budget.period} ${budget.scope} budget has no room`,
          details: { budgetId: String(budget._id), requestedCredits: String(credits), workflowId: context.workflowId ?? '' },
        });
        throw budgetRefused(budget);
      }
    } catch (err) {
      await Promise.all(taken.map((id) => this.dropHold(id, requestId)));
      throw err;
    }
    await this.audit.record(context.organizationId, 'budget_reserved', {
      actorUserId: context.userId, correlationId: requestId, agentId: context.agentId, outcome: 'reserved',
      details: { credits: String(credits), budgets: String(budgets.length), workflowId: context.workflowId ?? '' },
    });
  }

  private holding(requestId: string): Promise<BudgetCounter[]> {
    return this.counters().find({ 'holds.requestId': requestId }).toArray();
  }

  /** Removes one hold and its credits from the reserved total, once. */
  private async dropHold(counterId: string, requestId: string, spend?: { credits: number; tokens: number }): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const counter = await this.counters().findOne({ _id: counterId });
      const hold = counter?.holds.find((h) => h.requestId === requestId);
      if (!hold) return false;
      // Matching the amount too: it may be being enlarged right now.
      const result = await this.counters().updateOne(
        { _id: counterId, holds: { $elemMatch: { requestId, credits: hold.credits } } },
        {
          $inc: {
            reservedCredits: -hold.credits,
            ...(spend ? { spentCredits: spend.credits, spentTokens: spend.tokens } : {}),
          },
          $pull: { holds: { requestId } },
          $set: { updatedAt: new Date() },
        },
      );
      if (result.modifiedCount) return true;
    }
    throw new Error(`budget hold ${requestId} kept changing`);
  }

  private async resize(counter: BudgetCounter, requestId: string, delta: number, guard: boolean): Promise<boolean> {
    const hold = counter.holds.find((h) => h.requestId === requestId);
    if (!hold) return false;
    const conditions: Record<string, unknown>[] = [];
    if (guard && counter.hardLimit && counter.limitCredits !== null) {
      conditions.push({ $lte: [{ $add: ['$spentCredits', '$reservedCredits', delta] }, counter.limitCredits + EPSILON] });
    }
    const next = Math.max(round(hold.credits + delta), 0);
    const result = await this.counters().updateOne(
      {
        _id: counter._id,
        holds: { $elemMatch: { requestId, credits: hold.credits } },
        ...(conditions.length ? { $expr: { $and: conditions } } : {}),
      },
      { $inc: { reservedCredits: next - hold.credits }, $set: { 'holds.$.credits': next, updatedAt: new Date() } },
    );
    return result.modifiedCount > 0;
  }

  /** Before a hold is enlarged for a delegated execution: how much of `wanted`
   * every hard budget has room for, now held. Never more than `wanted`. With no
   * budget holding this request, all of it. */
  async extend(requestId: string, wanted: number): Promise<number> {
    if (!governanceEnabled() || wanted <= 0) return wanted;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const counters = await this.holding(requestId);
      if (!counters.length) return wanted;
      const room = counters.reduce(
        (least, c) =>
          c.hardLimit && c.limitCredits !== null
            ? Math.min(least, c.limitCredits - c.spentCredits - c.reservedCredits)
            : least,
        wanted,
      );
      const grant = Math.max(Math.floor(room * 100 + EPSILON) / 100, 0);
      if (grant <= 0) return 0;
      const taken: BudgetCounter[] = [];
      let complete = true;
      for (const counter of counters) {
        if (await this.resize(counter, requestId, grant, true)) taken.push(counter);
        else {
          complete = false;
          break;
        }
      }
      if (complete) return grant;
      await this.shrinkCounters(taken.map((c) => c._id), requestId, grant);
    }
    return 0;
  }

  private async shrinkCounters(ids: string[], requestId: string, by: number): Promise<void> {
    for (const id of ids) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const counter = await this.counters().findOne({ _id: id });
        if (!counter || !counter.holds.some((h) => h.requestId === requestId)) break;
        if (await this.resize(counter, requestId, -by, false)) break;
      }
    }
  }

  /** Gives back part of a hold the wallet didn't take. */
  async shrink(requestId: string, by: number): Promise<void> {
    if (!governanceEnabled() || by <= 0) return;
    await this.shrinkCounters((await this.holding(requestId)).map((c) => c._id), requestId, round(by));
  }

  /** The charge the billing engine made, recorded against the budgets that held
   * this request. A provider budget takes only that provider's share. Safe to
   * repeat: a hold is settled once. A hold left behind while governance was off
   * is reconciled by the reservation sweep once it is on again. */
  async settle(requestId: string, creditsCharged: number, groups: SettledGroup[]): Promise<void> {
    if (!governanceEnabled()) return;
    const counters = await this.holding(requestId);
    for (const counter of counters) {
      const mine = counter.scope === 'provider' ? groups.filter((g) => g.provider === counter.scopeId) : groups;
      const spend = {
        credits: counter.scope === 'provider' ? round(mine.reduce((sum, g) => sum + g.credits, 0)) : creditsCharged,
        tokens: mine.reduce((sum, g) => sum + g.tokens, 0),
      };
      if (!(await this.dropHold(counter._id, requestId, spend))) continue;
      await this.alert(counter._id, requestId);
    }
    if (counters.length) {
      await this.audit.record(counters[0].organizationId, 'budget_settled', {
        correlationId: requestId, outcome: 'settled',
        details: { credits: String(creditsCharged), tokens: String(groups.reduce((s, g) => s + g.tokens, 0)) },
      });
    }
  }

  async release(requestId: string): Promise<void> {
    if (!governanceEnabled()) return;
    const counters = await this.holding(requestId);
    let dropped = false;
    for (const counter of counters) dropped = (await this.dropHold(counter._id, requestId)) || dropped;
    if (dropped) {
      await this.audit.record(counters[0].organizationId, 'budget_released', { correlationId: requestId, outcome: 'released' });
    }
  }

  /** Each threshold is announced once per period. */
  private async alert(counterId: string, requestId: string): Promise<void> {
    const counter = await this.counters().findOne({ _id: counterId });
    if (!counter) return;
    const used = Math.max(
      counter.limitCredits ? (counter.spentCredits / counter.limitCredits) * 100 : 0,
      counter.limitTokens ? (counter.spentTokens / counter.limitTokens) * 100 : 0,
    );
    for (const threshold of [...new Set([counter.alertThresholdPct, 100])]) {
      if (used + EPSILON < threshold) continue;
      const first = await this.counters().updateOne({ _id: counterId, alerts: { $ne: threshold } }, { $push: { alerts: threshold } });
      if (!first.modifiedCount) continue;
      this.logger.warn(`Budget alert: counter ${counterId} reached ${threshold}% (org ${counter.organizationId})`);
      await this.audit.record(counter.organizationId, 'budget_alert', {
        correlationId: requestId, outcome: threshold >= 100 ? 'limit_reached' : 'threshold_reached', category: counter.scope,
        details: { budgetId: counter.budgetId, thresholdPct: String(threshold), period: counter.periodKey },
      });
    }
  }

  /** Holds older than `olderThan`, for the reservation sweep to reconcile. */
  async staleHoldRequestIds(olderThan: Date, limit = 200): Promise<string[]> {
    if (!governanceEnabled()) return [];
    const rows = await this.counters().find({ 'holds.at': { $lt: olderThan } }).limit(limit).toArray();
    return [...new Set(rows.flatMap((c) => c.holds.filter((h) => h.at < olderThan).map((h) => h.requestId)))];
  }
}
