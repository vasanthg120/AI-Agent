// Setting budgets and reading usage (6.3). Enforcement is
// budget-governance.service.ts.

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { AuditTrailService } from './audit-trail.service';
import { Budget, BudgetCounter, DEFAULT_PROVIDERS, periodKey } from './budget-governance.service';
import { BudgetDto } from './dto/agent-governance.dto';
import { BUDGET_COUNTERS, BUDGETS, BudgetScope, ORGANIZATION_BUDGET_SCOPES, POLICIES } from './governance.constants';

@Injectable()
export class BudgetsAdminService {
  private indexed = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private audit: AuditTrailService,
  ) {}

  private budgets() {
    return this.connection.collection<Budget>(BUDGETS);
  }

  private counters() {
    return this.connection.collection<BudgetCounter>(BUDGET_COUNTERS);
  }

  private async ensureIndexes(): Promise<void> {
    if (this.indexed) return;
    await Promise.all([
      this.budgets().createIndex({ organizationId: 1, scope: 1, scopeId: 1, period: 1 }, { unique: true }),
      this.counters().createIndex({ organizationId: 1, updatedAt: -1 }),
      this.counters().createIndex({ 'holds.requestId': 1 }),
    ]);
    this.indexed = true;
  }

  /** `platform` is the Admin-haive side, the only one that sees provider names. */
  private scopes(platform: boolean): BudgetScope[] {
    return platform ? ['provider'] : ORGANIZATION_BUDGET_SCOPES;
  }

  private async validate(organizationId: string, dto: BudgetDto, platform: boolean) {
    if (!this.scopes(platform).includes(dto.scope)) throw new BadRequestException('That kind of budget can’t be set here.');
    if (dto.limitCredits == null && dto.limitTokens == null) {
      throw new BadRequestException('Give a credit limit, a token limit or both.');
    }
    if ((dto.scope === 'workflow') !== (dto.period === 'total')) {
      throw new BadRequestException('A workflow budget is a total for the workflow; every other budget is daily or monthly.');
    }
    let scopeId = (dto.scopeId ?? '').trim();
    if (dto.scope === 'organization') scopeId = '';
    else if (dto.scope === 'workflow') {
      scopeId = scopeId || '*';
      if (scopeId !== '*' && !/^wf-[0-9a-f]{32}$/.test(scopeId)) throw new BadRequestException('Unknown workflow.');
    } else if (dto.scope === 'user') {
      const user = isValidObjectId(scopeId)
        ? await this.connection.collection('users').findOne({ _id: new Types.ObjectId(scopeId), organizationId }, { projection: { _id: 1 } })
        : null;
      if (!user) throw new NotFoundException('That person wasn’t found.');
    } else if (dto.scope === 'agent') {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(scopeId)) throw new BadRequestException('Choose an agent.');
    } else if (!/^[a-z0-9_-]{2,40}$/.test(scopeId)) {
      throw new BadRequestException('Name the provider.');
    }
    return {
      organizationId,
      scope: dto.scope,
      scopeId,
      period: dto.period,
      limitCredits: dto.limitCredits ?? null,
      limitTokens: dto.limitTokens ?? null,
      alertThresholdPct: dto.alertThresholdPct ?? 80,
      hardLimit: dto.hardLimit !== false,
      enabled: dto.enabled !== false,
      managedBy: platform ? ('platform' as const) : ('organization' as const),
    };
  }

  async list(organizationId: string, platform = false) {
    const rows = await this.budgets()
      .find({ organizationId, scope: { $in: this.scopes(platform) } })
      .sort({ scope: 1, scopeId: 1 })
      .toArray();
    return rows.map(({ _id, ...rest }) => ({ id: String(_id), ...rest }));
  }

  private async record(organizationId: string, actorUserId: string, outcome: string, budget: object, id: string) {
    await this.audit.append(organizationId, 'budget_changed', {
      actorUserId, outcome, details: { budgetId: id, budget: JSON.stringify(budget) },
    });
  }

  private async save(organizationId: string, actorUserId: string, dto: BudgetDto, platform: boolean, id?: string) {
    await this.ensureIndexes();
    const values = await this.validate(organizationId, dto, platform);
    const _id = id ? new Types.ObjectId(id) : new Types.ObjectId();
    const duplicate = await this.budgets().findOne({
      organizationId, scope: values.scope, scopeId: values.scopeId, period: values.period, _id: { $ne: _id },
    });
    if (duplicate) throw new ConflictException('There is already a budget for that. Change it instead.');
    await this.record(organizationId, actorUserId, id ? 'updated' : 'created', values, String(_id));
    try {
      await this.budgets().updateOne({ _id, organizationId }, { $set: { ...values, updatedBy: actorUserId, updatedAt: new Date() } as Partial<Budget> }, { upsert: true });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw new ConflictException('There is already a budget for that. Change it instead.');
      throw err;
    }
    // Counters in use take the new limits at once, not only at their next request.
    await this.counters().updateMany(
      { organizationId, budgetId: String(_id) },
      { $set: { limitCredits: values.limitCredits, limitTokens: values.limitTokens, hardLimit: values.hardLimit, alertThresholdPct: values.alertThresholdPct } },
    );
    return { id: String(_id), ...values };
  }

  /** The platform routes take the organization from the path, so it must exist. */
  private async assertOrganization(organizationId: string): Promise<void> {
    const found = await this.connection
      .collection('organizations')
      .findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { _id: 1 } });
    if (!found) throw new NotFoundException('That organization wasn’t found.');
  }

  async create(organizationId: string, actorUserId: string, dto: BudgetDto, platform = false) {
    if (platform) await this.assertOrganization(organizationId);
    return this.save(organizationId, actorUserId, dto, platform);
  }

  private async own(organizationId: string, id: string, platform: boolean): Promise<Budget> {
    const budget = isValidObjectId(id)
      ? await this.budgets().findOne({ _id: new Types.ObjectId(id), organizationId, scope: { $in: this.scopes(platform) } })
      : null;
    if (!budget) throw new NotFoundException('That budget wasn’t found.');
    return budget;
  }

  async update(organizationId: string, actorUserId: string, id: string, dto: BudgetDto, platform = false) {
    await this.own(organizationId, id, platform);
    return this.save(organizationId, actorUserId, dto, platform, id);
  }

  async remove(organizationId: string, actorUserId: string, id: string, platform = false) {
    const budget = await this.own(organizationId, id, platform);
    const { _id, ...values } = budget;
    await this.record(organizationId, actorUserId, 'removed', values, String(_id));
    await this.budgets().deleteOne({ _id, organizationId });
    return { removed: true };
  }

  /** Where each budget stands in its current period, with the alerts reached.
   * Credits and tokens only: no provider cost, which stays platform-admin-only. */
  async usage(organizationId: string, platform = false) {
    const policy = await this.connection.collection<{ _id: string; budgetTimezone?: string }>(POLICIES).findOne({ _id: organizationId });
    const now = new Date();
    const rows = await this.list(organizationId, platform);
    return Promise.all(
      rows.map(async (budget) => {
        const key = periodKey(budget.period, now, policy?.budgetTimezone);
        const counters = await this.counters()
          .find(
            budget.scope === 'workflow'
              ? { organizationId, budgetId: budget.id }
              : { _id: `${budget.id}:${key}`, organizationId },
          )
          .sort({ updatedAt: -1 })
          .limit(budget.scope === 'workflow' ? 20 : 1)
          .toArray();
        const periods = counters.map((c) => ({
          scopeId: c.scopeId,
          periodKey: c.periodKey,
          spentCredits: Math.round(c.spentCredits * 100) / 100,
          reservedCredits: Math.round(c.reservedCredits * 100) / 100,
          spentTokens: c.spentTokens,
          usedPct: Math.round(
            Math.max(
              budget.limitCredits ? (c.spentCredits / budget.limitCredits) * 100 : 0,
              budget.limitTokens ? (c.spentTokens / budget.limitTokens) * 100 : 0,
            ),
          ),
          alerts: c.alerts,
          // Null where there is no such limit.
          remainingCredits:
            budget.limitCredits == null ? null : Math.max(Math.round((budget.limitCredits - c.spentCredits - c.reservedCredits) * 100) / 100, 0),
          remainingTokens: budget.limitTokens == null ? null : Math.max(budget.limitTokens - c.spentTokens, 0),
        }));
        const row = { ...budget, periodKey: key, periods };
        // Only requests for these providers are checked against a provider budget
        // as they start. Another provider's budget counts spend only for requests
        // that held it, so its figures can't be relied on.
        return budget.scope === 'provider' ? { ...row, enforcedAtStart: DEFAULT_PROVIDERS.includes(budget.scopeId) } : row;
      }),
    );
  }

  /** Whether the organization's limits are in force at all, for the platform
   * screen: a budget does nothing until both switches are on. */
  async platformStatus(organizationId: string) {
    await this.assertOrganization(organizationId);
    const policy = await this.connection.collection<{ _id: string; enabled?: boolean }>(POLICIES).findOne({ _id: organizationId });
    return { policyEnabled: policy?.enabled === true };
  }
}
