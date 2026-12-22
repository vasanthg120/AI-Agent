import { randomUUID } from 'crypto';
import { Cron, CronExpression } from '@nestjs/schedule';
import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { BudgetGovernanceService, SettledGroup } from '../agent-governance/budget-governance.service';
import { governanceEnabled } from '../agent-governance/governance.constants';
import { isOrganizationBlocked } from '../organizations/schemas/organization.schema';
import { hasLiveSubscription, subscriptionRequired } from '../sub-accounts/subscription-access';
import { ExecutionModelRate } from './execution-model-rates';
import { AgentExecution, AgentExecutionDocument } from '../command-center/schemas/agent-execution.schema';
import { AutoPayService } from './autopay.service';
import { PricingService } from './pricing.service';
import { WalletService } from './wallet.service';
import { CreditReservation, CreditReservationDocument } from './schemas/credit-reservation.schema';
import { ProviderPricing, ProviderPricingDocument } from './schemas/provider-pricing.schema';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';

export interface ReserveResult {
  reservationId: string;
  estimatedCredits: number;
  availableCredits: number;
}

export interface ExecutionBudgetResult {
  /** The provider cost, in USD at the execution rates, the hold covers. */
  affordableProviderCostUsd: number;
  heldCredits: number;
}

/** Who an execution budget is for, taken from the authenticated service token. */
export interface ExecutionOwner {
  /** The wallet key (see resolveTenantKey). */
  tenantKey: string;
  organizationId: string;
  userId: string;
}

/** What governance budgets need to know about a reservation, beyond the wallet. */
export interface ReservationGovernance {
  /** The real organization, where the wallet key may be a user id. */
  organizationId?: string;
  agentId?: string;
  workflowId?: string;
}

export interface SettleResult {
  creditsCharged: number;
  balanceCredits: number;
  lowBalanceWarning: boolean;
}

interface UsageGroup {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  // 0-100 percentage from this group's resolved ProviderPricing row, or
  // undefined to use the global (BillingSettings/env) default margin — see
  // settle()'s per-group credit calculation below. Never a blended/averaged
  // margin across groups with different providers/models.
  marginOverridePct?: number;
}

/**
 * Orchestrates the reserve -> settle/release lifecycle around one chat
 * turn. Called by python-agent (via the service-JWT bridge) from
 * routes/chat.py, once before run_agent() and once after — never from
 * inside the LLM call loop itself.
 */
// Below this a wallet counts as empty.
const MIN_AVAILABLE_CREDITS = 0.01;
// python-agent's own default for DYNAMIC_AGENTS_MAX_COST_USD (app/config.py).
const DEFAULT_EXECUTION_COST_CEILING_USD = 2;

@Injectable()
export class ReservationService {
  private readonly logger = new Logger(ReservationService.name);

  constructor(
    @InjectModel(CreditReservation.name) private reservationModel: Model<CreditReservationDocument>,
    @InjectModel(ProviderPricing.name) private pricingModel: Model<ProviderPricingDocument>,
    @InjectModel(AgentExecution.name) private executionModel: Model<AgentExecutionDocument>,
    private wallet: WalletService,
    private pricing: PricingService,
    private autoPay: AutoPayService,
    private config: ConfigService,
    // Organization spending limits (6.3). Inert unless governance is on. They
    // never change what is priced, held on the wallet or charged.
    @Optional() private budgets?: BudgetGovernanceService,
  ) {}

  /** Same per-user/per-org toggle as BillingController's private
   * tenantKey() (see that file's comment) — the single source of truth for
   * whether a wallet is scoped by the real organizationId or by the acting
   * user's own id. Exposed here so callers that reserve() directly with a
   * real organizationId (business knowledge, email intelligence, finance,
   * customer activity) draw from the exact same wallet as chat and the
   * Billing page — with BILLING_ORG_SCOPED_WALLETS left at its default
   * `true`, that's the shared organization wallet every authorized user
   * draws from; only a deployment that's explicitly opted back to per-user
   * wallets (pending migration) gets a separate wallet per caller here. */
  /** A sub-account pays for itself: with no live subscription its AI stops, even
   * with credits left, including chat and background work that never pass through
   * SubscriptionLockInterceptor. Main Accounts aren't affected. */
  private async assertSubscribedIfSubAccount(organizationId: string): Promise<void> {
    const connection = this.reservationModel.db;
    if (!isValidObjectId(organizationId)) return;
    const org = await connection.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { parentOrganizationId: 1, status: 1 } });
    if (!org?.parentOrganizationId) return;
    if (org.status === 'archived' || !(await hasLiveSubscription(connection, organizationId))) throw subscriptionRequired();
  }

  resolveTenantKey(organizationId: string, userId: string): string {
    return this.config.get<boolean>('billing.orgScopingEnabled') ? organizationId : userId;
  }

  async reserve(
    organizationId: string,
    userId: string,
    requestId: string,
    conversationId: string,
    governance: ReservationGovernance = {},
  ): Promise<ReserveResult> {
    await this.assertSubscribedIfSubAccount(organizationId);
    const existing = await this.reservationModel.findOne({ requestId });
    if (existing) {
      // Idempotent retry (e.g. a lost response): don't double-reserve.
      this.assertSameWallet(existing, organizationId);
      const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
      return { reservationId: existing._id.toString(), estimatedCredits: existing.estimatedCredits, availableCredits: summary.availableCredits };
    }

    const ceiling = this.config.get<number>('billing.reservationCeilingCredits') ?? 25;
    const walletDoc = await this.wallet.getOrCreateWallet(organizationId);
    const walletId = walletDoc._id.toString();

    // The hold is the ceiling, or whatever is left when less than that is
    // available — a wallet with credits in it can always spend them. Only a
    // wallet with nothing left is "exhausted".
    let held = await this.holdUpTo(walletId, ceiling);
    let ok = held > 0;

    if (!ok && walletDoc.autoPay?.enabled) {
      // "Required" = the actual shortfall against the reservation ceiling,
      // not a customer-chosen flat amount and never the full price of
      // whatever plan the org originally bought — AutoPayService floors
      // this at the admin-configured minimum and caps it at the maximum.
      // Provider cost for this turn isn't known yet at this point (that's
      // only ever computed later, at settle()) — the ceiling shortfall is
      // the correct forward-looking equivalent for "how much do we need to
      // proceed" in this reserve-before-cost-is-known architecture.
      const available = walletDoc.balanceCredits - walletDoc.reservedCredits;
      const shortfall = Math.max(ceiling - available, 0);
      const recharged = await this.autoPay.attemptRecharge(organizationId, 'insufficient_balance', shortfall);
      if (recharged) {
        held = await this.holdUpTo(walletId, ceiling);
        ok = held > 0;
      }
    }

    if (!ok) {
      const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
      throw new HttpException(
        {
          code: 'INSUFFICIENT_BALANCE',
          message: 'Your Haive Credits are exhausted. Add credits or enable Auto Recharge to continue using Haive AI.',
          availableCredits: summary.availableCredits,
          requiredCredits: MIN_AVAILABLE_CREDITS,
          autoPayEnabled: walletDoc.autoPay?.enabled ?? false,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // The same hold must also fit every spending limit that applies. Refused:
    // the wallet hold is freed and nothing runs.
    try {
      await this.budgets?.admit(
        requestId,
        {
          organizationId: governance.organizationId ?? (await this.budgetOrganization(organizationId, userId)),
          userId,
          agentId: governance.agentId,
          workflowId: governance.workflowId,
        },
        held,
      );
    } catch (err) {
      await this.wallet.releaseReservedAmount(walletId, held);
      throw err;
    }

    const timeoutMinutes = this.config.get<number>('billing.reservationTimeoutMinutes') ?? 10;
    let reservation: CreditReservationDocument;
    try {
      reservation = await this.reservationModel.create({
        organizationId,
        walletId,
        requestId,
        conversationId,
        userId,
        estimatedCredits: held,
        status: 'pending',
        expiresAt: new Date(Date.now() + timeoutMinutes * 60_000),
      });
    } catch (err) {
      // No reservation row means nothing would ever free this hold.
      await this.wallet.releaseReservedAmount(walletId, held);
      // A concurrent reserve() for the same requestId wrote its row first.
      const winner = (err as { code?: number }).code === 11000 ? await this.reservationModel.findOne({ requestId }) : null;
      if (!winner) {
        // Budget holds are per requestId: with a winner they are its own.
        await this.budgets?.release(requestId);
        throw err;
      }
      this.assertSameWallet(winner, organizationId);
      const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
      return { reservationId: winner._id.toString(), estimatedCredits: winner.estimatedCredits, availableCredits: summary.availableCredits };
    }

    const postReserveSummary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
    return { reservationId: reservation._id.toString(), estimatedCredits: held, availableCredits: postReserveSummary.availableCredits };
  }

  /** Whose spending limits apply. With per-user wallets the wallet key is the
   * user's id, which names no organization: taken as one, every limit would be
   * skipped. The user's own record says which it is. A read failure throws, and
   * reserve() then frees the hold. Never changes which wallet pays. */
  private async budgetOrganization(tenantKey: string, userId: string): Promise<string> {
    if (!this.budgets || !governanceEnabled() || tenantKey !== userId || !isValidObjectId(userId)) return tenantKey;
    const user = await this.reservationModel.db
      .collection('users')
      .findOne({ _id: new Types.ObjectId(userId) }, { projection: { organizationId: 1 } });
    return user?.organizationId ? String(user.organizationId) : tenantKey;
  }

  /** Holds min(ceiling, what is available) and returns the amount held — 0
   * when the wallet has nothing left. Re-read and retried a couple of times,
   * since another request can take part of the balance in between. */
  private async holdUpTo(walletId: string, ceiling: number): Promise<number> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const available = await this.wallet.availableCredits(walletId);
      if (available < MIN_AVAILABLE_CREDITS) return 0;
      const amount = Math.min(ceiling, Math.floor(available * 100) / 100);
      if (await this.wallet.tryReserve(walletId, amount)) return amount;
    }
    return 0;
  }

  /** A reservation belongs to the wallet it holds credits on. For the routes a
   * signed-in caller reaches: another tenant's requestId reads as unknown. A
   * requestId with no reservation is left to settle()/release() to answer. */
  async assertOwnedBy(requestId: string, tenantKey: string): Promise<void> {
    const reservation = await this.reservationModel.findOne({ requestId });
    if (reservation && reservation.organizationId !== tenantKey) throw this.noReservation(requestId);
  }

  /** A requestId already used by another wallet is never handed to this one. */
  private assertSameWallet(reservation: CreditReservationDocument, organizationId: string): void {
    if (reservation.organizationId !== organizationId) {
      throw new HttpException('This requestId can’t be used', HttpStatus.CONFLICT);
    }
  }

  private noReservation(requestId: string): HttpException {
    return new HttpException(`No reservation found for requestId ${requestId}`, HttpStatus.NOT_FOUND);
  }

  /** Before a delegated execution: enlarges this turn's hold toward what the
   * execution's cost limit would be charged, and returns the cost the hold
   * actually covers. python-agent caps the execution at that figure, so its
   * settlement stays within credits already held for it and can't take the
   * wallet below zero. Pricing and the wallet rules are the existing ones; this
   * only holds more. It never triggers Auto Recharge.
   *
   * `rates` must come from execution-model-rates.ts, never from a request. The
   * reservation must be the owner's own, still open and unexpired, and the cost
   * limit is lowered to what the organization and platform allow.
   *
   * Idempotent per requestId: the first call enlarges the hold, repeats of the
   * same request get the same answer, and a different one is refused. */
  async authorizeExecutionBudget(
    owner: ExecutionOwner,
    requestId: string,
    maxProviderCostUsd: number,
    rates: ExecutionModelRate[],
  ): Promise<ExecutionBudgetResult> {
    const reservation = await this.reservationModel.findOne({ requestId });
    if (!reservation || reservation.organizationId !== owner.tenantKey || reservation.userId !== owner.userId) {
      throw this.noReservation(requestId);
    }
    await this.assertOwnExecutionRecords(owner, requestId);
    if (reservation.status !== 'pending') {
      throw new HttpException(`Reservation ${requestId} is already ${reservation.status}`, HttpStatus.CONFLICT);
    }
    // Past its expiry it is the sweep's to free, even if it hasn't run yet.
    if (reservation.expiresAt.getTime() <= Date.now()) {
      throw new HttpException(`Reservation ${requestId} has expired`, HttpStatus.CONFLICT);
    }
    const ceiling = await this.executionCostCeiling(owner);
    const models = rates.map((rate) => `${rate.provider}/${rate.model}`).sort();
    if (reservation.executionBudgetAuthorizedAt) return this.repeatedBudget(reservation, maxProviderCostUsd, models);

    const allowedCostUsd = Math.min(maxProviderCostUsd, ceiling);
    const creditsPerUsd = await this.creditsPerEstimatedUsd(rates);
    // Settlement rounds each provider/model group to 2 decimals on its own.
    const rounding = 0.01 * rates.length;
    const wanted = Math.ceil(allowedCostUsd * creditsPerUsd * 100) / 100 + rounding;
    const shortfall = Math.round((wanted - reservation.estimatedCredits) * 100) / 100;
    // Spending limits first: the wallet is only asked for what they have room
    // for, so a delegated run is capped inside every budget too.
    const allowed = shortfall > 0 && this.budgets ? await this.budgets.extend(requestId, shortfall) : shortfall;
    const extra = allowed > 0 ? await this.holdUpTo(reservation.walletId, allowed) : 0;
    if (shortfall > 0 && allowed - extra > 0.001) await this.budgets?.shrink(requestId, allowed - extra);
    const held = Math.round((reservation.estimatedCredits + extra) * 100) / 100;
    const timeoutMinutes = this.config.get<number>('billing.reservationTimeoutMinutes') ?? 10;
    const budget = {
      requestedMaxCostUsd: maxProviderCostUsd,
      models,
      affordableProviderCostUsd: this.coveredCost(held, allowedCostUsd, creditsPerUsd, rounding),
      attemptId: randomUUID(),
    };
    let applied = false;
    try {
      // Matching the old estimate means a concurrent authorization, settle or
      // release can't be overwritten, and settle() sees the whole hold.
      const result = await this.reservationModel.updateOne(
        {
          _id: reservation._id,
          status: 'pending',
          executionBudgetAuthorizedAt: null,
          estimatedCredits: reservation.estimatedCredits,
          expiresAt: { $gt: new Date() },
        },
        {
          $set: {
            estimatedCredits: held,
            executionBudget: budget,
            executionBudgetAuthorizedAt: new Date(),
            expiresAt: new Date(Date.now() + timeoutMinutes * 60_000),
          },
        },
      );
      applied = result.modifiedCount > 0;
    } catch (err) {
      // The write may have landed with its answer lost. Then the row holds the
      // extra, and whoever closes it frees it: freeing it here too would free it
      // twice. If the row can't be read either, leave the hold alone.
      const stored = await this.reservationModel.findOne({ requestId }).catch(() => undefined);
      if (stored === undefined) {
        this.logger.error(`CRITICAL: could not tell whether ${extra} extra credits were recorded on reservation ${requestId} (wallet ${reservation.walletId}) — check its estimatedCredits against the wallet's reservedCredits`);
      } else if (stored?.executionBudget?.attemptId !== budget.attemptId && extra > 0) {
        await this.wallet.releaseReservedAmount(reservation.walletId, extra);
        await this.budgets?.shrink(requestId, extra);
      }
      throw err;
    }
    if (applied) return { affordableProviderCostUsd: budget.affordableProviderCostUsd, heldCredits: held };
    if (extra > 0) {
      await this.wallet.releaseReservedAmount(reservation.walletId, extra);
      await this.budgets?.shrink(requestId, extra);
    }

    const current = await this.reservationModel.findOne({ requestId });
    if (current?.status === 'pending' && current.executionBudgetAuthorizedAt) {
      return this.repeatedBudget(current, maxProviderCostUsd, models);
    }
    throw new HttpException(`Reservation ${requestId} changed while its budget was being authorized`, HttpStatus.CONFLICT);
  }

  /** The stored answer, for a repeat of the request that was authorized. */
  private repeatedBudget(reservation: CreditReservationDocument, maxProviderCostUsd: number, models: string[]): ExecutionBudgetResult {
    const budget = reservation.executionBudget;
    if (!budget || budget.requestedMaxCostUsd !== maxProviderCostUsd || budget.models.join() !== models.join()) {
      throw new HttpException(`Reservation ${reservation.requestId} already has a different execution budget`, HttpStatus.CONFLICT);
    }
    return { affordableProviderCostUsd: budget.affordableProviderCostUsd, heldCredits: reservation.estimatedCredits };
  }

  private coveredCost(held: number, maxCostUsd: number, creditsPerUsd: number, rounding: number): number {
    const covered = creditsPerUsd > 0 ? Math.max(held - rounding, 0) / creditsPerUsd : maxCostUsd;
    return Math.floor(Math.min(covered, maxCostUsd) * 1e6) / 1e6;
  }

  /** The model calls and delegated-execution record already filed under this
   * requestId (python-agent writes them) must all be the owner's own. A blank
   * organization or user on a call row is a call that didn't record one. */
  private async assertOwnExecutionRecords(owner: ExecutionOwner, requestId: string): Promise<void> {
    const foreign = (id: string) => ({ $nin: [null, '', id] });
    const filter = { requestId, $or: [{ organizationId: foreign(owner.organizationId) }, { userId: foreign(owner.userId) }] };
    const [call, execution] = await Promise.all([
      this.executionModel.exists(filter),
      this.reservationModel.db.collection('delegated_executions').findOne(filter, { projection: { _id: 1 } }),
    ]);
    if (call || execution) throw this.noReservation(requestId);
  }

  /** The most one delegated execution of this organization may cost, from the
   * database and the server's own configuration. Refuses an organization that
   * hasn't turned delegation on, and a user who isn't an active member of it.
   * python-agent applies the same limits (app/agent/dynamic/org_limits.py);
   * this doesn't depend on it having done so. */
  private async executionCostCeiling(owner: ExecutionOwner): Promise<number> {
    const refused = () => new HttpException('Delegated execution isn’t available for this account', HttpStatus.FORBIDDEN);
    if (!isValidObjectId(owner.organizationId) || !isValidObjectId(owner.userId)) throw refused();
    await this.assertSubscribedIfSubAccount(owner.organizationId);

    const connection = this.reservationModel.db;
    const [org, member] = await Promise.all([
      connection.collection('organizations').findOne(
        { _id: new Types.ObjectId(owner.organizationId) },
        { projection: { status: 1, dynamicAgentsSettings: 1 } },
      ),
      connection.collection('users').findOne(
        { _id: new Types.ObjectId(owner.userId), organizationId: owner.organizationId, active: { $ne: false } },
        { projection: { _id: 1 } },
      ),
    ]);
    if (!org || !member || isOrganizationBlocked(org.status) || org.dynamicAgentsSettings?.enabled !== true) throw refused();

    // A blank setting is an unset one (Number('') would be 0).
    const configured = Number(process.env.DYNAMIC_AGENTS_MAX_COST_USD?.trim() || NaN);
    const platform = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_EXECUTION_COST_CEILING_USD;
    const own: unknown = org.dynamicAgentsSettings.maxCostUsd;
    return typeof own === 'number' && own >= 0.01 ? Math.min(own, platform) : platform;
  }

  /** The most credits settlement can charge for one USD of cost as python-agent
   * estimates it, across the models it will use. A ProviderPricing row can
   * price a model above that estimate, or set its own margin. */
  private async creditsPerEstimatedUsd(rates: ExecutionModelRate[]): Promise<number> {
    const sample = 1000; // large enough that rounding to 2 decimals doesn't matter
    let worst = 0;
    for (const rate of rates) {
      const row = await this.resolvePricing(rate.provider, rate.model);
      const priceFactor = row
        ? Math.max(1, row.inputCostPerMTokUsd / rate.inputCostPerMTokUsd, row.outputCostPerMTokUsd / rate.outputCostPerMTokUsd)
        : 1;
      const margin = row?.marginOverridePct !== undefined ? row.marginOverridePct / 100 : undefined;
      const credits = await this.pricing.providerCostToCustomerCredits(sample, margin);
      worst = Math.max(worst, (credits / sample) * priceFactor);
    }
    return worst;
  }

  /** Extends a still-pending reservation's expiresAt — for a job whose real
   * duration can exceed billing.reservationTimeoutMinutes (default 10m),
   * e.g. call-copilot's upload-processing pipeline (Sarvam batch job +
   * polling + several analysis passes). Without this, sweepExpiredReservations
   * force-releases the reservation mid-flight, and the eventual settle()
   * call silently charges zero for real spend already incurred (see that
   * method's 'released' branch above). A no-op (not an error) if the
   * reservation is already settled/released/missing — callers touch()
   * opportunistically at progress milestones and shouldn't need their own
   * status checks first. */
  async touch(requestId: string, extendMinutes = 10): Promise<void> {
    const reservation = await this.reservationModel.findOne({ requestId, status: 'pending' });
    if (!reservation) return;
    reservation.expiresAt = new Date(Date.now() + extendMinutes * 60_000);
    await reservation.save();
  }

  /**
   * Runs one AI operation and charges for it exactly once: credits are held
   * first (no credits, no call: the 402 reaches the caller), the operation is
   * given the request id its model calls must be recorded under, and what they
   * really used is charged afterwards. If the operation fails the hold is given
   * back and the error passed on. The way to add metering to a new operation.
   */
  async metered<T>(organizationId: string, userId: string, label: string, operation: (requestId: string) => Promise<T>, requestId: string = randomUUID()): Promise<T> {
    await this.reserve(this.resolveTenantKey(organizationId, userId), userId, requestId, label);
    let result: T;
    try {
      result = await operation(requestId);
    } catch (err) {
      await this.release(requestId).catch((e: Error) => this.logger.error(`Hold ${requestId} wasn't released (the sweep will): ${e.message}`));
      throw err;
    }
    // The work is done and paid for at the provider: a billing hiccup must not
    // throw its result away, or the user would run (and pay for) it again.
    await this.settle(requestId).catch((e: Error) => this.logger.error(`CRITICAL: ${label} (${requestId}) finished but wasn't charged: ${e.message}`));
    return result;
  }

  async settle(requestId: string, concurrentRetryDepth = 0): Promise<SettleResult> {
    const reservation = await this.reservationModel.findOne({ requestId });
    if (!reservation) {
      throw new HttpException(`No reservation found for requestId ${requestId}`, HttpStatus.NOT_FOUND);
    }

    if (reservation.status === 'settled') {
      // Idempotent retry — return the already-settled outcome, never charge twice.
      const summary = await this.wallet.getSummary(reservation.organizationId, this.defaultThreshold());
      return { creditsCharged: reservation.settledCredits ?? 0, balanceCredits: summary.balanceCredits, lowBalanceWarning: summary.lowBalance };
    }
    if (reservation.status === 'released') {
      this.logger.warn(`settle() called for already-released reservation ${requestId} — treating as a zero-charge no-op`);
      const summary = await this.wallet.getSummary(reservation.organizationId, this.defaultThreshold());
      return { creditsCharged: 0, balanceCredits: summary.balanceCredits, lowBalanceWarning: summary.lowBalance };
    }

    // Atomically claim the pending->settling transition before doing any of
    // the real work below — the status checks above only guard a sequential
    // retry (the same caller calling settle() again after it already
    // finished); two genuinely CONCURRENT settle() calls for the same
    // requestId could otherwise both read status:'pending' from the
    // findOne() above before either writes, both proceed, and both call
    // wallet.settleUsage() — double-debiting the wallet. The filter here is
    // the check, same idiom as WalletService.tryReserve's atomic $expr
    // guard. 'settling' (not 'settled') is deliberate — see the two-phase
    // try/catch below for why the irreversible/reversible boundary matters.
    const claimed = await this.reservationModel.findOneAndUpdate(
      { requestId, status: 'pending' },
      { $set: { status: 'settling', settlingAt: new Date() } },
    );
    if (!claimed) {
      return this.waitForConcurrentSettlement(requestId, reservation.organizationId, concurrentRetryDepth);
    }

    // The hold as it stood at the claim: it may have been enlarged since the
    // first read (authorizeExecutionBudget).
    const heldCredits = claimed.estimatedCredits ?? reservation.estimatedCredits;

    let creditsCharged: number;
    let walletDoc: Awaited<ReturnType<WalletService['settleUsage']>>;
    let groups: UsageGroup[];
    // Each provider's share of the charge, for the spending limits.
    const settledGroups: SettledGroup[] = [];
    try {
      // --- Phase 1: compute the charge and debit the wallet. Nothing here
      // is irreversible until wallet.settleUsage() returns successfully —
      // any failure up to and including that call is safe to revert the
      // claim for (below) and let a retry redo from scratch. ---
      groups = await this.summarizeUsage(requestId);
      // Each group is priced at ITS OWN resolved margin (ProviderPricing.
      // marginOverridePct when set, else the global default) and converted
      // to credits independently, THEN summed — never summing USD cost
      // across groups first and applying one blended margin, since two
      // groups in the same turn (e.g. Anthropic + Sarvam) can legitimately
      // have different margins. marginOverridePct is a 0-100 percentage;
      // providerCostToCustomerCredits takes a 0-1 fraction, hence the /100.
      let computed = 0;
      for (const group of groups) {
        const marginFraction = group.marginOverridePct !== undefined ? group.marginOverridePct / 100 : undefined;
        const groupCredits = await this.pricing.providerCostToCustomerCredits(group.costUsd, marginFraction);
        computed += groupCredits;
        settledGroups.push({ provider: group.provider, credits: groupCredits, tokens: group.inputTokens + group.outputTokens });
      }
      creditsCharged = Math.round(computed * 100) / 100;

      walletDoc = await this.wallet.settleUsage(reservation.walletId, heldCredits, creditsCharged);
    } catch (err) {
      // Phase 1 failed before any debit happened — revert the claim so a
      // retry (by this caller or python-agent's own retry logic) redoes
      // the whole computation from scratch instead of leaving the
      // reservation permanently stuck at 'settling' with its
      // reservedCredits hold never released.
      await this.reservationModel.updateOne({ _id: reservation._id, status: 'settling' }, { $set: { status: 'pending' }, $unset: { settlingAt: '' } });
      throw err;
    }

    // --- Phase 2: the debit above is DONE and irreversible — status must
    // reach 'settled' and the correct charge must be reported to the
    // caller no matter what happens below; never revert to 'pending' past
    // this point (that would let a retry re-debit the wallet). Each step
    // is independently best-effort: a failure here means this one
    // bookkeeping write didn't keep up with a real, already-correct
    // charge — logged loudly for manual follow-up, never thrown, and
    // never allowed to make this method report anything other than the
    // true, already-happened charge. ---
    try {
      await this.reservationModel.updateOne({ _id: reservation._id }, { $set: { status: 'settled', settledCredits: creditsCharged, settledAt: new Date() } });
    } catch (err) {
      this.logger.error(
        `CRITICAL: wallet ${reservation.walletId} debited ${creditsCharged} credits for requestId ${requestId} (org ${reservation.organizationId}) but the reservation's own status update failed — it will remain stuck at 'settling' until manually repaired: ${(err as Error).message}`,
      );
    }

    try {
      await this.budgets?.settle(requestId, creditsCharged, settledGroups);
    } catch (err) {
      // The sweep reconciles a hold left behind.
      this.logger.error(`Spending limits weren't updated for requestId ${requestId}: ${(err as Error).message}`);
    }

    try {
      const totalCostUsd = groups.reduce((sum, g) => sum + g.costUsd, 0);
      // The GLOBAL default margin, for backward-compat with any existing
      // reporting that reads this top-level field — a group actually
      // charged at its own ProviderPricing.marginOverridePct is separately
      // recorded per-row in byProvider below, never blended into this one
      // number.
      const resolvedGlobalMarginPct = (await this.pricing.getTargetGrossMargin()).times(100).toNumber();
      await this.wallet.recordUsageTransaction(walletDoc, requestId, creditsCharged, {
        requestId,
        providerCostUsd: totalCostUsd,
        marginPct: resolvedGlobalMarginPct,
        executionCount: groups.length,
        // Provider-identifying (admin-only): raw provider/model names, plus
        // the actual margin percentage applied to this specific group
        // (its own override, or the global default recorded above).
        byProvider: groups.map((g) => ({
          provider: g.provider,
          model: g.model,
          inputTokens: g.inputTokens,
          outputTokens: g.outputTokens,
          marginPct: g.marginOverridePct ?? resolvedGlobalMarginPct,
        })),
        // Non-identifying token totals — these ARE customer-facing ("Haive
        // Input/Output/Total Tokens"), unlike everything else in this
        // metadata object. billing.service.ts's listCustomerTransactions
        // reads exactly these two fields and nothing else from here.
        totalInputTokens: groups.reduce((sum, g) => sum + g.inputTokens, 0),
        totalOutputTokens: groups.reduce((sum, g) => sum + g.outputTokens, 0),
      }, reservation.userId);
    } catch (err) {
      this.logger.error(
        `Wallet debited ${creditsCharged} credits for requestId ${requestId} (org ${reservation.organizationId}) but recordUsageTransaction failed — the customer-facing usage history/admin reporting will be missing this one line item: ${(err as Error).message}`,
      );
    }

    const threshold = walletDoc.lowBalanceThresholdCredits ?? this.defaultThreshold();
    const available = walletDoc.balanceCredits - walletDoc.reservedCredits;
    return { creditsCharged, balanceCredits: walletDoc.balanceCredits, lowBalanceWarning: available <= threshold };
  }

  /** Reached only when settle()'s atomic claim lost to a concurrent caller
   * — resolves to whatever that other caller's attempt actually produces,
   * never guesses or double-charges. Polls briefly (~1s) since real
   * settlement is a handful of fast DB/CPU operations, not a slow external
   * call: 'settled'/'released' are terminal (return their real outcome);
   * 'pending' means the other attempt failed Phase 1 and reverted (see
   * settle()'s catch block above) with nobody left retrying it, so this
   * caller claims it and settles it itself instead of waiting forever for
   * a caller that already gave up — bounded to a few hops
   * (concurrentRetryDepth) so a pathologically-failing requestId can't
   * recurse forever. Still 'settling' after the whole poll window usually
   * means the winner is just slow (not stuck) — reports a conservative
   * zero rather than guessing; the next settle() call (python-agent's own
   * retry, or this one called again) will pick up wherever it actually
   * landed, per the idempotent checks at the top of settle(). */
  private async waitForConcurrentSettlement(requestId: string, organizationId: string, concurrentRetryDepth: number): Promise<SettleResult> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const doc = await this.reservationModel.findOne({ requestId }, { status: 1, settledCredits: 1 });
      if (!doc) break;
      if (doc.status === 'settled') {
        const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
        return { creditsCharged: doc.settledCredits ?? 0, balanceCredits: summary.balanceCredits, lowBalanceWarning: summary.lowBalance };
      }
      if (doc.status === 'released') {
        const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
        return { creditsCharged: 0, balanceCredits: summary.balanceCredits, lowBalanceWarning: summary.lowBalance };
      }
      if (doc.status === 'pending') {
        if (concurrentRetryDepth >= 3) break;
        return this.settle(requestId, concurrentRetryDepth + 1);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const summary = await this.wallet.getSummary(organizationId, this.defaultThreshold());
    return { creditsCharged: 0, balanceCredits: summary.balanceCredits, lowBalanceWarning: summary.lowBalance };
  }

  async release(requestId: string): Promise<{ released: boolean }> {
    return { released: await this.claimAndRelease({ requestId, status: 'pending' }) };
  }

  /** Frees a pending hold exactly once. The status change is the claim (the same
   * idiom as settle()'s), made before the wallet is touched: of any number of
   * concurrent release(), sweep and settle() calls, one acts on the hold. If
   * freeing it fails, the reservation goes back to pending to be retried. */
  private async claimAndRelease(filter: Record<string, unknown>): Promise<boolean> {
    const claimed = await this.reservationModel.findOneAndUpdate(filter, { $set: { status: 'released', releasedAt: new Date() } });
    if (!claimed) return false;
    try {
      await this.wallet.releaseReservedAmount(claimed.walletId, claimed.estimatedCredits);
    } catch (err) {
      await this.reservationModel.updateOne({ _id: claimed._id, status: 'released' }, { $set: { status: 'pending' }, $unset: { releasedAt: '' } });
      throw err;
    }
    try {
      await this.budgets?.release(claimed.requestId);
    } catch (err) {
      this.logger.error(`Spending limits weren't released for requestId ${claimed.requestId}: ${(err as Error).message}`);
    }
    return true;
  }

  /** Budget holds whose reservation has already ended, or never got written (a
   * crash in between), brought in line with it. */
  private async reconcileBudgetHolds(): Promise<void> {
    const ids = (await this.budgets?.staleHoldRequestIds(new Date(Date.now() - 15 * 60_000))) ?? [];
    for (const requestId of ids) {
      try {
        const reservation = await this.reservationModel.findOne({ requestId });
        if (!reservation || reservation.status === 'released') {
          await this.budgets!.release(requestId);
        } else if (reservation.status === 'settled') {
          const usage = await this.summarizeUsage(requestId);
          const total = usage.reduce((sum, g) => sum + g.costUsd, 0);
          const charged = reservation.settledCredits ?? 0;
          await this.budgets!.settle(requestId, charged, usage.map((g) => ({
            provider: g.provider,
            // The recorded charge, split by each provider's share of the cost.
            credits: total > 0 ? Math.round((charged * g.costUsd * 100) / total) / 100 : 0,
            tokens: g.inputTokens + g.outputTokens,
          })));
        }
      } catch (err) {
        this.logger.error(`Could not reconcile spending limits for ${requestId}: ${(err as Error).message}`);
      }
    }
  }

  /** Sums this turn's agent_executions rows by (provider, model), pricing
   * each group via the versioned ProviderPricing registry and falling back
   * to python-agent's own already-computed costUsd when no pricing row
   * matches — settlement never hard-fails on missing pricing config. */
  private async summarizeUsage(requestId: string): Promise<UsageGroup[]> {
    const rows = await this.executionModel
      .aggregate<{ _id: { provider: string; model: string }; inputTokens: number; outputTokens: number; costUsd: number }>([
        { $match: { requestId, kind: 'llm' } },
        {
          $group: {
            _id: { provider: '$provider', model: '$model' },
            inputTokens: { $sum: { $ifNull: ['$inputTokens', 0] } },
            outputTokens: { $sum: { $ifNull: ['$outputTokens', 0] } },
            // The charge basis for the no-pricing-row fallback. It is costUsd
            // unless python-agent kept an earlier rate for charging (see
            // python-agent/app/observability/cost.py).
            costUsd: { $sum: { $ifNull: ['$settlementCostUsd', { $ifNull: ['$costUsd', 0] }] } },
          },
        },
      ])
      .exec();

    const groups: UsageGroup[] = [];
    for (const row of rows) {
      const provider = row._id.provider ?? 'unknown';
      const model = row._id.model ?? '*';
      const pricingRow = await this.resolvePricing(provider, model);
      const costUsd = pricingRow
        ? (row.inputTokens / 1_000_000) * pricingRow.inputCostPerMTokUsd + (row.outputTokens / 1_000_000) * pricingRow.outputCostPerMTokUsd
        : row.costUsd; // fallback: python-agent's own cost.py-derived estimate
      groups.push({
        provider,
        model,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        costUsd,
        marginOverridePct: pricingRow?.marginOverridePct,
      });
    }
    return groups;
  }

  private async resolvePricing(provider: string, model: string): Promise<ProviderPricingDocument | null> {
    const now = new Date();
    const baseMatch = { provider, effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: now } }] };
    // Prefer an exact model match, fall back to the provider's '*' default.
    const exact = await this.pricingModel.findOne({ ...baseMatch, model }).sort({ effectiveFrom: -1 }).exec();
    if (exact) return exact;
    return this.pricingModel.findOne({ ...baseMatch, model: '*' }).sort({ effectiveFrom: -1 }).exec();
  }

  private defaultThreshold(): number {
    return this.config.get<number>('billing.lowBalanceThresholdCredits') ?? 200;
  }

  /** Crash safety net: if python-agent dies mid-turn without ever calling
   * settle or release, this reclaims the held reservedCredits instead of
   * leaving them stuck forever. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  @ReportsJobFailures('reservation_sweep')
  async sweepExpiredReservations(): Promise<void> {
    const expired = await this.reservationModel.find({ status: 'pending', expiresAt: { $lt: new Date() } }).limit(500).exec();
    for (const reservation of expired) {
      try {
        // Still expired at the claim: it may have been extended or settled since.
        const released = await this.claimAndRelease({ requestId: reservation.requestId, status: 'pending', expiresAt: { $lt: new Date() } });
        if (released) this.logger.warn(`Swept expired reservation ${reservation.requestId} (org ${reservation.organizationId})`);
      } catch (err) {
        reportJobFailure(err, 'reservation_sweep', reservation.organizationId);
        this.logger.error(`Could not sweep expired reservation ${reservation.requestId}: ${(err as Error).message}`);
      }
    }

    await this.reconcileBudgetHolds();

    // Observability only, deliberately never auto-mutated here: settle()'s
    // own try/catch already reverts 'settling' back to 'pending' for any
    // ordinary (thrown-exception) failure, so a reservation should only
    // ever be visibly 'settling' for the few hundred ms the real work
    // takes. One still showing up 10+ minutes later almost always means
    // the process crashed between the claim and that catch block running
    // at all (not a caught failure) — at that point the wallet may or may
    // not have already been debited (summarizeUsage/settleUsage ran, or
    // didn't), so this sweep can't safely guess which and auto-reverting
    // could double-debit on a retry. Surfacing it loudly for a human to
    // check wallet_transactions for this requestId (present = already
    // correctly charged, safe to manually flip to 'settled'; absent = safe
    // to manually flip back to 'pending' for a clean retry) is the
    // correct, bounded scope for this pass — not a reason to block it.
    const staleSettling = await this.reservationModel
      .find({ status: 'settling', settlingAt: { $lt: new Date(Date.now() - 10 * 60_000) } })
      .limit(50)
      .exec();
    for (const reservation of staleSettling) {
      this.logger.error(
        `Reservation ${reservation.requestId} (org ${reservation.organizationId}, wallet ${reservation.walletId}) has been stuck at 'settling' since ${reservation.settlingAt?.toISOString()} — likely a process crash mid-settlement. Needs manual check: if a matching wallet_transactions row exists for this requestId, the charge already happened (flip status to 'settled'); if not, it's safe to flip back to 'pending' for a clean retry.`,
      );
    }
  }
}
