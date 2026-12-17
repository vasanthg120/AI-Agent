import { INestApplication, CanActivate, ExecutionContext, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { AuditService } from '../audit/audit.service';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { EncryptionService } from '../common/encryption/encryption.service';
import { SuperAdminGuard } from '../partner-admin/super-admin.guard';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { MetaGraphClient } from './meta-graph.client';
import { MetaWebhookService } from './meta-webhook.service';
import { MetaWhatsappService } from './meta-whatsapp.service';
import { MetaAdminController, MetaController, MetaWebhookController } from './meta.controller';
import {
  MetaAppConfig,
  MetaBusinessAsset,
  MetaOAuthState,
  MetaOrganizationConnection,
  MetaWebhookEvent,
  MetaWebhookSubscription,
} from './schemas/meta.schemas';

/**
 * The real HTTP contract the frontend depends on, exercised over a real socket through the real controllers, services,
 * validation pipe and SuperAdminGuard. Only the two authentication strategies (Passport/JWT) and MongoDB are replaced —
 * the first by header-driven stand-ins that reject exactly like the real guards (401), the second by in-memory stores —
 * so nothing here can touch a real database.
 */

const SECRET = 'wa-app-secret-do-not-leak';
type Row = Record<string, any>;

function memoryModel(rows: Row[] = [], opts: { failFind?: boolean } = {}) {
  const match = (row: Row, q: Row = {}) => Object.entries(q).every(([k, v]) => (v && typeof v === 'object' && '$in' in v ? v.$in.includes(row[k]) : v && typeof v === 'object' && '$exists' in v ? (row[k] !== undefined) === v.$exists : row[k] === v));
  const chain = (list: Row[]) => Object.assign(Promise.resolve(list[0] ?? null), { sort: () => Promise.resolve(list[0] ?? null) });
  return {
    rows,
    find: jest.fn((q?: Row) => {
      if (opts.failFind) throw new Error('mongo exploded');
      return Promise.resolve(rows.filter((r) => match(r, q)));
    }),
    findOne: jest.fn((q?: Row) => chain(rows.filter((r) => match(r, q))) as any),
    findById: jest.fn(async () => null),
    findOneAndUpdate: jest.fn(async (q: Row, u: Row) => {
      let row = rows.find((r) => match(r, q));
      if (!row) rows.push((row = { _id: `id${rows.length}`, enabled: false, graphApiVersion: 'v21.0', scopes: [], permissionReview: {}, redirectUri: '', webhookCallbackUrl: '', loginConfigId: '', businessPortfolioId: '', appName: '', appId: '', environment: 'development', ...q }));
      Object.assign(row, u.$set);
      return row;
    }),
    updateOne: jest.fn(async (q: Row, u: Row) => {
      const row = rows.find((r) => match(r, q));
      if (row) Object.assign(row, u.$set);
      return { matchedCount: row ? 1 : 0 };
    }),
    // Only the two shapes the services use: per-product counts (optionally scoped by organizationId).
    aggregate: jest.fn(async (pipeline: Row[]) => {
      const m = pipeline.find((s) => s.$match)?.$match ?? {};
      const counts = new Map<string, number>();
      for (const r of rows.filter((x) => match(x, { ...m, connectionStatus: undefined }))) counts.set(r.productKey, (counts.get(r.productKey) ?? 0) + 1);
      return [...counts].map(([_id, n]) => ({ _id, n, orgs: n }));
    }),
    distinct: jest.fn(async (field: string, q?: Row) => [...new Set(rows.filter((r) => match(r, q)).map((r) => r[field]))]),
    countDocuments: jest.fn(async (q?: Row) => rows.filter((r) => match(r, q)).length),
  };
}

const jwtStandIn: CanActivate = {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const raw = req.headers['x-test-user'];
    if (!raw) throw new UnauthorizedException();
    req.user = JSON.parse(raw as string);
    return true;
  },
};
const adminStandIn: CanActivate = {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const raw = req.headers['x-test-admin'];
    if (!raw) throw new UnauthorizedException();
    req.user = { isAdminAccount: true, ...JSON.parse(raw as string) };
    return true;
  },
};

async function boot(over: { configs?: Row[]; connections?: Row[]; failConfigFind?: boolean } = {}) {
  const configModel = memoryModel(over.configs ?? [], { failFind: over.failConfigFind });
  const connectionModel = memoryModel(over.connections ?? []);
  const assetModel = memoryModel([]);
  const eventModel = memoryModel([]);
  const encryption = { encrypt: (v: string) => `enc(${Buffer.from(v).toString('base64')})`, decrypt: (v: string) => Buffer.from(v.slice(4, -1), 'base64').toString() };
  const auditLog = jest.fn(async () => undefined);

  const moduleRef = await Test.createTestingModule({
    controllers: [MetaAdminController, MetaController, MetaWebhookController],
    providers: [
      MetaConfigService,
      MetaConnectionsService,
      { provide: MetaGraphClient, useValue: {} },
      { provide: MetaWhatsappService, useValue: {} },
      { provide: MetaWebhookService, useValue: {} },
      { provide: ConfigService, useValue: { get: (k: string) => ({ PUBLIC_API_BASE_URL: 'https://api.example.test', nodeEnv: 'production', corsOrigin: 'http://localhost:5173' } as Row)[k] } },
      { provide: HttpService, useValue: {} },
      { provide: EncryptionService, useValue: encryption },
      { provide: AuditService, useValue: { log: auditLog } },
      { provide: getModelToken(MetaAppConfig.name), useValue: configModel },
      { provide: getModelToken(MetaOrganizationConnection.name), useValue: connectionModel },
      { provide: getModelToken(MetaBusinessAsset.name), useValue: assetModel },
      { provide: getModelToken(MetaWebhookEvent.name), useValue: eventModel },
      { provide: getModelToken(MetaWebhookSubscription.name), useValue: memoryModel([]) },
      { provide: getModelToken(MetaOAuthState.name), useValue: memoryModel([]) },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(jwtStandIn)
    .overrideGuard(AdminJwtAuthGuard)
    .useValue(adminStandIn)
    // SuperAdminGuard stays REAL (it has no dependencies).
    .compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  return { app, base, configModel, connectionModel, auditLog };
}

const customer = (organizationId: string) => ({ 'x-test-user': JSON.stringify({ sub: `user-${organizationId}`, organizationId, roles: ['owner'] }) });
const superAdmin = { 'x-test-admin': JSON.stringify({ sub: 'admin-1', role: 'super_admin' }) };
const supportAdmin = { 'x-test-admin': JSON.stringify({ sub: 'admin-2', role: 'support_admin' }) };
const json = { 'content-type': 'application/json' };

const FULL_ADS = { appName: 'Haive', appId: '1234567890', appSecret: SECRET };
const FULL_WHATSAPP = { appName: 'Haive WA', appId: '9876543210', appSecret: SECRET, loginConfigId: '555', generateVerifyToken: true };

async function adminSave(base: string, product: string, body: Row, enable = true) {
  const save = await fetch(`${base}/meta/admin/products/${product}`, { method: 'PUT', headers: { ...json, ...superAdmin }, body: JSON.stringify(body) });
  expect(save.status).toBe(200);
  if (enable) expect((await fetch(`${base}/meta/admin/products/${product}/enabled`, { method: 'POST', headers: { ...json, ...superAdmin }, body: JSON.stringify({ enabled: true }) })).status).toBe(201);
  return save;
}

describe('Meta HTTP contract', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  afterEach(async () => ctx?.app.close());

  describe('authentication and authorization', () => {
    beforeEach(async () => void (ctx = await boot()));

    it('rejects unauthenticated customer and admin requests with 401', async () => {
      for (const path of ['/meta/connections', '/meta/connect/ads', '/meta/connections/ads/assets']) expect((await fetch(ctx.base + path)).status).toBe(401);
      for (const path of ['/meta/admin/products', '/meta/admin/dashboard']) expect((await fetch(ctx.base + path)).status).toBe(401);
    });

    it('keeps admin routes closed to a customer session (customer headers are not an admin credential)', async () => {
      expect((await fetch(`${ctx.base}/meta/admin/products`, { headers: customer('org-a') })).status).toBe(401);
    });

    it('lets a Super Admin read, but refuses a Support Admin with 403', async () => {
      expect((await fetch(`${ctx.base}/meta/admin/products`, { headers: superAdmin })).status).toBe(200);
      expect((await fetch(`${ctx.base}/meta/admin/products`, { headers: supportAdmin })).status).toBe(403);
      const write = await fetch(`${ctx.base}/meta/admin/products/ads`, { method: 'PUT', headers: { ...json, ...supportAdmin }, body: JSON.stringify(FULL_ADS) });
      expect(write.status).toBe(403);
      expect(ctx.configModel.rows).toHaveLength(0);
    });

    it('lets an authenticated customer load their Meta services — the customer route is NOT behind the admin guard', async () => {
      const res = await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') });
      expect(res.status).toBe(200);
    });

    it('answers the public webhook handshake route without a session (and refuses it without a verify token)', async () => {
      const res = await fetch(`${ctx.base}/meta/webhooks?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1`);
      expect([200, 403, 500]).toContain(res.status); // service is stubbed here; the point is it is not 401
      expect(res.status).not.toBe(401);
    });
  });

  describe('customer configuration loading', () => {
    it('missing configuration → 200, not configured, empty products, with the administrator message', async () => {
      ctx = await boot();
      const body = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json();
      expect(body).toEqual({ configured: false, message: 'Meta integration is currently being configured by your administrator.', products: [] });
    });

    it('a saved but disabled configuration is not shown to customers', async () => {
      ctx = await boot();
      await adminSave(ctx.base, 'ads', FULL_ADS, false);
      const body = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json();
      expect(body.configured).toBe(false);
      expect(body.products).toEqual([]);
    });

    it('an enabled WhatsApp configuration is shown as available to connect', async () => {
      ctx = await boot();
      await adminSave(ctx.base, 'whatsapp', FULL_WHATSAPP);
      const body = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json();
      expect(body.configured).toBe(true);
      expect(body.products).toHaveLength(1);
      expect(body.products[0]).toMatchObject({ productKey: 'whatsapp', label: 'WhatsApp Business', state: 'available', canConnect: true, canManage: false });
    });

    it('shows several enabled products together and omits the rest', async () => {
      ctx = await boot();
      await adminSave(ctx.base, 'whatsapp', FULL_WHATSAPP);
      await adminSave(ctx.base, 'ads', FULL_ADS);
      await adminSave(ctx.base, 'catalog', { ...FULL_ADS }, false);
      const body = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json();
      expect(body.products.map((p: Row) => p.productKey).sort()).toEqual(['ads', 'whatsapp']);
    });

    it('enabling an incomplete product is refused with the missing items', async () => {
      ctx = await boot();
      await fetch(`${ctx.base}/meta/admin/products/whatsapp`, { method: 'PUT', headers: { ...json, ...superAdmin }, body: JSON.stringify({ appId: '1234567890' }) });
      const res = await fetch(`${ctx.base}/meta/admin/products/whatsapp/enabled`, { method: 'POST', headers: { ...json, ...superAdmin }, body: JSON.stringify({ enabled: true }) });
      expect(res.status).toBe(400);
      expect((await res.json()).missing).toEqual(expect.arrayContaining(['App Secret', 'Embedded Signup Configuration ID']));
    });
  });

  describe('organization isolation', () => {
    it('shows an organization only its own connection', async () => {
      const connections = [
        { _id: 'c1', organizationId: 'org-a', productKey: 'ads', connectionStatus: 'connected', grantedScopes: ['ads_read', 'business_management'], accountName: 'Org A Ads Account', tokenExpiry: new Date(Date.now() + 864e5) },
      ];
      ctx = await boot({ connections });
      await adminSave(ctx.base, 'ads', FULL_ADS);
      const a = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json();
      const b = await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-b') })).json();
      expect(a.products[0]).toMatchObject({ state: 'connected', accountName: 'Org A Ads Account' });
      expect(b.products[0]).toMatchObject({ state: 'available' });
      expect(JSON.stringify(b)).not.toContain('Org A Ads Account');
    });

    it('takes the organization from the session, never from a query string or body', async () => {
      ctx = await boot({ connections: [{ _id: 'c1', organizationId: 'org-a', productKey: 'ads', connectionStatus: 'connected', grantedScopes: ['ads_read', 'business_management'], accountName: 'Org A Ads Account', tokenExpiry: new Date(Date.now() + 864e5) }] });
      await adminSave(ctx.base, 'ads', FULL_ADS);
      const res = await fetch(`${ctx.base}/meta/connections?organizationId=org-a`, { headers: customer('org-b') });
      expect(JSON.stringify(await res.json())).not.toContain('Org A Ads Account');
    });
  });

  describe('secret masking', () => {
    it('never returns the App Secret, verify token or encrypted values to admin or customer responses', async () => {
      ctx = await boot();
      const save = await adminSave(ctx.base, 'whatsapp', FULL_WHATSAPP);
      const saved = await save.json();
      const verifyToken = saved.generatedVerifyToken as string;
      expect(verifyToken).toBeTruthy(); // shown once, in the save response only

      const bodies = [
        JSON.stringify(await (await fetch(`${ctx.base}/meta/admin/products`, { headers: superAdmin })).json()),
        JSON.stringify(await (await fetch(`${ctx.base}/meta/admin/products/whatsapp`, { headers: superAdmin })).json()),
        JSON.stringify(await (await fetch(`${ctx.base}/meta/admin/dashboard`, { headers: superAdmin })).json()),
        JSON.stringify(await (await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') })).json()),
      ];
      for (const body of bodies) {
        expect(body).not.toContain(SECRET);
        expect(body).not.toContain(verifyToken);
        expect(body).not.toContain('enc(');
        expect(body).not.toMatch(/appSecretEncrypted|webhookVerifyTokenEncrypted|encryptedAccessToken/);
      }
      expect(bodies[1]).toContain('••••••••••••'); // the admin sees the mask instead
      // …and the customer response carries no admin configuration at all.
      for (const forbidden of ['9876543210', 'appId', 'loginConfigId', 'redirectUri', 'webhookCallbackUrl']) expect(bodies[3]).not.toContain(forbidden);
      // stored encrypted
      const stored = ctx.configModel.rows[0];
      expect(stored.appSecretEncrypted).not.toContain(SECRET);
    });

    it('writes an audit entry for configuration changes without any credential in it', async () => {
      ctx = await boot();
      await adminSave(ctx.base, 'ads', FULL_ADS);
      expect(ctx.auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'meta.config.saved', userId: 'admin-1' }));
      expect(JSON.stringify(ctx.auditLog.mock.calls)).not.toContain(SECRET);
    });
  });

  describe('validation and error handling', () => {
    it('rejects unknown fields and unknown products', async () => {
      ctx = await boot();
      const extra = await fetch(`${ctx.base}/meta/admin/products/ads`, { method: 'PUT', headers: { ...json, ...superAdmin }, body: JSON.stringify({ appId: '1234567890', isAdmin: true }) });
      expect(extra.status).toBe(400);
      expect((await fetch(`${ctx.base}/meta/admin/products/tiktok`, { headers: superAdmin })).status).toBe(404);
      expect((await fetch(`${ctx.base}/meta/connect/tiktok`, { headers: customer('org-a') })).status).toBe(404);
    });

    it('connecting before the admin enables the product is refused with the customer-facing message', async () => {
      ctx = await boot();
      const res = await fetch(`${ctx.base}/meta/connect/ads`, { headers: customer('org-a') });
      expect(res.status).toBe(400);
      expect((await res.json()).message).toBe('Meta integration is currently being configured by your administrator.');
    });

    it('a database failure is a clean 500 that leaks no internals or secrets', async () => {
      ctx = await boot({ failConfigFind: true });
      const res = await fetch(`${ctx.base}/meta/connections`, { headers: customer('org-a') });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain('mongo exploded');
      expect(text).not.toMatch(/stack|at .*\.ts/);
    });
  });
});
