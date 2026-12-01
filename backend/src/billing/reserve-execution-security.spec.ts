import { execFile } from 'child_process';
import { createHmac } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Connection, Model, Types } from 'mongoose';
import { ApiTokensService } from '../api-tokens/api-tokens.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { AgentExecution, AgentExecutionDocument, AgentExecutionSchema } from '../command-center/schemas/agent-execution.schema';
import { OrganizationsService } from '../organizations/organizations.service';
import { UsersService } from '../users/users.service';
import { AutoPayService } from './autopay.service';
import { BillingInvoicePdfService } from './billing-invoice-pdf.service';
import { BillingInvoiceService } from './billing-invoice.service';
import { BillingPageConfigService } from './billing-page-config.service';
import { BillingSubscriptionsService } from './billing-subscriptions.service';
import { BillingThemeService } from './billing-theme.service';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { EntitlementsService } from './entitlements.service';
import { executionModelRate } from './execution-model-rates';
import {
  INTERNAL_EXECUTION_AUDIENCE,
  INTERNAL_EXECUTION_HEADER,
  INTERNAL_EXECUTION_ISSUER,
  internalExecutionKey,
} from './guards/internal-execution.guard';
import { PricingService } from './pricing.service';
import { ReservationService } from './reservation.service';
import { WalletService } from './wallet.service';
import { BillingSettings, BillingSettingsSchema } from './schemas/billing-settings.schema';
import { CreditReservation, CreditReservationDocument, CreditReservationSchema } from './schemas/credit-reservation.schema';
import { ProviderPricing, ProviderPricingSchema } from './schemas/provider-pricing.schema';
import { Wallet, WalletDocument, WalletSchema } from './schemas/wallet.schema';
import { WalletTransaction, WalletTransactionDocument, WalletTransactionSchema } from './schemas/wallet-transaction.schema';

// Phase 3.1: who can move a credit hold. Real HTTP, the real JwtAuthGuard,
// JwtStrategy, billing guards, ValidationPipe, ReservationService and MongoDB;
// only account/session lookup is faked. No model is called. Only documents these
// tests create are removed afterwards.

const PREFIX = `jest-reserve-security-${Date.now()}`;
const JWT_SECRET = 'jest-only-jwt-secret-not-used-anywhere-else';
const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-4-5-20251001';
const MODELS = [SONNET, HAIKU];
const EXECUTE = '/billing/credits/reserve-execution';
const PRICING_COLLECTION = 'jest_reserve_security_pricing';
// 1:1 currency and a 50% margin: 1 USD of cost is charged as 2 credits.
const CONFIG: Record<string, unknown> = {
  'jwt.secret': JWT_SECRET,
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
const CONTRACT: { model: string; inputCostPerMTokUsd: number; outputCostPerMTokUsd: number }[] = JSON.parse(
  readFileSync(join(__dirname, 'execution-model-rates.contract.json'), 'utf8'),
);
const PYTHON_AGENT = resolve(__dirname, '../../../python-agent');
const PYTHON = [join(PYTHON_AGENT, '.venv/Scripts/python.exe'), join(PYTHON_AGENT, '.venv/bin/python')].find(existsSync);

describe('Phase 3.1: internal billing routes (real HTTP and Mongo)', () => {
  let app: INestApplication;
  let url: string;
  let connection: Connection;
  let service: ReservationService;
  let wallets: WalletService;
  let walletModel: Model<WalletDocument>;
  let reservationModel: Model<CreditReservationDocument>;
  let executionModel: Model<AgentExecutionDocument>;
  let transactionModel: Model<WalletTransactionDocument>;
  const jwt = new JwtService();
  const organizationIds: Types.ObjectId[] = [];
  const userIds: Types.ObjectId[] = [];
  const requestIds: string[] = [];
  const accounts = new Map<string, { _id: Types.ObjectId; email: string; roles: string[]; organizationId: string }>();
  let counter = 0;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    delete process.env.INTERNAL_EXECUTION_SECRET;
    delete process.env.DYNAMIC_AGENTS_MAX_COST_USD;
    const unused = [
      BillingService, BillingSubscriptionsService, BillingInvoiceService, BillingInvoicePdfService,
      BillingThemeService, BillingPageConfigService, EntitlementsService,
    ].map((provide) => ({ provide, useValue: {} }));
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule,
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: Wallet.name, schema: WalletSchema },
          { name: WalletTransaction.name, schema: WalletTransactionSchema },
          { name: CreditReservation.name, schema: CreditReservationSchema },
          // A pricing table of its own. The routes price 'anthropic', so rows other
          // suites leave in the shared one would otherwise change every hold here.
          { name: ProviderPricing.name, schema: ProviderPricingSchema, collection: PRICING_COLLECTION },
          { name: AgentExecution.name, schema: AgentExecutionSchema },
          { name: BillingSettings.name, schema: BillingSettingsSchema },
        ]),
      ],
      controllers: [BillingController],
      providers: [
        ...unused,
        JwtStrategy,
        ReservationService,
        WalletService,
        PricingService,
        { provide: AutoPayService, useValue: { attemptRecharge: jest.fn().mockResolvedValue(false) } },
        { provide: ConfigService, useValue: { get: (key: string) => CONFIG[key] } },
        { provide: ApiTokensService, useValue: { authenticateToken: async (token: string) => patUsers.get(token) ?? null } },
        {
          provide: UsersService,
          useValue: {
            resolveSession: async (p: { sub: string }) => (accounts.has(p.sub) ? { user: accounts.get(p.sub), login: accounts.get(p.sub) } : null),
            touchSessionIfStale: async () => undefined,
            resolveFeatures: async () => undefined,
          },
        },
        { provide: OrganizationsService, useValue: { findOrgStatus: async () => ({ status: 'active' }) } },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true })); // as main.ts
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    connection = moduleRef.get(getModelToken(Wallet.name)).db;
    service = moduleRef.get(ReservationService);
    wallets = moduleRef.get(WalletService);
    walletModel = moduleRef.get(getModelToken(Wallet.name));
    reservationModel = moduleRef.get(getModelToken(CreditReservation.name));
    executionModel = moduleRef.get(getModelToken(AgentExecution.name));
    transactionModel = moduleRef.get(getModelToken(WalletTransaction.name));
    await reservationModel.init(); // the unique requestId index must exist
  });

  const patUsers = new Map<string, Record<string, unknown>>();

  afterAll(async () => {
    const orgs = { $in: organizationIds.map(String) };
    await Promise.all([
      connection.collection('organizations').deleteMany({ _id: { $in: organizationIds } }),
      connection.collection('users').deleteMany({ _id: { $in: userIds } }),
      connection.collection('delegated_executions').deleteMany({ requestId: { $in: requestIds } }),
      walletModel.deleteMany({ organizationId: orgs }),
      reservationModel.deleteMany({ organizationId: orgs }),
      executionModel.deleteMany({ requestId: { $in: requestIds } }),
      transactionModel.deleteMany({ organizationId: orgs }),
      connection.collection(PRICING_COLLECTION).deleteMany({}),
    ]);
    await app.close();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.INTERNAL_EXECUTION_SECRET;
    delete process.env.DYNAMIC_AGENTS_MAX_COST_USD;
  });

  // --- fixtures -----------------------------------------------------------

  async function member(organizationId: string, fields: Record<string, unknown> = {}) {
    const _id = new Types.ObjectId();
    userIds.push(_id);
    const roles = (fields.roles as string[]) ?? ['user'];
    await connection.collection('users').insertOne({ _id, organizationId, active: true, email: `${_id}@${PREFIX}.test`, ...fields, roles });
    accounts.set(_id.toString(), { _id, email: `${_id}@${PREFIX}.test`, roles, organizationId });
    return _id.toString();
  }

  async function organization(settings: Record<string, unknown> | null = { enabled: true }, balance = 100) {
    const _id = new Types.ObjectId();
    organizationIds.push(_id);
    await connection.collection('organizations').insertOne({ _id, name: PREFIX, slug: `${PREFIX}-${_id}`, status: 'active', ...(settings ? { dynamicAgentsSettings: settings } : {}) });
    const id = _id.toString();
    const wallet = await wallets.getOrCreateWallet(id);
    await walletModel.updateOne({ _id: wallet._id }, { balanceCredits: balance });
    return { id, walletId: wallet._id.toString(), userId: await member(id) };
  }

  const nextRequestId = () => {
    counter += 1;
    const requestId = `${PREFIX}-req-${counter}`;
    requestIds.push(requestId);
    return requestId;
  };

  /** A chat turn whose reservation python-agent has already made. */
  async function turn(settings: Record<string, unknown> | null = { enabled: true }, balance = 100) {
    const org = await organization(settings, balance);
    const requestId = nextRequestId();
    await service.reserve(org.id, org.userId, requestId, 'conv-1');
    return { ...org, requestId };
  }
  type Turn = Awaited<ReturnType<typeof turn>>;

  const wallet = async (id: string) => (await walletModel.findById(id).lean())!;
  const held = async (t: Turn) => (await wallet(t.walletId)).reservedCredits;
  const reservation = async (requestId: string) => (await reservationModel.findOne({ requestId }).lean())!;
  const spend = (t: Turn, costUsd: number) =>
    executionModel.create({ requestId: t.requestId, organizationId: t.id, userId: t.userId, kind: 'llm', name: 'planner', provider: 'jest-unpriced', model: 'jest-unpriced', inputTokens: 0, outputTokens: 0, costUsd } as any);

  // --- credentials --------------------------------------------------------

  const sign = (payload: object, secret: string | Buffer = JWT_SECRET, expiresIn: string | number = '5m') =>
    jwt.sign({ ...payload }, { secret: secret as string, algorithm: 'HS256', expiresIn });

  const sessionToken = (userId: string, extra: Record<string, unknown> = {}) => {
    const account = accounts.get(userId)!;
    return sign({ sub: userId, email: account.email, roles: account.roles, organizationId: account.organizationId, jti: `jti-${userId}`, ...extra });
  };
  const serviceToken = (t: { userId: string; id: string }) => sign({ sub: t.userId, organizationId: t.id, roles: ['service'] });

  const body = (t: Turn, extra: Record<string, unknown> = {}) => ({ requestId: t.requestId, maxProviderCostUsd: 2, models: MODELS, ...extra });

  interface TokenOptions { claims?: Record<string, unknown>; key?: Buffer | string; expiresIn?: string | number }
  const internalToken = (t: Turn, sent: Record<string, unknown>, { claims = {}, key, expiresIn = 60 }: TokenOptions = {}) =>
    sign(
      {
        iss: INTERNAL_EXECUTION_ISSUER, aud: INTERNAL_EXECUTION_AUDIENCE, sub: t.userId, organizationId: t.id,
        requestId: sent.requestId, maxProviderCostUsd: sent.maxProviderCostUsd, models: sent.models, ...claims,
      },
      key ?? internalExecutionKey(JWT_SECRET, undefined)!,
      expiresIn,
    );

  async function post(path: string, payload: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: (await response.json()) as any };
  }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  /** What python-agent sends: both credentials. */
  const execute = (t: Turn, sent: Record<string, unknown> = body(t), options: TokenOptions = {}) =>
    post(EXECUTE, sent, { ...bearer(serviceToken(t)), [INTERNAL_EXECUTION_HEADER]: internalToken(t, sent, options) });

  const expectUntouched = async (t: Turn) => {
    expect(await held(t)).toBe(5);
    const row = await reservation(t.requestId);
    expect([row.status, row.estimatedCredits, row.executionBudgetAuthorizedAt]).toEqual(['pending', 5, undefined]);
  };

  // --- who may call -------------------------------------------------------

  describe('who may call reserve-execution', () => {
    it('refuses a request with no credentials, even with a valid internal token', async () => {
      const t = await turn();
      expect((await post(EXECUTE, body(t))).status).toBe(401);
      expect((await post(EXECUTE, body(t), { [INTERNAL_EXECUTION_HEADER]: internalToken(t, body(t)) })).status).toBe(401);
      expect((await post(EXECUTE, body(t), bearer(sign({ sub: t.userId, roles: ['service'] }, 'someone-elses-secret')))).status).toBe(401);
      await expectUntouched(t);
    });

    it.each([['a normal user', ['user']], ['an admin', ['admin']], ['the owner', ['owner', 'admin']]])(
      'refuses %s, with or without a stolen internal token',
      async (_who, roles) => {
        const t = await turn();
        const userId = await member(t.id, { roles });
        const mine = { ...t, userId: t.userId };
        for (const caller of [userId, t.userId]) {
          if (caller === t.userId) accounts.get(caller)!.roles = roles;
          expect((await post(EXECUTE, body(t), bearer(sessionToken(caller)))).status).toBe(403);
          const stolen = { ...bearer(sessionToken(caller)), [INTERNAL_EXECUTION_HEADER]: internalToken(mine, body(t)) };
          expect((await post(EXECUTE, body(t), stolen)).status).toBe(403);
        }
        await expectUntouched(t);
      },
    );

    it('refuses an API token', async () => {
      const t = await turn();
      patUsers.set('pat_jest', { sub: t.userId, organizationId: t.id, roles: ['admin'], authMethod: 'api_token' });
      const headers = { ...bearer('pat_jest'), [INTERNAL_EXECUTION_HEADER]: internalToken(t, body(t)) };
      expect((await post(EXECUTE, body(t), headers)).status).toBe(403);
      await expectUntouched(t);
    });

    it("doesn't treat a login session as a service call because its roles say so", async () => {
      const t = await turn();
      accounts.get(t.userId)!.roles = ['service'];
      const headers = { ...bearer(sessionToken(t.userId)), [INTERNAL_EXECUTION_HEADER]: internalToken(t, body(t)) };
      expect((await post(EXECUTE, body(t), headers)).status).toBe(403);
      await expectUntouched(t);
    });

    it('refuses the service token on its own', async () => {
      const t = await turn();
      expect((await post(EXECUTE, body(t), bearer(serviceToken(t)))).status).toBe(403);
      await expectUntouched(t);
    });

    it.each<[string, TokenOptions]>([
      ['signed with JWT_SECRET, as user tokens are', { key: JWT_SECRET }],
      ['signed with another key', { key: internalExecutionKey('another-jwt-secret', undefined)! }],
      ['expired', { expiresIn: -120 }],
      ['valid for too long', { expiresIn: 3600 }],
      ['for another audience', { claims: { aud: 'haive-backend:something-else' } }],
      ['from another issuer', { claims: { iss: 'someone' } }],
      ['for another reservation', { claims: { requestId: 'another-request' } }],
      ['for another cost limit', { claims: { maxProviderCostUsd: 1 } }],
      ['for other models', { claims: { models: [HAIKU] } }],
      ['for another organization', { claims: { organizationId: new Types.ObjectId().toString() } }],
      ['for another user', { claims: { sub: new Types.ObjectId().toString() } }],
    ])('refuses an internal token %s', async (_why, options) => {
      const t = await turn();
      expect((await execute(t, body(t), options)).status).toBe(403);
      await expectUntouched(t);
    });

    it('refuses an unsigned or garbled internal token', async () => {
      const t = await turn();
      const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${internalToken(t, body(t)).split('.')[1]}.`;
      for (const token of [unsigned, 'not-a-token']) {
        expect((await post(EXECUTE, body(t), { ...bearer(serviceToken(t)), [INTERNAL_EXECUTION_HEADER]: token })).status).toBe(403);
      }
      await expectUntouched(t);
    });

    it('uses a dedicated secret when one is set, and refuses everything if it is too short', async () => {
      const t = await turn();
      process.env.INTERNAL_EXECUTION_SECRET = 'short';
      expect((await execute(t, body(t), { key: 'short' })).status).toBe(403);
      process.env.INTERNAL_EXECUTION_SECRET = 'a-dedicated-secret-of-at-least-32-characters';
      expect((await execute(t)).status).toBe(403); // the derived key no longer works
      expect((await execute(t, body(t), { key: process.env.INTERNAL_EXECUTION_SECRET })).status).toBe(201);
    });

    it('derives the key the way python-agent does', () => {
      const expected = createHmac('sha256', JWT_SECRET).update('haive/internal/execution-budget/v1').digest();
      expect(internalExecutionKey(JWT_SECRET, undefined)).toEqual(expected);
      expect(internalExecutionKey(undefined, undefined)).toBeNull();
    });

    it('accepts python-agent’s two credentials and holds at the server’s rates', async () => {
      const t = await turn();
      const result = await execute(t);
      expect(result.status).toBe(201);
      expect(result.body.affordableProviderCostUsd).toBe(2);
      // 2 USD at a 50% margin is 4 credits, plus 0.01 rounding per model; the turn already held 5.
      expect(result.body.heldCredits).toBeCloseTo(5);
      expect(result.body.rates).toEqual(MODELS.map((m) => executionModelRate(m)));
    });
  });

  // --- pricing ------------------------------------------------------------

  describe('pricing comes from the server', () => {
    it.each([
      ['rates', { rates: [{ provider: 'anthropic', model: SONNET, inputCostPerMTokUsd: 0.000001, outputCostPerMTokUsd: 0.000001 }] }],
      ['a credit amount', { heldCredits: 100 }],
      ['a margin', { marginOverridePct: 0 }],
      ['an organization', { organizationId: 'someone-else' }],
      ['an over-large cost limit', { maxProviderCostUsd: 101 }],
      ['a negative cost limit', { maxProviderCostUsd: -5 }],
      ['a non-Anthropic model', { models: ['llama-3.3-70b-versatile'] }],
    ])('refuses a request carrying %s, even from the internal caller', async (_what, extra) => {
      const t = await turn();
      expect((await execute(t, body(t, extra))).status).toBe(400);
      await expectUntouched(t);
    });

    it('still sizes the hold for a pricing row that charges more than the estimate', async () => {
      await connection.collection(PRICING_COLLECTION).insertOne({ provider: 'anthropic', model: '*', inputCostPerMTokUsd: 3, outputCostPerMTokUsd: 15, effectiveFrom: new Date(0), effectiveTo: null });
      try {
        const t = await turn();
        // Haiku is estimated at 1/5 but settles at the catch-all's 3/15: 2 USD needs 12 credits.
        expect((await execute(t)).body.heldCredits).toBeCloseTo(12.02);
      } finally {
        await connection.collection(PRICING_COLLECTION).deleteMany({});
      }
    });

    it('matches the rate contract python-agent is tested against', () => {
      for (const expected of CONTRACT) {
        expect(executionModelRate(expected.model, {})).toEqual({ provider: 'anthropic', ...expected });
      }
    });

    it('follows the same family override variables as python-agent, ignoring unusable values', () => {
      const env = { ANTHROPIC_SONNET_INPUT_COST_PER_MTOK: '4', ANTHROPIC_SONNET_OUTPUT_COST_PER_MTOK: '-1' } as NodeJS.ProcessEnv;
      expect(executionModelRate(SONNET, env)).toMatchObject({ inputCostPerMTokUsd: 4, outputCostPerMTokUsd: 15 });
    });
  });

  // --- ownership ----------------------------------------------------------

  describe('ownership of the reservation and its execution', () => {
    it("can't touch another organization's reservation", async () => {
      const victim = await turn();
      const other = await turn();
      const attack = { ...other, requestId: victim.requestId };
      expect((await execute(attack, body(attack))).status).toBe(404);
      await expectUntouched(victim);
      await expectUntouched(other);
    });

    it("can't touch another user's reservation in the same organization", async () => {
      const victim = await turn();
      const attack = { ...victim, userId: await member(victim.id) };
      expect((await execute(attack, body(attack))).status).toBe(404);
      await expectUntouched(victim);
    });

    it('refuses an unknown parent execution', async () => {
      const t = await turn();
      expect((await execute(t, body(t, { requestId: `${PREFIX}-no-such-turn` }))).status).toBe(404);
      await expectUntouched(t);
    });

    it.each([['organization', 'organizationId'], ['user', 'userId']])(
      'refuses when a model call under the request belongs to another %s',
      async (_what, field) => {
        const t = await turn();
        await executionModel.create({ requestId: t.requestId, organizationId: t.id, userId: t.userId, kind: 'llm', name: 'child', [field]: new Types.ObjectId().toString() } as any);
        expect((await execute(t)).status).toBe(404);
        await expectUntouched(t);
      },
    );

    it('refuses when the delegated-execution record belongs to someone else', async () => {
      const t = await turn();
      await connection.collection('delegated_executions').insertOne({ requestId: t.requestId, organizationId: new Types.ObjectId().toString(), userId: t.userId });
      expect((await execute(t)).status).toBe(404);
      await expectUntouched(t);
    });

    it('accepts the owner’s own earlier model calls, including one that recorded no user', async () => {
      const t = await turn();
      await spend(t, 0.01);
      await executionModel.create({ requestId: t.requestId, organizationId: t.id, userId: '', kind: 'llm', name: 'classifier' } as any);
      expect((await execute(t)).status).toBe(201);
    });

    it.each<[string, (t: Turn) => Promise<unknown>]>([
      ['has not turned delegation on', (t) => connection.collection('organizations').updateOne({ _id: new Types.ObjectId(t.id) }, { $set: { 'dynamicAgentsSettings.enabled': false } })],
      ['is suspended', (t) => connection.collection('organizations').updateOne({ _id: new Types.ObjectId(t.id) }, { $set: { status: 'suspended' } })],
      ['has deactivated the user', (t) => connection.collection('users').updateOne({ _id: new Types.ObjectId(t.userId) }, { $set: { active: false } })],
      ['no longer has the user', (t) => connection.collection('users').updateOne({ _id: new Types.ObjectId(t.userId) }, { $set: { organizationId: 'moved' } })],
    ])('refuses when the organization %s', async (_why, change) => {
      const t = await turn();
      await change(t);
      expect((await execute(t)).status).toBe(403);
      await expectUntouched(t);
    });

    it('refuses an organization with no delegation settings', async () => {
      const t = await turn(null);
      expect((await execute(t)).status).toBe(403);
      await expectUntouched(t);
    });
  });

  // --- limits -------------------------------------------------------------

  describe('maximum reservation and wallet limits', () => {
    it('lowers the cost limit to the platform maximum', async () => {
      const t = await turn();
      const result = await execute(t, body(t, { maxProviderCostUsd: 100 }));
      expect(result.body.affordableProviderCostUsd).toBe(2);
      expect(await held(t)).toBeCloseTo(5);
    });

    it.each(['', '   ', 'lots'])('keeps the default maximum when the setting is "%s"', async (value) => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = value;
      const t = await turn();
      expect((await execute(t, body(t, { maxProviderCostUsd: 100 }))).body.affordableProviderCostUsd).toBe(2);
    });

    it('follows the platform maximum configured on the server', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const t = await turn();
      expect((await execute(t, body(t, { maxProviderCostUsd: 100 }))).body.affordableProviderCostUsd).toBe(10);
      expect(await held(t)).toBeCloseTo(20.02);
    });

    it("applies the organization's own lower limit", async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const t = await turn({ enabled: true, maxCostUsd: 4 });
      expect((await execute(t, body(t, { maxProviderCostUsd: 100 }))).body.affordableProviderCostUsd).toBe(4);
      expect(await held(t)).toBeCloseTo(8.02);
    });

    it("never lets an organization's setting raise the platform maximum", async () => {
      const t = await turn({ enabled: true, maxCostUsd: 100 });
      expect((await execute(t, body(t, { maxProviderCostUsd: 100 }))).body.affordableProviderCostUsd).toBe(2);
    });

    it('never holds more than the wallet has, and leaves the balance alone', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '100';
      const t = await turn({ enabled: true }, 8);
      const result = await execute(t, body(t, { maxProviderCostUsd: 100 }));
      expect(result.body.heldCredits).toBeCloseTo(8);
      const after = await wallet(t.walletId);
      expect([after.balanceCredits, after.reservedCredits]).toEqual([8, expect.closeTo(8)]);
    });
  });

  // --- duplicates, expiry, closing ----------------------------------------

  describe('repeats and replays', () => {
    beforeEach(() => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
    });

    it('holds once for identical concurrent and later requests, and answers them alike', async () => {
      const t = await turn();
      const sent = body(t, { maxProviderCostUsd: 10 });
      const results = await Promise.all(Array.from({ length: 6 }, () => execute(t, sent)));
      results.push(await execute(t, sent));
      expect(new Set(results.map((r) => r.status))).toEqual(new Set([201]));
      expect(new Set(results.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(await held(t)).toBeCloseTo(20.02);
    });

    it('gives a repeat the stored answer even after prices change', async () => {
      const t = await turn();
      const first = await execute(t, body(t, { maxProviderCostUsd: 10 }));
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '1';
      const repeat = await execute(t, body(t, { maxProviderCostUsd: 10 }));
      expect(repeat.body).toEqual(first.body);
    });

    it.each([['another cost limit', { maxProviderCostUsd: 9 }], ['other models', { models: [HAIKU] }]])(
      'refuses a second authorization with %s',
      async (_what, extra) => {
        const t = await turn();
        await execute(t, body(t, { maxProviderCostUsd: 10 }));
        expect((await execute(t, body(t, { maxProviderCostUsd: 10, ...extra }))).status).toBe(409);
        expect(await held(t)).toBeCloseTo(20.02);
      },
    );

    it('replaying a captured request after settlement changes nothing', async () => {
      const t = await turn();
      const sent = body(t);
      const headers = { ...bearer(serviceToken(t)), [INTERNAL_EXECUTION_HEADER]: internalToken(t, sent) };
      expect((await post(EXECUTE, sent, headers)).status).toBe(201);
      await service.settle(t.requestId);
      expect((await post(EXECUTE, sent, headers)).status).toBe(409);
      expect(await held(t)).toBeCloseTo(0);
    });

    it("won't hand a requestId to another organization's reserve", async () => {
      const t = await turn();
      const other = await organization();
      const result = await post('/billing/credits/reserve', { requestId: t.requestId, conversationId: 'c' }, bearer(serviceToken(other)));
      expect(result.status).toBe(409);
      expect(result.body.reservationId).toBeUndefined();
      expect((await wallet(other.walletId)).reservedCredits).toBe(0);
    });
  });

  describe('expired, cancelled and failed executions', () => {
    const expire = (t: Turn) => reservationModel.updateOne({ requestId: t.requestId }, { expiresAt: new Date(Date.now() - 1000) });

    it("won't enlarge or revive an expired reservation, and the sweep frees it once", async () => {
      const t = await turn();
      await expire(t);
      expect((await execute(t)).status).toBe(409);
      await expectUntouched(t);
      expect((await reservation(t.requestId)).expiresAt.getTime()).toBeLessThan(Date.now());
      await service.sweepExpiredReservations();
      await service.sweepExpiredReservations();
      expect(await held(t)).toBe(0);
      expect((await execute(t)).status).toBe(409);
    });

    it("doesn't extend the expiry on a repeat", async () => {
      const t = await turn();
      await execute(t);
      await expire(t);
      expect((await execute(t)).status).toBe(409);
      await service.sweepExpiredReservations();
      expect(await held(t)).toBe(0);
    });

    it('frees the extra when the reservation expires while it is being enlarged', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const t = await turn();
      const original = wallets.tryReserve.bind(wallets);
      jest.spyOn(wallets, 'tryReserve').mockImplementationOnce(async (id, amount) => {
        const ok = await original(id, amount);
        await expire(t);
        return ok;
      });
      expect((await execute(t, body(t, { maxProviderCostUsd: 10 }))).status).toBe(409);
      expect(await held(t)).toBeCloseTo(5);
    });

    it('frees the extra when recording it fails', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const t = await turn();
      jest.spyOn(reservationModel, 'updateOne').mockRejectedValueOnce(new Error('db down'));
      expect((await execute(t, body(t, { maxProviderCostUsd: 10 }))).status).toBe(500);
      await expectUntouched(t);
    });

    it('frees the extra only once when the write landed but its answer was lost', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const t = await turn();
      const original = reservationModel.updateOne.bind(reservationModel);
      jest.spyOn(reservationModel, 'updateOne').mockImplementationOnce((async (filter: any, update: any) => {
        await original(filter, update);
        throw new Error('connection reset');
      }) as any);
      expect((await execute(t, body(t, { maxProviderCostUsd: 10 }))).status).toBe(500);
      expect(await held(t)).toBeCloseTo(20.02);
      await service.release(t.requestId);
      expect(await held(t)).toBeCloseTo(0);
    });
  });

  describe('settlement and release stay as before', () => {
    it('reserves, enlarges, settles at actual use and frees the rest', async () => {
      process.env.DYNAMIC_AGENTS_MAX_COST_USD = '10';
      const org = await organization();
      const t = { ...org, requestId: nextRequestId() };
      const auth = bearer(serviceToken(t));
      expect((await post('/billing/credits/reserve', { requestId: t.requestId, conversationId: 'c' }, auth)).status).toBe(201);
      expect((await execute(t, body(t, { maxProviderCostUsd: 10 }))).status).toBe(201);
      await spend(t, 3);
      const settled = await post('/billing/credits/settle', { requestId: t.requestId }, auth);
      const again = await post('/billing/credits/settle', { requestId: t.requestId }, auth);
      expect([settled.body.creditsCharged, again.body.creditsCharged]).toEqual([6, 6]);
      const after = await wallet(t.walletId);
      expect([after.balanceCredits, after.reservedCredits]).toEqual([94, expect.closeTo(0)]);
      expect(await transactionModel.countDocuments({ organizationId: t.id, type: 'AI_USAGE' })).toBe(1);
    });

    it('releases an enlarged hold once, charging nothing', async () => {
      const t = await turn();
      await execute(t);
      const auth = bearer(serviceToken(t));
      expect((await post('/billing/credits/release', { requestId: t.requestId }, auth)).body).toEqual({ released: true });
      expect((await post('/billing/credits/release', { requestId: t.requestId }, auth)).body).toEqual({ released: false });
      const after = await wallet(t.walletId);
      expect([after.balanceCredits, after.reservedCredits]).toEqual([100, expect.closeTo(0)]);
    });
  });

  // --- the other routes that move holds -----------------------------------

  describe('no other route moves a hold for a user', () => {
    const calls = (t: Turn) =>
      [
        ['/billing/credits/reserve', { requestId: `${t.requestId}-mine`, conversationId: 'c' }],
        ['/billing/credits/settle', { requestId: t.requestId }],
        ['/billing/credits/release', { requestId: t.requestId }],
      ] as const;

    it.each([['a normal user', ['user']], ['an admin', ['admin']], ['the owner', ['owner', 'admin']]])(
      'refuses %s on reserve, settle and release, their own turn included',
      async (_who, roles) => {
        const t = await turn();
        accounts.get(t.userId)!.roles = roles;
        for (const [path, payload] of calls(t)) {
          expect((await post(path, payload, bearer(sessionToken(t.userId)))).status).toBe(403);
        }
        await expectUntouched(t);
        expect(await reservationModel.countDocuments({ organizationId: t.id })).toBe(1);
      },
    );

    it('refuses an API token and a missing token', async () => {
      const t = await turn();
      patUsers.set('pat_jest_2', { sub: t.userId, organizationId: t.id, roles: ['admin'], authMethod: 'api_token' });
      for (const [path, payload] of calls(t)) {
        expect((await post(path, payload, bearer('pat_jest_2'))).status).toBe(403);
        expect((await post(path, payload)).status).toBe(401);
      }
      await expectUntouched(t);
    });

    it("keeps a service call for another organization away from a turn's hold", async () => {
      const t = await turn();
      const other = await organization();
      for (const path of ['/billing/credits/settle', '/billing/credits/release']) {
        expect((await post(path, { requestId: t.requestId }, bearer(serviceToken(other)))).status).toBe(404);
      }
      await expectUntouched(t);
    });
  });

  // --- the real python client ---------------------------------------------

  (PYTHON ? it : it.skip)('works with python-agent’s real billing client end to end', async () => {
    const org = await organization();
    const requestId = nextRequestId();
    const script = [
      'import json',
      'from app.billing import client',
      `org, user, rid = ${JSON.stringify(org.id)}, ${JSON.stringify(org.userId)}, ${JSON.stringify(requestId)}`,
      'client.reserve(org, user, rid, "conv-py")',
      'first = client.reserve_execution_budget(org, user, rid, 2.0)',
      'second = client.reserve_execution_budget(org, user, rid, 2.0)',
      'print(json.dumps({"first": first, "second": second, "settled": client.settle(org, user, rid)}))',
    ].join('\n');
    const stdout = await new Promise<string>((done, fail) => {
      execFile(
        PYTHON!,
        ['-c', script],
        {
          cwd: PYTHON_AGENT,
          timeout: 60_000,
          // Set here so python-agent's own .env supplies none of them.
          env: {
            ...process.env, JWT_SECRET, BACKEND_URL: url, INTERNAL_EXECUTION_SECRET: '',
            ANTHROPIC_MODEL: SONNET, ANTHROPIC_ROUTING_MODEL: HAIKU,
          },
        },
        (error, out, err) => (error ? fail(new Error(`${error.message}\n${err}`)) : done(out)),
      );
    });
    const result = JSON.parse(stdout.trim().split('\n').pop()!);
    expect([result.first, result.second]).toEqual([2, 2]);
    expect(result.settled.creditsCharged).toBe(0); // no model was called
    expect((await reservation(requestId)).status).toBe('settled');
    expect((await wallet(org.walletId)).reservedCredits).toBeCloseTo(0);
  }, 90_000);
});
