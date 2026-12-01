import { ConfigService } from '@nestjs/config';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Connection, Model } from 'mongoose';
import { AgentExecution, AgentExecutionDocument, AgentExecutionSchema } from '../command-center/schemas/agent-execution.schema';
import { AutoPayService } from './autopay.service';
import { BillingController } from './billing.controller';
import { ExecutionBudgetDto } from './dto/execution-budget.dto';
import { PricingService } from './pricing.service';
import { ReservationService } from './reservation.service';
import { WalletService } from './wallet.service';
import { BillingSettings, BillingSettingsSchema } from './schemas/billing-settings.schema';
import { CreditReservation, CreditReservationDocument, CreditReservationSchema } from './schemas/credit-reservation.schema';
import { ProviderPricing, ProviderPricingDocument, ProviderPricingSchema } from './schemas/provider-pricing.schema';
import { Wallet, WalletDocument, WalletSchema } from './schemas/wallet.schema';
import { WalletTransaction, WalletTransactionDocument, WalletTransactionSchema } from './schemas/wallet-transaction.schema';

// Real-Mongo tests for Phase 2.9's billing changes: the enlarged hold before a
// delegated execution, and that a reservation is settled or released exactly
// once whatever runs concurrently. Only documents these tests create are
// removed afterwards.

const PREFIX = `jest-execution-budget-${Date.now()}`;
// A provider of its own: no other suite's catch-all pricing row can apply.
const PROVIDER = `${PREFIX}-provider`;
const MODEL = `${PREFIX}-model`;
const RATES = [{ provider: PROVIDER, model: MODEL, inputCostPerMTokUsd: 3, outputCostPerMTokUsd: 15 }];
// 1:1 currency and a 50% margin: 1 USD of cost is charged as 2 credits.
const CONFIG: Record<string, unknown> = {
  'billing.reservationCeilingCredits': 5,
  'billing.reservationTimeoutMinutes': 10,
  'billing.lowBalanceThresholdCredits': 0,
  'billing.creditValueInCurrency': 1,
  'billing.targetGrossMargin': 0.5,
  'billing.currency': 'INR',
  'billing.usdToCurrencyRate': 1,
  'billing.autoRechargeDefault': false,
  'billing.freeTrialCredits': 0,
  'billing.orgScopingEnabled': true,
};

describe('Delegated execution billing (real Mongo)', () => {
  let connection: Connection;
  let service: ReservationService;
  let wallets: WalletService;
  let walletModel: Model<WalletDocument>;
  let reservationModel: Model<CreditReservationDocument>;
  let executionModel: Model<AgentExecutionDocument>;
  let pricingModel: Model<ProviderPricingDocument>;
  let transactionModel: Model<WalletTransactionDocument>;
  let counter = 0;
  const attemptRecharge = jest.fn().mockResolvedValue(false);

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: Wallet.name, schema: WalletSchema },
          { name: WalletTransaction.name, schema: WalletTransactionSchema },
          { name: CreditReservation.name, schema: CreditReservationSchema },
          { name: ProviderPricing.name, schema: ProviderPricingSchema },
          { name: AgentExecution.name, schema: AgentExecutionSchema },
          { name: BillingSettings.name, schema: BillingSettingsSchema },
        ]),
      ],
      providers: [
        ReservationService,
        WalletService,
        PricingService,
        { provide: AutoPayService, useValue: { attemptRecharge } },
        { provide: ConfigService, useValue: { get: (key: string) => CONFIG[key] } },
      ],
    }).compile();

    connection = moduleRef.get(getModelToken(Wallet.name)).db;
    service = moduleRef.get(ReservationService);
    wallets = moduleRef.get(WalletService);
    walletModel = moduleRef.get(getModelToken(Wallet.name));
    reservationModel = moduleRef.get(getModelToken(CreditReservation.name));
    executionModel = moduleRef.get(getModelToken(AgentExecution.name));
    pricingModel = moduleRef.get(getModelToken(ProviderPricing.name));
    transactionModel = moduleRef.get(getModelToken(WalletTransaction.name));
    await reservationModel.init(); // the unique requestId index must exist
  });

  afterAll(async () => {
    const mine = { $regex: `^${PREFIX}` };
    await Promise.all([
      walletModel.deleteMany({ organizationId: mine }),
      reservationModel.deleteMany({ organizationId: mine }),
      executionModel.deleteMany({ requestId: mine }),
      transactionModel.deleteMany({ organizationId: mine }),
      pricingModel.deleteMany({ model: MODEL }),
    ]);
    await connection.close();
  });

  afterEach(async () => {
    await pricingModel.deleteMany({ model: MODEL });
    jest.restoreAllMocks();
  });

  async function turn(balance: number) {
    counter += 1;
    const org = `${PREFIX}-org-${counter}`;
    const requestId = `${PREFIX}-req-${counter}`;
    const wallet = await wallets.getOrCreateWallet(org);
    await walletModel.updateOne({ _id: wallet._id }, { balanceCredits: balance });
    await service.reserve(org, 'user-1', requestId, 'conv-1');
    return { org, requestId, walletId: wallet._id.toString() };
  }

  const owner = (org: string, userId = 'user-1') => ({ tenantKey: org, organizationId: org, userId });
  const authorize = (org: string, requestId: string, maxCostUsd: number, rates = RATES, userId?: string) =>
    service.authorizeExecutionBudget(owner(org, userId), requestId, maxCostUsd, rates);
  // These tests are about the hold's arithmetic and use organizations that exist
  // only as wallet keys. The real limit lookup is tested in
  // reserve-execution-security.spec.ts.
  beforeEach(() => {
    jest.spyOn(service as any, 'executionCostCeiling').mockResolvedValue(100);
  });

  const wallet = async (id: string) => (await walletModel.findById(id).lean())!;
  const reservation = async (requestId: string) => (await reservationModel.findOne({ requestId }).lean())!;
  const charges = (org: string) => transactionModel.countDocuments({ organizationId: org, type: 'AI_USAGE' });

  const spend = (requestId: string, costUsd: number, inputTokens = 0, outputTokens = 0) =>
    executionModel.create({ requestId, kind: 'llm', name: 'planner', provider: PROVIDER, model: MODEL, inputTokens, outputTokens, costUsd } as any);

  // Phase 2.9.1: python-agent keeps the provider cost (costUsd) apart from the
  // cost a customer is charged from when no pricing row matches.
  describe('model-specific pricing and the charge basis', () => {
    const SMALL = `${PREFIX}-small-model`;
    // Provider prices of a Sonnet-class and a Haiku-class model.
    const TWO_RATES = [RATES[0], { provider: PROVIDER, model: SMALL, inputCostPerMTokUsd: 1, outputCostPerMTokUsd: 5 }];
    const row = (model: string, inputCostPerMTokUsd: number, outputCostPerMTokUsd: number) =>
      pricingModel.create({ provider: PROVIDER, model, inputCostPerMTokUsd, outputCostPerMTokUsd, effectiveFrom: new Date(0) });
    const used = (requestId: string, model: string, fields: Record<string, number>) =>
      executionModel.create({ requestId, kind: 'llm', name: 'planner', provider: PROVIDER, model, ...fields } as any);
    const charged = async (walletId: string, from: number) => from - (await wallet(walletId)).balanceCredits;

    afterEach(async () => {
      await pricingModel.deleteMany({ provider: PROVIDER });
    });

    it('with no pricing row, charges from settlementCostUsd where python-agent set one, never the corrected provider cost', async () => {
      const t = await turn(100);
      await used(t.requestId, SMALL, { costUsd: 10, settlementCostUsd: 8 });
      await used(t.requestId, SMALL, { costUsd: 1 }); // a row without one is charged from costUsd
      await service.settle(t.requestId);
      expect(await charged(t.walletId, 100)).toBeCloseTo((8 + 1) * 2);
    });

    it('a pricing row alone decides the charge when one matches', async () => {
      await row(SMALL, 1, 5);
      const t = await turn(100);
      await used(t.requestId, SMALL, { inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: 99, settlementCostUsd: 77 });
      await service.settle(t.requestId);
      expect(await charged(t.walletId, 100)).toBeCloseTo(6 * 2);
    });

    it('prices each model by its own row, ahead of the catch-all', async () => {
      await row('*', 3, 15);
      await row(SMALL, 1, 5);
      const t = await turn(100);
      await used(t.requestId, MODEL, { inputTokens: 1_000_000, outputTokens: 0, costUsd: 3 });
      await used(t.requestId, SMALL, { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1 });
      await service.settle(t.requestId);
      expect(await charged(t.walletId, 100)).toBeCloseTo((3 + 1) * 2);
    });

    it('prices the small model at the catch-all rate when it has no row of its own, as before', async () => {
      await row('*', 3, 15);
      const t = await turn(100);
      await used(t.requestId, SMALL, { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1, settlementCostUsd: 0.8 });
      await service.settle(t.requestId);
      expect(await charged(t.walletId, 100)).toBeCloseTo(3 * 2);
    });

    it('sizes the hold for that catch-all, and for a row per model', async () => {
      await row('*', 3, 15);
      const catchAll = await authorize((await turn(100)).org, `${PREFIX}-req-${counter}`, 10, TWO_RATES);
      // 1 USD estimated for the small model may be charged as 3, so 10 USD needs 60 credits.
      expect(catchAll.heldCredits).toBeCloseTo(60.02);

      await row(SMALL, 1, 5);
      const perModel = await authorize((await turn(100)).org, `${PREFIX}-req-${counter}`, 10, TWO_RATES);
      expect(perModel.heldCredits).toBeCloseTo(20.02);
    });
  });

  describe('authorizeExecutionBudget', () => {
    it('enlarges the hold to cover the cost limit, and settlement stays within it', async () => {
      const t = await turn(100);
      expect((await wallet(t.walletId)).reservedCredits).toBe(5);

      const result = await authorize(t.org, t.requestId, 10);

      expect(result.affordableProviderCostUsd).toBe(10);
      expect(result.heldCredits).toBeCloseTo(20.01);
      expect((await wallet(t.walletId)).reservedCredits).toBeCloseTo(20.01);

      await spend(t.requestId, 10);
      await service.settle(t.requestId);
      const after = await wallet(t.walletId);
      expect(after.balanceCredits).toBeCloseTo(80);
      expect(after.reservedCredits).toBeCloseTo(0);
    });

    it('releases the unused part of the hold at settlement', async () => {
      const t = await turn(100);
      await authorize(t.org, t.requestId, 10);
      await spend(t.requestId, 1);
      await service.settle(t.requestId);
      const after = await wallet(t.walletId);
      expect([after.balanceCredits, after.reservedCredits]).toEqual([98, expect.closeTo(0)]);
    });

    it('holds only what a short wallet has, and caps the execution to match', async () => {
      const t = await turn(8);
      const result = await authorize(t.org, t.requestId, 10);

      expect(result.heldCredits).toBeCloseTo(8);
      expect(result.affordableProviderCostUsd).toBeCloseTo(3.995);
      await spend(t.requestId, result.affordableProviderCostUsd);
      await service.settle(t.requestId);
      const after = await wallet(t.walletId);
      expect(after.balanceCredits).toBeGreaterThanOrEqual(0);
      expect(after.reservedCredits).toBeCloseTo(0);
      expect(attemptRecharge).not.toHaveBeenCalled();
    });

    it('allows for a pricing row that charges more than the caller estimates, at its own margin', async () => {
      await pricingModel.create({ provider: PROVIDER, model: MODEL, inputCostPerMTokUsd: 6, outputCostPerMTokUsd: 30, marginOverridePct: 75, effectiveFrom: new Date(0) });
      const t = await turn(10);
      const result = await authorize(t.org, t.requestId, 5);
      // 1 USD estimated -> 2 USD at the row's price -> 8 credits at 75% margin.
      expect(result.affordableProviderCostUsd).toBeCloseTo((10 - 0.01) / 8);
      // 100k output tokens: 1.50 USD estimated, 3.00 at the row's price.
      await spend(t.requestId, 1.5 * (result.affordableProviderCostUsd / 1.5), 0, Math.floor((result.affordableProviderCostUsd / 15) * 1_000_000));
      await service.settle(t.requestId);
      expect((await wallet(t.walletId)).balanceCredits).toBeGreaterThanOrEqual(0);
    });

    it('never lowers the cost estimate because a pricing row is cheaper', async () => {
      await pricingModel.create({ provider: PROVIDER, model: MODEL, inputCostPerMTokUsd: 1, outputCostPerMTokUsd: 5, effectiveFrom: new Date(0) });
      const t = await turn(10);
      const result = await authorize(t.org, t.requestId, 100);
      expect(result.affordableProviderCostUsd).toBeCloseTo((10 - 0.01) / 2);
    });

    it('holds once however many times, or how concurrently, it is asked', async () => {
      const t = await turn(100);
      const results = await Promise.all(Array.from({ length: 6 }, () => authorize(t.org, t.requestId, 10)));
      await authorize(t.org, t.requestId, 10);
      expect(new Set(results.map((r) => r.affordableProviderCostUsd))).toEqual(new Set([10]));
      expect((await wallet(t.walletId)).reservedCredits).toBeCloseTo(20.01);
    });

    it('never lets two executions on one wallet hold more than it has', async () => {
      const first = await turn(30);
      const secondId = `${first.requestId}-b`;
      await service.reserve(first.org, 'user-2', secondId, 'conv-2');

      const [a, b] = await Promise.all([
        authorize(first.org, first.requestId, 50),
        authorize(first.org, secondId, 50, RATES, 'user-2'),
      ]);

      expect(a.heldCredits + b.heldCredits).toBeLessThanOrEqual(30);
      expect((await wallet(first.walletId)).reservedCredits).toBeLessThanOrEqual(30);
      await spend(first.requestId, a.affordableProviderCostUsd);
      await spend(secondId, b.affordableProviderCostUsd);
      await Promise.all([service.settle(first.requestId), service.settle(secondId)]);
      const after = await wallet(first.walletId);
      expect(after.balanceCredits).toBeGreaterThanOrEqual(0);
      expect(after.reservedCredits).toBeCloseTo(0);
    });

    it("refuses another organization's reservation and changes nothing", async () => {
      const t = await turn(100);
      await expect(authorize(`${PREFIX}-intruder`, t.requestId, 10)).rejects.toMatchObject({ status: 404 });
      expect((await wallet(t.walletId)).reservedCredits).toBe(5);
    });

    it('refuses a reservation that is already closed', async () => {
      const t = await turn(100);
      await service.release(t.requestId);
      await expect(authorize(t.org, t.requestId, 10)).rejects.toMatchObject({ status: 409 });
      expect((await wallet(t.walletId)).reservedCredits).toBe(0);
    });

    it('frees the extra hold when the reservation is closed while it is being enlarged', async () => {
      const t = await turn(100);
      const original = wallets.tryReserve.bind(wallets);
      jest.spyOn(wallets, 'tryReserve').mockImplementationOnce(async (id, amount) => {
        const held = await original(id, amount);
        await service.release(t.requestId);
        return held;
      });
      await expect(authorize(t.org, t.requestId, 10)).rejects.toMatchObject({ status: 409 });
      expect((await wallet(t.walletId)).reservedCredits).toBeCloseTo(0);
    });
  });

  describe('each reservation is closed exactly once', () => {
    it('concurrent settle calls debit once', async () => {
      const t = await turn(100);
      await spend(t.requestId, 2);
      await Promise.all(Array.from({ length: 5 }, () => service.settle(t.requestId)));
      await service.settle(t.requestId);
      expect((await wallet(t.walletId)).balanceCredits).toBe(96);
      expect(await charges(t.org)).toBe(1);
    });

    it('concurrent release calls free the hold once', async () => {
      const t = await turn(100);
      const second = `${t.requestId}-other`;
      await service.reserve(t.org, 'user-1', second, 'conv-2');
      const results = await Promise.all(Array.from({ length: 5 }, () => service.release(t.requestId)));
      expect(results.filter((r) => r.released)).toHaveLength(1);
      // The other turn's hold is untouched.
      expect((await wallet(t.walletId)).reservedCredits).toBe(5);
    });

    it('a release racing a settlement frees the hold once and never undoes a charge', async () => {
      for (let i = 0; i < 5; i += 1) {
        const t = await turn(100);
        await spend(t.requestId, 2);
        const [, released] = await Promise.all([service.settle(t.requestId), service.release(t.requestId)]);
        const after = await wallet(t.walletId);
        const row = await reservation(t.requestId);
        expect(after.reservedCredits).toBeCloseTo(0);
        expect(row.status).toBe(released.released ? 'released' : 'settled');
        expect(after.balanceCredits).toBe(released.released ? 100 : 96);
      }
    });

    it('the expiry sweep racing a release frees the hold once', async () => {
      const t = await turn(100);
      await reservationModel.updateOne({ requestId: t.requestId }, { expiresAt: new Date(Date.now() - 1000) });
      await Promise.all([service.sweepExpiredReservations(), service.release(t.requestId), service.sweepExpiredReservations()]);
      expect((await wallet(t.walletId)).reservedCredits).toBe(0);
      expect((await reservation(t.requestId)).status).toBe('released');
    });

    it('keeps a reservation pending when its hold could not be freed, so it is retried', async () => {
      const t = await turn(100);
      jest.spyOn(wallets, 'releaseReservedAmount').mockRejectedValueOnce(new Error('db down'));
      await expect(service.release(t.requestId)).rejects.toThrow('db down');
      expect((await reservation(t.requestId)).status).toBe('pending');
      expect((await service.release(t.requestId)).released).toBe(true);
      expect((await wallet(t.walletId)).reservedCredits).toBe(0);
    });

    it('concurrent reserve calls for one requestId leave a single hold', async () => {
      counter += 1;
      const org = `${PREFIX}-org-${counter}`;
      const requestId = `${PREFIX}-req-${counter}`;
      const created = await wallets.getOrCreateWallet(org);
      await walletModel.updateOne({ _id: created._id }, { balanceCredits: 100 });
      const results = await Promise.all(Array.from({ length: 5 }, () => service.reserve(org, 'user-1', requestId, 'conv-1')));
      expect(new Set(results.map((r) => r.reservationId)).size).toBe(1);
      expect((await wallet(created._id.toString())).reservedCredits).toBe(5);
    });
  });

  describe('billing routes are scoped to the caller’s wallet', () => {
    const controller = () =>
      new BillingController(
        {} as any, service, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
        { get: (key: string) => CONFIG[key] } as any,
      );
    const user = (organizationId: string) => ({ sub: 'user-9', organizationId }) as any;

    it("won't settle, release or enlarge another organization's reservation", async () => {
      const t = await turn(100);
      await spend(t.requestId, 2);
      const intruder = user(`${PREFIX}-intruder`);

      await expect(controller().settle(intruder, { requestId: t.requestId })).rejects.toMatchObject({ status: 404 });
      await expect(controller().release(intruder, { requestId: t.requestId })).rejects.toMatchObject({ status: 404 });
      await expect(
        Promise.resolve(controller().reserveExecution(intruder, { requestId: t.requestId, maxProviderCostUsd: 1, models: ['claude-sonnet-4-6'] })),
      ).rejects.toMatchObject({ status: 404 });

      expect((await reservation(t.requestId)).status).toBe('pending');
      expect((await wallet(t.walletId)).balanceCredits).toBe(100);
    });

    it('still lets the owner settle and release', async () => {
      const a = await turn(100);
      await spend(a.requestId, 2);
      await expect(controller().settle(user(a.org), { requestId: a.requestId })).resolves.toMatchObject({ creditsCharged: 4 });
      const b = await turn(100);
      await expect(controller().release(user(b.org), { requestId: b.requestId })).resolves.toEqual({ released: true });
    });

    it('keeps the old answers for an unknown requestId', async () => {
      await expect(controller().release(user('any'), { requestId: `${PREFIX}-none` })).resolves.toEqual({ released: false });
      await expect(controller().settle(user('any'), { requestId: `${PREFIX}-none` })).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('request validation', () => {
    const errors = (body: unknown) => validateSync(plainToInstance(ExecutionBudgetDto, body), { whitelist: true, forbidNonWhitelisted: true });
    const valid = { requestId: 'r', maxProviderCostUsd: 2, models: ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'] };

    it('accepts what python-agent sends', () => expect(errors(valid)).toEqual([]));

    it.each([
      ['a negative budget', { ...valid, maxProviderCostUsd: -1 }],
      ['an oversized budget', { ...valid, maxProviderCostUsd: 101 }],
      ['no models', { ...valid, models: [] }],
      ['a repeated model', { ...valid, models: ['claude-sonnet-4-6', 'claude-sonnet-4-6'] }],
      ['a model of another provider', { ...valid, models: ['llama-3.3-70b-versatile'] }],
      ['a price sent by the caller', { ...valid, rates: RATES }],
      ['a credit amount sent by the caller', { ...valid, heldCredits: 1 }],
      ['an unknown field', { ...valid, organizationId: 'someone-else' }],
    ])('refuses %s', (_name, body) => expect(errors(body).length).toBeGreaterThan(0));
  });
});
