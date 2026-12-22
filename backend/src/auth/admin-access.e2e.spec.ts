import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { INestApplication, RequestMethod, ValidationPipe, VersioningType } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken } from '@nestjs/mongoose';
import { SchedulerOrchestrator } from '@nestjs/schedule/dist/scheduler.orchestrator';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { Connection, Types } from 'mongoose';
import { AppModule } from '../app.module';
import { isAdminPanelRoute } from '../branding/domains/admin-host.guard';
import { CustomDomainService } from '../branding/domains/custom-domain.service';
import { PERMISSION_EXEMPT_KEY } from '../common/permissions/permission.decorator';
import { MailService } from '../mail/mail.service';
import { AuthService } from './auth.service';

// HaiVE's admin panel, from the outside: the whole app over real HTTP with the real
// guards and Mongo. Every admin route the code declares is called, so a new admin
// controller that forgets its guard fails here rather than in production.

const PREFIX = `jest-admin-access-${Date.now()}`;
const SRC = path.join(__dirname, '..');
const PASSWORD = 'Adm1n-Passw0rd!';
const email = (name: string) => `${PREFIX}-${name}@example.com`;
const reflector = new Reflector();

interface AdminRoute {
  name: string;
  method: string;
  url: string;
  guarded: boolean;
}

/** Every route of a controller (or handler) marked as the platform's own, with a URL that reaches it. */
function adminRoutes(): AdminRoute[] {
  const routes: AdminRoute[] = [];
  for (const file of (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.controller.ts'))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(path.join(SRC, file)) as Record<string, unknown>;
    for (const cls of Object.values(exported)) {
      if (typeof cls !== 'function' || Reflect.getMetadata(PATH_METADATA, cls) === undefined) continue;
      const proto = cls.prototype as Record<string, unknown>;
      for (const handler of Object.getOwnPropertyNames(proto)) {
        const fn = proto[handler];
        if (handler === 'constructor' || typeof fn !== 'function' || Reflect.getMetadata(METHOD_METADATA, fn) === undefined) continue;
        const guarded = isAdminPanelRoute(reflector, fn, cls);
        if (!guarded && (reflector.get(PERMISSION_EXEMPT_KEY, fn) ?? reflector.get(PERMISSION_EXEMPT_KEY, cls)) !== 'platform') continue;
        const version = Reflect.getMetadata(VERSION_METADATA, fn) ?? Reflect.getMetadata(VERSION_METADATA, cls);
        const parts = [version ? `v${[version].flat()[0]}` : '', Reflect.getMetadata(PATH_METADATA, cls), Reflect.getMetadata(PATH_METADATA, fn)]
          .map((p) => String([p].flat()[0] ?? '').replace(/^\/+|\/+$/g, ''))
          .filter(Boolean);
        routes.push({
          name: `${file}.${handler}`,
          method: RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod],
          url: `/${parts.join('/').replace(/:[A-Za-z]+/g, '64b000000000000000000001')}`,
          guarded,
        });
      }
    }
  }
  return routes;
}

describe('Admin panel access (whole app, real HTTP, real Mongo)', () => {
  let app: INestApplication;
  let port: number;
  let db: Connection;
  let jwt: JwtService;
  let owner: { token: string; organizationId: string };
  let other: { token: string; organizationId: string };
  let superToken: string;
  let supportToken: string;
  const routes = adminRoutes();
  const customer = `brand.${PREFIX}.example.com`;
  const unverified = `claimed.${PREFIX}.example.com`;

  /** node:http rather than fetch, which won't let a test choose the Host header. */
  function call(method: string, url: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any }> {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: url,
          headers: {
            ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...opts.headers,
          },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => {
            let body: unknown = text;
            try {
              body = JSON.parse(text);
            } catch {
              // not JSON: the text itself
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  async function register(name: string) {
    const result = await app.get(AuthService).register(email(name), 'Passw0rd!23', `${name} owner`, `${PREFIX} ${name}`, {});
    return { token: result.accessToken, organizationId: (jwt.decode(result.accessToken) as { organizationId: string }).organizationId };
  }

  async function makeAdmin(name: string, role: string) {
    const { insertedId } = await db.collection('platform_admins').insertOne({ email: email(name), passwordHash: await bcrypt.hash(PASSWORD, 4), name, active: true, role });
    return jwt.sign({ sub: insertedId.toString(), email: email(name), isAdminAccount: true });
  }

  beforeAll(async () => {
    // Switched off, its admin routes answer 404 before anyone's login is looked at.
    process.env.AGENT_GOVERNANCE_ENABLED = '1';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SchedulerOrchestrator)
      .useValue({ onApplicationBootstrap() {}, beforeApplicationShutdown() {}, addCron() {}, addTimeout() {}, addInterval() {} })
      .overrideProvider(MailService)
      .useValue({ sendWelcomeEmail: async () => undefined, sendVerificationOtp: async () => undefined, sendNotificationEmail: async () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.enableVersioning({ type: VersioningType.URI });
    await app.listen(0);
    port = (app.getHttpServer().address() as { port: number }).port;
    db = moduleRef.get(getConnectionToken());
    jwt = moduleRef.get(JwtService);
    [owner, other] = await Promise.all([register('owner'), register('other')]);
    superToken = await makeAdmin('super', 'super_admin');
    supportToken = await makeAdmin('support', 'support_admin');
    const domain = (name: string, verificationStatus: string, extra: object = {}) => ({
      organizationId: owner.organizationId,
      domain: name,
      verificationToken: 'x',
      verificationStatus,
      sslStatus: 'active',
      suspended: false,
      createdAt: new Date(),
      ...extra,
    });
    await db.collection('custom_domains').insertMany([
      domain(customer, 'verified'),
      domain(`suspended.${customer}`, 'verified', { suspended: true }),
      domain(unverified, 'pending'),
    ]);
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const orgIds = [owner, other].filter(Boolean).map((x) => x.organizationId);
    const users = await db.collection('users').find({ email: { $regex: `^${PREFIX}` } }, { projection: { _id: 1 } }).toArray();
    for (const { name, type } of await db.listCollections()) {
      if (type === 'collection' && !['users', 'organizations', 'platform_admins'].includes(name)) {
        await db.collection(name).deleteMany({ $or: [{ organizationId: { $in: orgIds } }, { userId: { $in: users.map((u) => u._id.toString()) } }] });
      }
    }
    await db.collection('platform_admins').deleteMany({ email: { $regex: `^${PREFIX}` } });
    await db.collection('users').deleteMany({ _id: { $in: users.map((u) => u._id) } });
    await db.collection('organizations').deleteMany({ _id: { $in: orgIds.map((id) => new Types.ObjectId(id)) } });
    await app.close();
  }, 90_000);

  describe('who gets in', () => {
    it('every platform route is behind the admin login', () => {
      expect(routes.length).toBeGreaterThan(120);
      expect(routes.filter((r) => !r.guarded).map((r) => r.name)).toEqual([]);
    });

    it('every admin API refuses a request with no login, and an organization owner’s login', async () => {
      const open: string[] = [];
      for (const r of routes) {
        if (r.url === '/auth/admin/login') continue;
        for (const token of [undefined, owner.token]) {
          const { status } = await call(r.method, r.url, { token });
          if (status !== 401) open.push(`${r.method} ${r.url} (${token ? 'owner' : 'no login'}) → ${status}`);
        }
      }
      expect(open).toEqual([]);
    }, 120_000);

    it('a customer token that merely claims to be an admin is refused, and so is a forged one', async () => {
      const { sub } = jwt.decode(owner.token) as { sub: string };
      expect((await call('GET', '/billing/admin/payments', { token: jwt.sign({ sub, isAdminAccount: true }) })).status).toBe(401);
      expect((await call('GET', '/billing/admin/payments', { token: jwt.sign({ sub, isAdminAccount: true }, { secret: 'not-the-secret' }) })).status).toBe(401);
    });

    it('an admin login is not a customer login', async () => {
      expect((await call('GET', '/v1/branding', { token: superToken })).status).toBe(401);
    });

    it('a deactivated admin loses access at once', async () => {
      const token = await makeAdmin('leaver', 'super_admin');
      expect((await call('GET', '/billing/admin/payments', { token })).status).toBe(200);
      await db.collection('platform_admins').updateOne({ email: email('leaver') }, { $set: { active: false } });
      expect((await call('GET', '/billing/admin/payments', { token })).status).toBe(401);
    });

    it('a Support Admin looks but doesn’t change', async () => {
      expect((await call('GET', '/billing/admin/payments', { token: supportToken })).status).toBe(200);
      expect((await call('POST', `/billing/admin/organizations/${owner.organizationId}/status`, { token: supportToken, body: { status: 'suspended' } })).status).toBe(403);
    });
  });

  describe('customers’ domains have no admin panel', () => {
    const through = (host: string): [string, Record<string, string>][] => [
      ['Host', { Host: host }],
      ['X-Forwarded-Host', { 'X-Forwarded-Host': host }],
      ['Origin', { Origin: `https://${host}` }],
      ['Referer', { Referer: `https://${host}/Admin-haive/dashboard` }],
    ];

    it('even a Super Admin gets 404 through one, whichever way the request names it', async () => {
      expect((await call('GET', '/billing/admin/payments', { token: superToken })).status).toBe(200);
      for (const [how, headers] of through(customer)) {
        expect([how, (await call('GET', '/billing/admin/payments', { token: superToken, headers })).status]).toEqual([how, 404]);
        expect([how, (await call('GET', '/v1/admin/partners', { token: superToken, headers })).status]).toEqual([how, 404]);
      }
    });

    it('nobody can sign in to it there, with the right password or not', async () => {
      const body = { email: email('super'), password: PASSWORD };
      expect((await call('POST', '/auth/admin/login', { body })).status).toBeLessThan(300);
      for (const [how, headers] of through(customer)) expect([how, (await call('POST', '/auth/admin/login', { body, headers })).status]).toEqual([how, 404]);
    });

    it('a suspended domain is still the customer’s', async () => {
      expect((await call('GET', '/billing/admin/payments', { token: superToken, headers: { Host: `suspended.${customer}` } })).status).toBe(404);
    });

    it('claiming a name without proving it blocks nothing', async () => {
      expect((await call('GET', '/billing/admin/payments', { token: superToken, headers: { Host: unverified } })).status).toBe(200);
    });

    it('a domain verified a moment ago is closed too, not only after the cache runs out', async () => {
      const name = `new.${customer}`;
      const read = () => call('GET', '/billing/admin/payments', { token: superToken, headers: { Host: name } });
      expect((await read()).status).toBe(200);
      await db.collection('custom_domains').insertOne({ organizationId: owner.organizationId, domain: name, verificationToken: 'y', verificationStatus: 'verified' });
      app.get(CustomDomainService).clearCache();
      expect((await read()).status).toBe(404);
    });

    it('the customer’s own app works there, showing their data only', async () => {
      const headers = { Host: customer, Origin: `https://${customer}` };
      expect((await call('GET', '/v1/branding/public', { headers })).status).toBe(200);
      const mine = await call('GET', '/v1/branding/effective', { token: owner.token, headers });
      expect(mine.status).toBe(200);
      // The host decides no tenancy: another organization's member signed in there still sees their own.
      const theirs = await call('GET', '/v1/branding/effective', { token: other.token, headers });
      expect(JSON.stringify(theirs.body)).not.toContain(`${PREFIX} owner`);
    });
  });

  describe('the billing lists name the organization', () => {
    const gone = new Types.ObjectId().toString();
    const lists = ['payments', 'subscriptions', 'invoices', 'transactions', 'refunds'];

    beforeAll(async () => {
      const at = new Date();
      for (const organizationId of [owner.organizationId, other.organizationId, gone]) {
        await db.collection('payment_records').insertOne({ organizationId, provider: 'stripe', status: 'captured', amount: 10, currency: 'USD', creditsGranted: 1, gatewayOrderId: `${PREFIX}-${organizationId}`, createdAt: at });
        await db.collection('billing_subscriptions').insertOne({ organizationId, planId: gone, planPriceId: gone, status: 'active', currentPeriodStart: at, currentPeriodEnd: at, createdBy: PREFIX, createdAt: at });
        await db.collection('billing_invoices').insertOne({ organizationId, invoiceNumber: `${PREFIX}-${organizationId}`, status: 'paid', total: 10, currencyCode: 'USD', paymentRecordId: `${PREFIX}-${organizationId}`, createdAt: at });
        await db.collection('wallet_transactions').insertOne({ organizationId, type: 'PURCHASE', amountCredits: 1, balanceAfterCredits: 1, idempotencyKey: `${PREFIX}-${organizationId}`, createdBy: PREFIX, createdAt: at });
        await db.collection('billing_refunds').insertOne({ organizationId, paymentRecordId: `${PREFIX}-${organizationId}`, provider: 'stripe', amount: 1, currency: 'USD', status: 'succeeded', createdAt: at });
      }
    });

    afterAll(async () => {
      for (const name of ['payment_records', 'billing_subscriptions', 'billing_invoices', 'wallet_transactions', 'billing_refunds']) await db.collection(name).deleteMany({ organizationId: gone });
    });

    /** Subscriptions come in pages, the others as plain lists. */
    async function search(list: string, text: string) {
      const { status, body } = await call('GET', `/billing/admin/${list}?search=${encodeURIComponent(text)}`, { token: superToken });
      expect(status).toBe(200);
      // A new organization's own free credits are in the ledger too, so each organization once.
      const rows = ((body.items ?? body) as any[]).map((r) => [r.organizationId, r.organizationName]);
      return [...new Map(rows.map((r) => [r[0], r])).values()];
    }

    it.each(lists)('%s: found by name, and only that organization’s', async (list) => {
      expect(await search(list, `${PREFIX} owner`.toUpperCase())).toEqual([[owner.organizationId, `${PREFIX} owner`]]);
    });

    it.each(lists)('%s: a deleted organization’s records are still listed, and found by its id', async (list) => {
      expect(await search(list, gone)).toEqual([[gone, null]]);
    });

    it.each(lists)('%s: a search that names nobody finds nothing, rather than everything', async (list) => {
      expect(await search(list, '.*')).toEqual([]);
    });
  });
});
