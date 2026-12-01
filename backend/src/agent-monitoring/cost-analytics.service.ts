// 7.3: tokens, provider cost, customer credits, and where they don't match.
//
// Two different kinds of money, never added together:
// * PROVIDER COST (USD) is the estimate python-agent stored on each model call
//   (agent_executions.costUsd): what a provider charges this platform. It is
//   not the provider's invoice, and not what a customer pays.
// * CUSTOMER CREDITS come only from billing's own records: the AI_USAGE ledger
//   for what was charged, credit_reservations for holds.
// Each model call is one row, counted once. Sub-agent rows are never also
// rolled into a parent's figure. Everything here only reads.

import { Injectable } from '@nestjs/common';
import { CostQueryDto } from './dto/monitoring-query.dto';
import { RUNS } from './monitoring.constants';
import { between, countIf, dayOf, Document, MonitoringData, ObjectId, Range, resolveRange, round, sumOf } from './monitoring.data';

const USAGE = 'agent_executions';
const RESERVATIONS = 'credit_reservations';
const LEDGER = 'wallet_transactions';
const WORKFLOWS = 'agent_workflows';
const DELEGATED = 'delegated_executions';
const PROVIDER_ACCOUNTS = 'provider_accounts';

const TOP = 100;
const MAX_WORKFLOWS = 2000;
/** Requests compared in one reconciliation. Past this the result says so. */
export const MAX_RECONCILED = 20_000;
const MAX_ISSUES_PER_TYPE = 100;
const CREDIT_TOLERANCE = 0.01;
const STUCK_AFTER_MS = 10 * 60_000;

const FAILED = { $eq: ['$success', false] };
const when = (condition: unknown, value: unknown) => ({ $sum: { $cond: [condition, value, 0] } });
const TOKENS = { $add: [{ $ifNull: ['$inputTokens', 0] }, { $ifNull: ['$outputTokens', 0] }] };

/** One shape for every provider's usage: the fields every call row carries.
 * Cache writes and reads are input the provider reports apart from
 * inputTokens, so they are their own columns. */
const USAGE_SUMS: Document = {
  calls: { $sum: 1 },
  failedCalls: countIf(FAILED),
  inputTokens: sumOf('$inputTokens'),
  outputTokens: sumOf('$outputTokens'),
  cacheReadInputTokens: sumOf('$cacheReadInputTokens'),
  cacheWriteInputTokens: sumOf('$cacheCreationInputTokens'),
  reasoningTokens: sumOf('$reasoningTokens'),
  providerCostUsd: sumOf('$costUsd'),
  // Calls with no cost estimate: the cost above is missing them.
  unpricedCalls: countIf({ $eq: [{ $ifNull: ['$costUsd', null] }, null] }),
  // Calls with no token counts at all: the totals above are missing them.
  callsWithoutUsage: countIf({ $eq: [TOKENS, 0] }),
};

type Breakdown = 'totals' | 'providers' | 'models' | 'daily' | 'monthly' | 'levels' | 'failed';

const clean = <T extends Document>(row: T) => ({
  ...row,
  totalTokens: (row.inputTokens ?? 0) + (row.outputTokens ?? 0),
  providerCostUsd: round(row.providerCostUsd ?? 0),
});

export interface ReconciliationIssue {
  type:
    | 'usage_without_reservation'
    | 'released_with_usage'
    | 'settled_without_ledger'
    | 'ledger_amount_mismatch'
    | 'usage_after_settlement'
    | 'ledger_without_usage'
    | 'stuck_reservation';
  requestId: string;
  organizationId: string;
  detail: Record<string, unknown>;
}

@Injectable()
export class CostAnalyticsService {
  constructor(private readonly data: MonitoringData) {}

  private usageMatch(query: CostQueryDto, range: Range): Document {
    const match: Document = { kind: 'llm', occurredAt: between(range) };
    for (const key of ['organizationId', 'userId', 'provider', 'model'] as const) {
      if (query[key]) match[key] = query[key];
    }
    return match;
  }

  private by(match: Document, id: unknown) {
    return this.data.aggregate(USAGE, [
      { $match: match },
      { $group: { _id: id, ...USAGE_SUMS } },
      { $sort: { providerCostUsd: -1 } },
      { $limit: TOP },
    ]);
  }

  /** The breakdowns whose keys have few values (provider, model, day, level),
   * from one read of the calls. The rows are grouped once by all of those keys
   * and the groups are then added up inside the database. Every figure is a sum
   * or a count, so adding groups gives exactly what grouping the rows again
   * would. Nothing is stored, so late and corrected usage rows are in the next
   * read.
   *
   * Organizations and users are read on their own: as keys here they would make
   * nearly one group per row. */
  private async breakdown(match: Document): Promise<Record<Breakdown, Document[]>> {
    const add = (id: unknown, sort: Document = { providerCostUsd: -1, _id: 1 }, limit = TOP): Document[] => [
      { $group: { _id: id, ...rollup() } },
      { $sort: sort },
      { $limit: limit },
    ];
    const [result] = await this.data.aggregate(USAGE, [
      { $match: match },
      {
        $group: {
          _id: {
            provider: { $ifNull: ['$provider', 'unknown'] },
            model: { $ifNull: ['$model', 'unknown'] },
            day: dayOf('$occurredAt'),
            // A sub-agent's calls carry its id and depth; everything else is
            // the execution's own.
            level: { $cond: [{ $gt: [{ $ifNull: ['$delegationDepth', 0] }, 0] }, 'sub_agent', 'parent'] },
            failed: { $eq: ['$success', false] },
          },
          ...USAGE_SUMS,
        },
      },
      {
        $facet: {
          totals: add(null),
          providers: add('$_id.provider'),
          models: add({ provider: '$_id.provider', model: '$_id.model' }),
          daily: add('$_id.day', { _id: 1 }, 100),
          monthly: add({ $substrCP: ['$_id.day', 0, 7] }, { _id: 1 }, 12),
          levels: add('$_id.level'),
          failed: [{ $match: { '_id.failed': true } }, ...add(null)],
        },
      },
    ]);
    return result as unknown as Record<Breakdown, Document[]>;
  }

  summary(query: CostQueryDto) {
    return this.data.cached('cost', query, () => this.load(query));
  }

  private async load(query: CostQueryDto) {
    const range = resolveRange(query);
    const match = this.usageMatch(query, range);

    const [breakdown, organizations, users, attribution, workflows, retries, billing, credits, providerCostComparison] = await Promise.all([
      this.breakdown(match),
      this.by(match, '$organizationId'),
      this.by(match, '$userId'),
      this.attribution(match),
      this.workflows(query, range, match),
      this.retryUsage(query, range),
      this.billingCoverage(match),
      this.credits(query, range),
      query.organizationId || query.userId ? null : this.estimatedVersusActual(),
    ]);
    const { totals, providers, models, daily, monthly, levels, failed } = breakdown;
    const [organizationNames, userNames] = await Promise.all([
      this.data.organizationNames(organizations.map((r) => r._id)),
      this.data.userNames(users.map((r) => r._id)),
    ]);

    const named = (key: string) => (r: Document) => {
      const { _id, ...rest } = r;
      return { [key]: _id ?? '', ...clean(rest) };
    };

    return {
      range,
      totals: totals[0] ? named('key')(totals[0]) : null,
      byProvider: providers.map(named('provider')),
      byModel: models.map((r) => ({ ...r._id, ...clean({ ...r, _id: undefined }) })),
      byOrganization: organizations.map((r) => ({
        organizationName: organizationNames.get(r._id) ?? '',
        ...named('organizationId')(r),
      })),
      byUser: users.map((r) => ({ userName: userNames.get(r._id) ?? '', ...named('userId')(r) })),
      daily: daily.map(named('date')),
      monthly: monthly.map(named('month')),
      byExecutionLevel: levels.map(named('level')),
      failedCallUsage: failed[0] ? named('key')(failed[0]) : null,
      retryUsage: retries,
      byAgent: attribution.agents,
      bySpecialist: attribution.specialists,
      byWorkflow: workflows,
      // Provider cost by what billing did with the request it belongs to.
      billingCoverage: billing,
      // Customer credits. Not provider cost, and not affected by provider or
      // model filters: billing records neither per hold.
      customerCredits: credits,
      providerCostComparison,
      cachedOutputTokens: null,
      notes: [
        'Provider cost is an estimate from stored per-call rates, not a provider invoice.',
        'No provider in use reports cached output tokens.',
        'Dates are grouped in UTC.',
      ],
    };
  }

  /** Cost by the agent chosen for the execution and by specialist. Usage from
   * before monitoring was on has no execution record to name an agent. */
  private async attribution(match: Document) {
    const [result] = await this.data.heavy(USAGE, [
      { $match: match },
      {
        $group: {
          _id: { requestId: '$requestId', organizationId: '$organizationId', agent: '$agentInstanceId' },
          ...USAGE_SUMS,
        },
      },
      { $lookup: { from: RUNS, localField: '_id.requestId', foreignField: 'executionId', as: 'runs' } },
      {
        $addFields: {
          // Only the same organization's record may name the usage.
          run: { $first: { $filter: { input: '$runs', cond: { $eq: ['$$this.organizationId', '$_id.organizationId'] } } } },
        },
      },
      {
        $addFields: {
          instance: {
            $first: {
              $filter: {
                input: { $objectToArray: { $ifNull: ['$run.agents', {}] } },
                cond: { $eq: ['$$this.k', '$_id.agent'] },
              },
            },
          },
        },
      },
      {
        $facet: {
          agents: [
            { $group: { _id: { $ifNull: ['$run.agentId', null] }, ...rollup() } },
            { $sort: { providerCostUsd: -1 } },
            { $limit: TOP },
          ],
          specialists: [
            { $match: { 'instance.v.specialist': { $nin: [null, ''] } } },
            { $group: { _id: '$instance.v.specialist', ...rollup() } },
            { $sort: { providerCostUsd: -1 } },
            { $limit: TOP },
          ],
        },
      },
    ]);
    const names = await this.data.agentNames((result?.agents ?? []).map((r: Document) => r._id));
    return {
      agents: (result?.agents ?? []).map(({ _id, ...r }: Document) => ({
        agentId: _id,
        agentName: _id ? (names.get(_id) ?? _id) : 'Not attributed (no monitoring record)',
        ...clean(r),
      })),
      specialists: (result?.specialists ?? []).map(({ _id, ...r }: Document) => ({ specialist: _id, ...clean(r) })),
    };
  }

  private async workflows(query: CostQueryDto, range: Range, match: Document) {
    const workflows = await this.data
      .collection(WORKFLOWS)
      .find(
        {
          ...(query.organizationId ? { organizationId: query.organizationId } : {}),
          // Workflow times are epoch seconds.
          createdAt: { $lt: range.to.getTime() / 1000 },
          updatedAt: { $gte: range.from.getTime() / 1000 },
        },
        // Never the goal or a result.
        { projection: { _id: 1, organizationId: 1, status: 1, 'segments.requestId': 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(MAX_WORKFLOWS)
      .toArray();
    const workflowOf = new Map<string, Document>();
    for (const workflow of workflows) {
      for (const segment of workflow.segments ?? []) workflowOf.set(String(segment.requestId), workflow);
    }
    if (!workflowOf.size) return [];
    const rows = await this.data.aggregate(USAGE, [
      { $match: { ...match, requestId: { $in: [...workflowOf.keys()] } } },
      { $group: { _id: { requestId: '$requestId', organizationId: '$organizationId' }, ...USAGE_SUMS } },
    ]);
    const totals = new Map<string, Document>();
    for (const { _id, ...row } of rows) {
      const workflow = workflowOf.get(_id.requestId)!;
      if (workflow.organizationId !== _id.organizationId) continue;
      const key = String(workflow._id);
      const total = totals.get(key) ?? { workflowId: key, organizationId: workflow.organizationId, status: workflow.status };
      for (const [field, value] of Object.entries(row)) total[field] = (total[field] ?? 0) + (value as number);
      totals.set(key, total);
    }
    return [...totals.values()].map(clean).sort((a, b) => b.providerCostUsd - a.providerCostUsd).slice(0, TOP);
  }

  /** Calls that had to be repeated, from delegated and workflow runs' spend
   * records. Retries inside a plain chat turn aren't recorded separately. */
  private async retryUsage(query: CostQueryDto, range: Range) {
    const [row] = await this.data.aggregate(DELEGATED, [
      {
        $match: {
          completedAt: between(range),
          ...(query.organizationId ? { organizationId: query.organizationId } : {}),
          ...(query.userId ? { userId: query.userId } : {}),
        },
      },
      { $unwind: '$calls' },
      { $match: { $or: [{ 'calls.retries': { $gt: 0 } }, { 'calls.unconfirmedAttempts': { $gt: 0 } }] } },
      {
        $group: {
          _id: null,
          retriedCalls: { $sum: 1 },
          retries: sumOf('$calls.retries'),
          costOfRetriedCallsUsd: sumOf('$calls.costUsd'),
          // Part of the above that is a hold for attempts a provider may have billed.
          unconfirmedUpperBoundUsd: sumOf('$calls.unconfirmedCostUsd'),
        },
      },
    ]);
    const { _id, ...rest } = row ?? { _id: null, retriedCalls: 0, retries: 0, costOfRetriedCallsUsd: 0, unconfirmedUpperBoundUsd: 0 };
    return { ...rest, scope: 'delegated_and_workflow_runs_only' };
  }

  private async billingCoverage(match: Document) {
    const rows = await this.data.heavy(USAGE, [
      { $match: match },
      { $group: { _id: '$requestId', ...USAGE_SUMS } },
      { $lookup: { from: RESERVATIONS, localField: '_id', foreignField: 'requestId', as: 'reservations' } },
      {
        $addFields: {
          bucket: {
            $cond: [
              { $in: [{ $ifNull: ['$_id', ''] }, ['']] },
              'no_request_id',
              { $ifNull: [{ $first: '$reservations.status' }, 'no_reservation'] },
            ],
          },
        },
      },
      { $group: { _id: '$bucket', requests: { $sum: 1 }, ...rollup() } },
    ]);
    const meaning: Record<string, { label: string; billed: 'billed' | 'in_progress' | 'unbilled' | 'unmetered' }> = {
      settled: { label: 'Settled (charged to the customer)', billed: 'billed' },
      pending: { label: 'Hold still open', billed: 'in_progress' },
      settling: { label: 'Being settled', billed: 'in_progress' },
      released: { label: 'Hold released (provider cost, nothing charged)', billed: 'unbilled' },
      no_reservation: { label: 'No billing record', billed: 'unmetered' },
      no_request_id: { label: 'Not metered (no request id)', billed: 'unmetered' },
    };
    return rows
      .map(({ _id, requests, ...r }) => ({
        bucket: _id as string,
        ...(meaning[_id as string] ?? { label: String(_id), billed: 'unmetered' as const }),
        // Calls without a request id fall in one group, so requests can't be counted.
        requests: _id === 'no_request_id' ? null : requests,
        ...clean(r),
      }))
      .sort((a, b) => b.providerCostUsd - a.providerCostUsd);
  }

  private async credits(query: CostQueryDto, range: Range) {
    const keys = query.organizationId ? await this.data.walletKeys(query.organizationId) : null;
    // A reservation's _id carries its creation time, so no new index is needed.
    const created = {
      _id: {
        $gte: ObjectId.createFromTime(Math.floor(range.from.getTime() / 1000)),
        $lt: ObjectId.createFromTime(Math.ceil(range.to.getTime() / 1000)),
      },
      ...(keys ? { organizationId: { $in: keys } } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
    };
    const ledgerMatch = {
      type: 'AI_USAGE',
      createdAt: between(range),
      ...(keys ? { organizationId: { $in: keys } } : {}),
      ...(query.userId ? { createdBy: query.userId } : {}),
    };
    const [holds, [charged], chargedDaily] = await Promise.all([
      this.data.aggregate(RESERVATIONS, [
        { $match: created },
        { $group: { _id: '$status', count: { $sum: 1 }, held: sumOf('$estimatedCredits'), settled: sumOf('$settledCredits') } },
      ]),
      this.data.aggregate(LEDGER, [
        { $match: ledgerMatch },
        { $group: { _id: null, transactions: { $sum: 1 }, credits: { $sum: { $abs: '$amountCredits' } } } },
      ]),
      this.data.aggregate(LEDGER, [
        { $match: ledgerMatch },
        { $group: { _id: dayOf('$createdAt'), credits: { $sum: { $abs: '$amountCredits' } } } },
        { $sort: { _id: 1 } },
      ]),
    ]);
    const of = (status: string) => holds.find((h) => h._id === status);
    const sum = (statuses: string[], field: 'held' | 'settled' | 'count') =>
      round(statuses.reduce((total, s) => total + ((of(s)?.[field] as number) ?? 0), 0), 2);
    return {
      // The ledger: what customers were actually charged in the range.
      charged: { credits: round((charged?.credits as number) ?? 0, 2), transactions: (charged?.transactions as number) ?? 0 },
      chargedDaily: chargedDaily.map((r) => ({ date: r._id as string, credits: round(r.credits, 2) })),
      // Holds opened in the range, by where they are now. A hold is not a charge.
      reserved: { openHolds: sum(['pending', 'settling'], 'count'), openHeldCredits: sum(['pending', 'settling'], 'held') },
      settled: { reservations: sum(['settled'], 'count'), settledCredits: sum(['settled'], 'settled') },
      released: { reservations: sum(['released'], 'count'), releasedHeldCredits: sum(['released'], 'held') },
    };
  }

  /** The only provider-reported cost there is: a month-to-date total per
   * provider, where its usage-cost sync works (provider finance). It can't be
   * split by organization, model or agent. */
  async estimatedVersusActual(now = new Date()) {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [estimated, accounts] = await Promise.all([
      this.data.aggregate(USAGE, [
        { $match: { kind: 'llm', occurredAt: { $gte: monthStart, $lte: now } } },
        { $group: { _id: { $ifNull: ['$provider', 'unknown'] }, cost: sumOf('$costUsd') } },
      ]),
      this.data
        .collection(PROVIDER_ACCOUNTS)
        .find({}, { projection: { provider: 1, lastProviderReportedCostThisMonth: 1, lastUsageCostSyncAt: 1 } })
        .toArray(),
    ]);
    const providers = [...new Set([...estimated.map((e) => String(e._id)), ...accounts.map((a) => String(a.provider))])];
    return {
      period: 'month_to_date',
      monthStart,
      providers: providers.map((provider) => {
        const account = accounts.find((a) => a.provider === provider);
        // A figure synced last month is not this month's.
        const current = !!account?.lastUsageCostSyncAt && new Date(account.lastUsageCostSyncAt) >= monthStart;
        const actual = current ? (account!.lastProviderReportedCostThisMonth ?? null) : null;
        const estimate = round((estimated.find((e) => e._id === provider)?.cost as number) ?? 0);
        return {
          provider,
          estimatedCostUsd: estimate,
          actualCostUsd: actual,
          actualAsOf: actual === null ? null : account!.lastUsageCostSyncAt,
          differenceUsd: actual === null ? null : round(actual - estimate),
        };
      }),
    };
  }

  /** Requests whose usage and billing records don't agree. Reports only: it
   * never changes a reservation, a wallet or the ledger. */
  async reconcile(query: CostQueryDto) {
    return this.data.cached('reconciliation', query, () => this.runReconciliation(query));
  }

  private async runReconciliation(query: CostQueryDto) {
    const range = resolveRange(query);
    const match = { ...this.usageMatch(query, range), requestId: { $nin: ['', null] } };
    const compared = await this.data.heavy(USAGE, [
      { $match: match },
      {
        $group: {
          _id: '$requestId',
          organizationId: { $first: '$organizationId' },
          lastCallAt: { $max: '$occurredAt' },
          ...USAGE_SUMS,
        },
      },
      { $sort: { lastCallAt: -1 } },
      { $limit: MAX_RECONCILED + 1 },
      { $lookup: { from: RESERVATIONS, localField: '_id', foreignField: 'requestId', as: 'reservations' } },
      // The ledger's reservationId is the request id, and is indexed.
      { $lookup: { from: LEDGER, localField: '_id', foreignField: 'reservationId', as: 'ledger' } },
    ]);
    const truncated = compared.length > MAX_RECONCILED;
    const counts: Record<string, number> = {};
    const issues: ReconciliationIssue[] = [];
    const add = (type: ReconciliationIssue['type'], requestId: string, organizationId: string, detail: Record<string, unknown>) => {
      counts[type] = (counts[type] ?? 0) + 1;
      if (counts[type] <= MAX_ISSUES_PER_TYPE) issues.push({ type, requestId, organizationId, detail });
    };

    for (const row of compared.slice(0, MAX_RECONCILED)) {
      // The filter may cover only some of a request's calls, so token totals
      // are compared only without provider, model or user filters, and for
      // requests that started inside the range.
      const usage = { calls: row.calls, providerCostUsd: round(row.providerCostUsd) };
      const reservation = row.reservations[0];
      const entries = (row.ledger as Document[]).filter((t) => t.type === 'AI_USAGE');
      if (!reservation) {
        add('usage_without_reservation', row._id, row.organizationId ?? '', usage);
        continue;
      }
      if (reservation.status === 'released') {
        add('released_with_usage', row._id, row.organizationId ?? '', { ...usage, heldCredits: reservation.estimatedCredits });
        continue;
      }
      if (reservation.status !== 'settled') continue;
      const settled = reservation.settledCredits ?? 0;
      if (!entries.length) {
        if (settled > 0) add('settled_without_ledger', row._id, row.organizationId ?? '', { settledCredits: settled });
        continue;
      }
      const charged = entries.reduce((sum, t) => sum + Math.abs(t.amountCredits ?? 0), 0);
      if (Math.abs(charged - settled) > CREDIT_TOLERANCE || entries.length > 1) {
        add('ledger_amount_mismatch', row._id, row.organizationId ?? '', {
          settledCredits: settled, ledgerCredits: round(charged, 2), ledgerEntries: entries.length,
        });
      }
      const meta = entries[0].metadata ?? {};
      const wholeRequest =
        !query.provider && !query.model && !query.userId && new Date(reservation.createdAt) >= range.from && new Date(reservation.createdAt) < range.to;
      if (wholeRequest && typeof meta.totalInputTokens === 'number') {
        const recorded = row.inputTokens + row.outputTokens;
        const billed = meta.totalInputTokens + (meta.totalOutputTokens ?? 0);
        if (recorded !== billed) {
          add('usage_after_settlement', row._id, row.organizationId ?? '', { recordedTokens: recorded, billedTokens: billed });
        }
      }
    }

    await Promise.all([this.ledgerWithoutUsage(query, range, add), this.stuckHolds(query, add)]);

    return {
      range,
      requestsCompared: Math.min(compared.length, MAX_RECONCILED),
      truncated,
      counts,
      issues,
      issuesPerTypeLimit: MAX_ISSUES_PER_TYPE,
    };
  }

  private async ledgerWithoutUsage(
    query: CostQueryDto,
    range: Range,
    add: (type: ReconciliationIssue['type'], requestId: string, organizationId: string, detail: Record<string, unknown>) => void,
  ) {
    if (query.provider || query.model) return;
    const keys = query.organizationId ? await this.data.walletKeys(query.organizationId) : null;
    const rows = await this.data.aggregate(LEDGER, [
      {
        $match: {
          type: 'AI_USAGE',
          createdAt: between(range),
          // A turn that called no model settles for nothing, with no groups.
          'metadata.executionCount': { $gt: 0 },
          ...(keys ? { organizationId: { $in: keys } } : {}),
          ...(query.userId ? { createdBy: query.userId } : {}),
        },
      },
      { $sort: { createdAt: -1 } },
      { $limit: MAX_RECONCILED },
      { $lookup: { from: USAGE, localField: 'reservationId', foreignField: 'requestId', as: 'usage', pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
      { $match: { usage: { $size: 0 } } },
      { $limit: MAX_ISSUES_PER_TYPE },
    ]);
    for (const row of rows) {
      add('ledger_without_usage', String(row.reservationId ?? ''), String(row.organizationId ?? ''), {
        ledgerCredits: Math.abs(row.amountCredits ?? 0),
      });
    }
  }

  private async stuckHolds(
    query: CostQueryDto,
    add: (type: ReconciliationIssue['type'], requestId: string, organizationId: string, detail: Record<string, unknown>) => void,
  ) {
    const cutoff = new Date(Date.now() - STUCK_AFTER_MS);
    const keys = query.organizationId ? await this.data.walletKeys(query.organizationId) : null;
    const rows = await this.data
      .collection(RESERVATIONS)
      .find({
        $or: [
          { status: 'pending', expiresAt: { $lt: cutoff } },
          { status: 'settling', settlingAt: { $lt: cutoff } },
        ],
        ...(keys ? { organizationId: { $in: keys } } : {}),
      })
      .limit(MAX_ISSUES_PER_TYPE)
      .toArray();
    for (const row of rows) {
      add('stuck_reservation', String(row.requestId), String(row.organizationId), {
        status: row.status, heldCredits: row.estimatedCredits,
      });
    }
  }
}

/** Adds up rows that are already grouped by USAGE_SUMS. */
function rollup(): Document {
  return Object.fromEntries(Object.keys(USAGE_SUMS).map((field) => [field, { $sum: `$${field}` }]));
}
