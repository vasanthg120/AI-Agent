import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken } from '@nestjs/mongoose';
import { SchedulerOrchestrator } from '@nestjs/schedule/dist/scheduler.orchestrator';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { AppModule } from '../app.module';
import { AuthService } from '../auth/auth.service';
import { DNS_ADDRESS_RESOLVER, DNS_TXT_RESOLVER, TLS_PROBER } from '../branding/domains/custom-domain.service';
import { CustomerBrandingEditGuard } from '../branding/customer-branding-edit.guard';
import { defaultBrandingConfig } from '../branding/theme/brand-config';
import { MailService } from '../mail/mail.service';
import { commissionBaseOf, commissionFor } from './partner-admin.service';

// Partner & white-label management through the whole app: real HTTP, the real guards,
// validation and Mongo (this project's convention). Only DNS and TLS are faked — a test
// can't create TXT records or certificates.
//
// What matters here: a Super Admin controls everything, a Support Admin changes nothing,
// customers can't change their branding, one partner never sees another's organizations,
// a domain only serves after DNS proves it, and nothing of the existing billing moves.

const PREFIX = `jest-partners-${Date.now()}`;
const email = (name: string) => `${PREFIX}-${name}@example.com`.toLowerCase();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

type Account = { token: string; userId: string; organizationId: string };

describe('Partners, branding and domains (whole app, real HTTP, real Mongo)', () => {
  let app: INestApplication;
  let base: string;
  let db: Connection;
  let jwt: JwtService;
  let auth: AuthService;
  const txt = new Map<string, string[][]>();
  const tls = new Map<string, boolean>();

  let direct: Account; // a direct HaiVE customer: no partner
  let a1: Account; // partner A's customers
  let a2: Account;
  let b1: Account; // partner B's customer
  let superToken: string;
  let supportToken: string;
  let legacyToken: string; // an admin account created before roles existed
  const adminIds: string[] = [];
  const partnerIds: string[] = [];
  const extraOrgIds: string[] = [];
  let partnerA: string;
  let partnerB: string;

  async function call(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }

  async function upload(path: string, token: string, kind: string) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(PNG)], { type: 'image/png' }), 'logo.png');
    const res = await fetch(`${base}${path}?kind=${kind}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async function register(name: string): Promise<Account> {
    const result = await auth.register(email(name), 'Passw0rd!23', `${name} owner`, `${PREFIX}-${name}`, {});
    const decoded = jwt.decode(result.accessToken) as { sub: string; organizationId: string };
    return { token: result.accessToken, userId: decoded.sub, organizationId: decoded.organizationId };
  }

  async function makeAdmin(name: string, role?: 'super_admin' | 'support_admin') {
    const doc = await db.collection('platform_admins').insertOne({ email: email(`admin-${name}`), passwordHash: 'x', name, active: true, ...(role ? { role } : {}) });
    adminIds.push(doc.insertedId.toString());
    return jwt.sign({ sub: doc.insertedId.toString(), email: email(`admin-${name}`), isAdminAccount: true });
  }

  const partnerBody = (name: string, extra: Record<string, unknown> = {}) => ({
    companyName: `${PREFIX} ${name}`,
    contactEmail: email(`contact-${name}`),
    type: 'reseller',
    brandingModel: 'co_branded',
    ...extra,
  });

  async function createPartner(name: string, extra: Record<string, unknown> = {}) {
    const res = await call('POST', '/v1/admin/partners', superToken, partnerBody(name, extra));
    expect(res.status).toBe(201);
    partnerIds.push(res.body.id);
    return res.body.id as string;
  }

  /** A configured, valid partner brand (needs a logo). */
  async function partnerConfig(partnerId: string, mode: 'co_branded' | 'white_label', name: string) {
    const logo = await upload(`/v1/admin/partners/${partnerId}/branding/assets`, superToken, 'logo');
    expect(logo.status).toBe(201);
    const config = defaultBrandingConfig(name);
    return {
      ...config,
      mode,
      companyName: name,
      applicationName: mode === 'white_label' ? `${name} AI` : undefined,
      theme: { ...config.theme, palette: { ...config.theme.palette, primary: mode === 'white_label' ? '#1d4ed8' : '#0f766e' } },
      assets: { logo: logo.body.id },
      attribution: { showPoweredBy: mode === 'co_branded', placement: 'both' },
      support: { email: 'help@partner.example', website: 'https://partner.example', privacyUrl: 'https://partner.example/privacy', termsUrl: 'https://partner.example/terms' },
    };
  }

  async function publishPartnerBrand(partnerId: string, mode: 'co_branded' | 'white_label', name: string) {
    const config = await partnerConfig(partnerId, mode, name);
    const state = await call('GET', `/v1/admin/partners/${partnerId}/branding`, superToken);
    const saved = await call('PUT', `/v1/admin/partners/${partnerId}/branding/draft`, superToken, { config, expectedRevision: state.body.draftRevision });
    expect(saved.status).toBe(200);
    const published = await call('POST', `/v1/admin/partners/${partnerId}/branding/publish`, superToken, { expectedRevision: saved.body.draftRevision });
    expect(published.status).toBe(200);
    return published.body;
  }

  const forget = () => call('GET', '/v1/branding/public'); // no-op read; caches are cleared by every admin write

  beforeAll(async () => {
    // The default: branding is managed by Super Admin, customers can't change it.
    process.env.BRANDING_CUSTOMER_EDITING = 'false';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SchedulerOrchestrator)
      .useValue({ onApplicationBootstrap() {}, beforeApplicationShutdown() {}, addCron() {}, addTimeout() {}, addInterval() {} })
      .overrideProvider(MailService)
      .useValue({
        invitationLink: async (token: string) => `http://app.test/activate?token=${token}`,
        sendInvitationEmail: async () => ({ sent: true }),
        sendWelcomeEmail: async () => undefined,
        sendVerificationOtp: async () => undefined,
        sendPasswordResetOtp: async () => undefined,
        sendNotificationEmail: async () => undefined,
      })
      .overrideProvider(DNS_TXT_RESOLVER)
      .useValue({
        resolveTxt: async (name: string) => {
          const found = txt.get(name);
          if (!found) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
          return found;
        },
      })
      .overrideProvider(TLS_PROBER)
      .useValue({ probe: async (domain: string) => (tls.get(domain) ? { ok: true, validTo: new Date(Date.now() + 86_400_000 * 60) } : { ok: false, error: 'no certificate' }) })
      // Every name "resolves" to the routing target, as a correct CNAME would.
      .overrideProvider(DNS_ADDRESS_RESOLVER)
      .useValue({ resolve4: async () => ['203.0.113.10'] })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    app.enableVersioning({ type: VersioningType.URI });
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    db = moduleRef.get(getConnectionToken());
    jwt = moduleRef.get(JwtService);
    auth = moduleRef.get(AuthService);

    [direct, a1, a2, b1] = await Promise.all([register('direct'), register('a1'), register('a2'), register('b1')]);
    superToken = await makeAdmin('super', 'super_admin');
    supportToken = await makeAdmin('support', 'support_admin');
    legacyToken = await makeAdmin('legacy'); // no role field at all
    partnerA = await createPartner('Alpha');
    partnerB = await createPartner('Beta');
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const orgIds = [direct, a1, a2, b1].filter(Boolean).map((x) => x.organizationId).concat(extraOrgIds);
    const keys = partnerIds.map((id) => `partner:${id}`);
    const owners = [...orgIds, ...keys];
    const assets = await db.collection('branding_assets').find({ organizationId: { $in: owners } }).toArray();
    const fileIds = assets.map((x) => new Types.ObjectId(String(x.fileId)));
    await Promise.all([
      db.collection('branding_asset_files.files').deleteMany({ _id: { $in: fileIds } }),
      db.collection('branding_asset_files.chunks').deleteMany({ files_id: { $in: fileIds } }),
    ]);
    const users = await db.collection('users').find({ email: { $regex: `^${PREFIX}` } }, { projection: { _id: 1 } }).toArray();
    const userIds = users.map((u) => u._id.toString());
    for (const { name, type } of await db.listCollections()) {
      if (type === 'collection' && !['users', 'organizations', 'partners', 'platform_admins'].includes(name)) {
        await db.collection(name).deleteMany({ $or: [{ organizationId: { $in: owners } }, { userId: { $in: userIds } }] });
      }
    }
    await db.collection('partners').deleteMany({ _id: { $in: partnerIds.map((id) => new Types.ObjectId(id)) } });
    await db.collection('platform_admins').deleteMany({ _id: { $in: adminIds.map((id) => new Types.ObjectId(id)) } });
    await db.collection('users').deleteMany({ _id: { $in: users.map((u) => u._id) } });
    await db.collection('organizations').deleteMany({ _id: { $in: orgIds.map((id) => new Types.ObjectId(id)) } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await app.close();
  }, 90_000);

  // ---------------------------------------------------------------------------------------

  describe('who may do what', () => {
    it('admin routes need an admin credential: no token and a customer token are both refused', async () => {
      expect((await call('GET', '/v1/admin/partners')).status).toBe(401);
      expect((await call('GET', '/v1/admin/partners', direct.token)).status).toBe(401);
      expect((await call('POST', '/v1/admin/partners', direct.token, partnerBody('Nope'))).status).toBe(401);
    });

    it('a Support Admin reads everything and changes nothing', async () => {
      expect((await call('GET', '/v1/admin/partners', supportToken)).status).toBe(200);
      expect((await call('GET', `/v1/admin/partners/${partnerA}`, supportToken)).status).toBe(200);
      expect((await call('GET', `/v1/admin/partners/${partnerA}/branding`, supportToken)).status).toBe(200);
      expect((await call('POST', '/v1/admin/partners', supportToken, partnerBody('Support'))).status).toBe(403);
      expect((await call('PATCH', `/v1/admin/partners/${partnerA}`, supportToken, { notes: 'x' })).status).toBe(403);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/suspend`, supportToken, {})).status).toBe(403);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, supportToken, { organizationId: direct.organizationId })).status).toBe(403);
      expect((await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, supportToken, { config: defaultBrandingConfig('x'), expectedRevision: 0 })).status).toBe(403);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/branding/publish`, supportToken, { expectedRevision: 0 })).status).toBe(403);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains`, supportToken, { domain: 'support.example.com' })).status).toBe(403);
      // …and the platform-wide guard stops their writes on the older admin screens too.
      expect((await call('POST', '/auth/admin/accounts', supportToken, { email: email('x'), password: 'Passw0rd!23', name: 'X' })).status).toBe(403);
      expect((await call('POST', `/billing/admin/organizations/${direct.organizationId}/status`, supportToken, { status: 'suspended' })).status).toBe(403);
      expect((await db.collection('organizations').findOne({ _id: new Types.ObjectId(direct.organizationId) }))?.status).toBe('active');
    });

    it('an admin created before roles existed keeps full access (no role = Super Admin)', async () => {
      const created = await call('POST', '/v1/admin/partners', legacyToken, partnerBody('Legacy'));
      expect(created.status).toBe(201);
      partnerIds.push(created.body.id);
      const me = await call('GET', '/auth/admin/accounts', legacyToken);
      expect(me.body.find((x: any) => x.email === email('admin-legacy')).role).toBe('super_admin');
    });

    it('a Super Admin can change a role, but the last Super Admin can never be demoted', async () => {
      const accounts = (await call('GET', '/auth/admin/accounts', superToken)).body as any[];
      const support = accounts.find((x) => x.email === email('admin-support'));
      expect((await call('POST', `/auth/admin/accounts/${support.id}/role`, superToken, { role: 'bogus' })).status).toBe(400);
      const self = accounts.find((x) => x.email === email('admin-super'));
      expect((await call('POST', `/auth/admin/accounts/${self.id}/role`, superToken, { role: 'support_admin' })).status).toBe(400);
    });
  });

  describe('partner records', () => {
    it('validates input and refuses unknown fields', async () => {
      expect((await call('POST', '/v1/admin/partners', superToken, { ...partnerBody('Bad'), contactEmail: 'not-an-email' })).status).toBe(400);
      expect((await call('POST', '/v1/admin/partners', superToken, { ...partnerBody('Bad'), type: 'wholesaler' })).status).toBe(400);
      expect((await call('POST', '/v1/admin/partners', superToken, { ...partnerBody('Bad'), website: 'javascript:alert(1)' })).status).toBe(400);
      expect((await call('POST', '/v1/admin/partners', superToken, { ...partnerBody('Bad'), partnerId: 'x', createdBy: 'me' })).status).toBe(400);
      // A client can't create a partner already terminated or suspended.
      const res = await call('POST', '/v1/admin/partners', superToken, partnerBody('Gamma', { status: 'terminated' }));
      expect(res.status).toBe(400);
    });

    it('creates pending partners with grants derived from the branding model, then edits them', async () => {
      const got = await call('GET', `/v1/admin/partners/${partnerA}`, superToken);
      expect(got.body.status).toBe('pending');
      expect(got.body.grants).toMatchObject({ coBranding: true, whiteLabel: false, removeAttribution: false });
      const white = await createPartner('White', { brandingModel: 'white_label' });
      expect((await call('GET', `/v1/admin/partners/${white}`, superToken)).body.grants).toMatchObject({ whiteLabel: true, removeAttribution: true });
      const updated = await call('PATCH', `/v1/admin/partners/${partnerA}`, superToken, { notes: 'Key account', contactPerson: 'Asha' });
      expect(updated.status).toBe(200);
      expect(updated.body.notes).toBe('Key account');
      // Switching the model re-derives what the partner may use.
      const switched = await call('PATCH', `/v1/admin/partners/${white}`, superToken, { brandingModel: 'co_branded' });
      expect(switched.body.grants).toMatchObject({ whiteLabel: false });
      expect((await call('PATCH', `/v1/admin/partners/${white}`, superToken, { status: 'active' })).status).toBe(400);
    });

    it('lists with search, status and pagination; unknown ids are 404', async () => {
      const list = await call('GET', `/v1/admin/partners?search=${encodeURIComponent(PREFIX)}&limit=2&page=1`, superToken);
      expect(list.status).toBe(200);
      expect(list.body.items.length).toBeLessThanOrEqual(2);
      expect(list.body.total).toBeGreaterThanOrEqual(3);
      expect((await call('GET', `/v1/admin/partners?status=terminated&search=${encodeURIComponent(PREFIX)}`, superToken)).body.items).toHaveLength(0);
      expect((await call('GET', `/v1/admin/partners/${new Types.ObjectId()}`, superToken)).status).toBe(404);
      expect((await call('GET', '/v1/admin/partners/not-an-id', superToken)).status).toBe(404);
    });

    it('activates, suspends and terminates; a terminated partner stays terminated', async () => {
      const id = await createPartner('Lifecycle');
      expect((await call('POST', `/v1/admin/partners/${id}/activate`, superToken)).body.status).toBe('active');
      const suspended = await call('POST', `/v1/admin/partners/${id}/suspend`, superToken, { reason: 'Unpaid invoice' });
      expect(suspended.body).toMatchObject({ status: 'suspended', suspendedReason: 'Unpaid invoice' });
      expect((await call('POST', `/v1/admin/partners/${id}/activate`, superToken)).body.status).toBe('active');
      expect((await call('POST', `/v1/admin/partners/${id}/terminate`, superToken, {})).body.status).toBe('terminated');
      expect((await call('POST', `/v1/admin/partners/${id}/activate`, superToken)).status).toBe(400);
      expect((await call('PATCH', `/v1/admin/partners/${id}`, superToken, { notes: 'x' })).status).toBe(400);
    });

    it('records who did it in the audit trail', async () => {
      const entries = await db.collection('audit_logs').find({ organizationId: `partner:${partnerA}`, action: 'partner.created' }).toArray();
      expect(entries).toHaveLength(1);
      expect(entries[0].userId.startsWith('platform:')).toBe(true);
    });
  });

  describe('customers and ownership', () => {
    it('assigns an organization (and its sub-accounts), keeps its data, and records it', async () => {
      const sub = await db.collection('organizations').insertOne({ name: `${PREFIX}-a1-sub`, slug: `${PREFIX}-a1-sub`, status: 'active', parentOrganizationId: a1.organizationId, suspendedByParent: false, createdAt: new Date(), updatedAt: new Date() });
      extraOrgIds.push(sub.insertedId.toString());
      const res = await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: a1.organizationId });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ changed: true, accounts: 2 });
      const org = await db.collection('organizations').findOne({ _id: new Types.ObjectId(a1.organizationId) });
      const child = await db.collection('organizations').findOne({ _id: sub.insertedId });
      expect(org?.partnerId).toBe(partnerA);
      expect(child?.partnerId).toBe(partnerA);
      // The owner still signs in and still belongs to the same organization.
      expect((await call('GET', '/v1/branding/effective', a1.token)).status).toBe(200);
      expect(await db.collection('users').countDocuments({ organizationId: a1.organizationId })).toBeGreaterThan(0);
      const audit = await db.collection('audit_logs').find({ organizationId: a1.organizationId, action: 'partner.customer_assigned' }).toArray();
      expect(audit).toHaveLength(1);
      expect(await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: sub.insertedId.toString() })).toMatchObject({ status: 400 });
    });

    it('a sub-account created later follows its Main Account’s partner', async () => {
      const orgs = app.get(require('../organizations/organizations.service').OrganizationsService);
      const created = await orgs.createSubOrganization(a1.organizationId, { name: `${PREFIX}-a1-child`, timezone: 'UTC', currency: 'USD', profile: {} });
      extraOrgIds.push(String(created.organization._id));
      expect(created.organization.partnerId).toBe(partnerA);
      const direct2 = await orgs.createSubOrganization(direct.organizationId, { name: `${PREFIX}-direct-child`, timezone: 'UTC', currency: 'USD', profile: {} });
      extraOrgIds.push(String(direct2.organization._id));
      expect(direct2.organization.partnerId).toBeUndefined();
    });

    it('moving an organization between partners must be confirmed', async () => {
      await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: a2.organizationId });
      const refused = await call('POST', `/v1/admin/partners/${partnerB}/customers/assign`, superToken, { organizationId: a2.organizationId });
      expect(refused.status).toBe(409);
      expect((await db.collection('organizations').findOne({ _id: new Types.ObjectId(a2.organizationId) }))?.partnerId).toBe(partnerA);
      const moved = await call('POST', `/v1/admin/partners/${partnerB}/customers/assign`, superToken, { organizationId: a2.organizationId, confirmReassign: true });
      expect(moved.status).toBe(200);
      expect(moved.body.previousPartnerId).toBe(partnerA);
      // and back, for the rest of the tests
      await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: a2.organizationId, confirmReassign: true });
    });

    it('partner A never sees or touches partner B’s organizations', async () => {
      await call('POST', `/v1/admin/partners/${partnerB}/customers/assign`, superToken, { organizationId: b1.organizationId });
      const listA = await call('GET', `/v1/admin/partners/${partnerA}/customers`, superToken);
      const names = listA.body.items.map((i: any) => i.id);
      expect(names).toEqual(expect.arrayContaining([a1.organizationId, a2.organizationId]));
      expect(names).not.toContain(b1.organizationId);
      expect(names).not.toContain(direct.organizationId);
      // Unassigning, reading usage or revenue for another partner's organization looks like it doesn't exist.
      expect((await call('POST', `/v1/admin/partners/${partnerA}/customers/${b1.organizationId}/unassign`, superToken)).status).toBe(404);
      expect((await call('GET', `/v1/admin/partners/${partnerA}/usage?organizationId=${b1.organizationId}`, superToken)).status).toBe(404);
      expect((await call('GET', `/v1/admin/partners/${partnerA}/revenue?organizationId=${b1.organizationId}`, superToken)).status).toBe(404);
      expect((await call('GET', `/v1/admin/partners/${partnerA}/subscriptions?organizationId=${b1.organizationId}`, superToken)).status).toBe(404);
      expect((await db.collection('organizations').findOne({ _id: new Types.ObjectId(b1.organizationId) }))?.partnerId).toBe(partnerB);
    });

    it('the customer-organization limit is enforced', async () => {
      const small = await createPartner('Small', { commercial: { maxCustomerOrganizations: 1 } });
      const first = await register('lim1');
      const second = await register('lim2');
      extraOrgIds.push(first.organizationId, second.organizationId);
      expect((await call('POST', `/v1/admin/partners/${small}/customers/assign`, superToken, { organizationId: first.organizationId })).status).toBe(200);
      expect((await call('POST', `/v1/admin/partners/${small}/customers/assign`, superToken, { organizationId: second.organizationId })).status).toBe(403);
    });

    it('creates a new customer organization under a partner, refusing a duplicate owner email', async () => {
      const res = await call('POST', `/v1/admin/partners/${partnerA}/customers`, superToken, { name: `${PREFIX} New Co`, ownerEmail: email('newco'), sendInvite: false });
      expect(res.status).toBe(201);
      extraOrgIds.push(res.body.id);
      expect((await db.collection('organizations').findOne({ _id: new Types.ObjectId(res.body.id) }))?.partnerId).toBe(partnerA);
      expect(await db.collection('users').countDocuments({ organizationId: res.body.id, email: email('newco') })).toBe(1);
      expect(await db.collection('stores').countDocuments({ organizationId: res.body.id })).toBe(1);
      const dup = await call('POST', `/v1/admin/partners/${partnerA}/customers`, superToken, { name: `${PREFIX} Dup Co`, ownerEmail: email('newco'), sendInvite: false });
      expect(dup.status).toBe(409);
      expect(await db.collection('organizations').countDocuments({ name: `${PREFIX} Dup Co` })).toBe(0);
    });

    it('unassigning returns the organization to direct HaiVE with its data untouched', async () => {
      const x = await register('unassign');
      extraOrgIds.push(x.organizationId);
      await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: x.organizationId });
      const res = await call('POST', `/v1/admin/partners/${partnerA}/customers/${x.organizationId}/unassign`, superToken);
      expect(res.status).toBe(200);
      const org = await db.collection('organizations').findOne({ _id: new Types.ObjectId(x.organizationId) });
      expect(org?.partnerId).toBeUndefined();
      expect(await db.collection('users').countDocuments({ organizationId: x.organizationId })).toBeGreaterThan(0);
    });
  });

  describe('customers cannot change their branding', () => {
    it('every branding and domain mutation answers 403, even for the organization’s owner', async () => {
      const t = a1.token;
      const config = defaultBrandingConfig('x');
      expect((await call('PUT', '/v1/branding/draft', t, { config, expectedRevision: 0 })).status).toBe(403);
      expect((await call('POST', '/v1/branding/draft/discard', t)).status).toBe(403);
      expect((await call('POST', '/v1/branding/publish', t, { expectedRevision: 0 })).status).toBe(403);
      expect((await call('POST', '/v1/branding/rollback', t, { version: 1 })).status).toBe(403);
      expect((await upload('/v1/branding/assets', t, 'logo')).status).toBe(403);
      expect((await call('DELETE', `/v1/branding/assets/${new Types.ObjectId()}`, t)).status).toBe(403);
      expect((await call('POST', '/v1/branding/domains', t, { domain: 'customer.example.com' })).status).toBe(403);
      expect((await call('POST', `/v1/branding/domains/${new Types.ObjectId()}/verify`, t)).status).toBe(403);
      expect((await call('POST', `/v1/branding/domains/${new Types.ObjectId()}/check-ssl`, t)).status).toBe(403);
      expect((await call('POST', `/v1/branding/domains/${new Types.ObjectId()}/primary`, t)).status).toBe(403);
      expect((await call('DELETE', `/v1/branding/domains/${new Types.ObjectId()}`, t)).status).toBe(403);
      expect(await db.collection('branding_assets').countDocuments({ organizationId: a1.organizationId })).toBe(0);
    });

    it('reading still works, and business customization (industry, AI configuration) is untouched', async () => {
      expect((await call('GET', '/v1/branding/effective', a1.token)).status).toBe(200);
      expect((await call('GET', '/v1/branding/assignment', a1.token)).status).toBe(200);
      expect((await call('GET', '/v1/branding', a1.token)).status).toBe(200);
      expect((await call('GET', '/v1/branding/domains', a1.token)).status).toBe(200);
      expect((await call('GET', '/v1/industry/templates', a1.token)).status).toBe(200);
      expect((await call('GET', '/v1/ai-configuration', a1.token)).status).toBe(200);
      const ai = await call('GET', '/v1/ai-configuration', a1.token);
      const saved = await call('PUT', '/v1/ai-configuration', a1.token, { ...ai.body.configuration, tone: 'friendly', expectedVersion: ai.body.configuration.version });
      // Whatever the plan says about custom AI, it is never refused because branding is managed centrally.
      expect(JSON.stringify(saved.body ?? '')).not.toMatch(/managed by your platform administrator/i);
    });

    it('the migration switch restores self-service when set (guard unit test)', () => {
      const off = new CustomerBrandingEditGuard({ get: () => false } as unknown as ConfigService);
      const on = new CustomerBrandingEditGuard({ get: () => true } as unknown as ConfigService);
      expect(() => off.canActivate({} as never)).toThrow();
      expect(on.canActivate({} as never)).toBe(true);
    });
  });

  describe('partner branding and what customers see', () => {
    it('before anything is published, everyone sees HaiVE', async () => {
      const eff = await call('GET', '/v1/branding/effective', a1.token);
      expect(eff.body.mode).toBe('haive');
      expect((await call('GET', '/v1/branding/assignment', a1.token)).body.origin).toBe('platform');
    });

    it('publishing needs a complete, valid brand: logo, readable colours, revision checks', async () => {
      await call('POST', `/v1/admin/partners/${partnerA}/activate`, superToken);
      const state = await call('GET', `/v1/admin/partners/${partnerA}/branding`, superToken);
      expect(state.status).toBe(200);
      const noLogo = { ...defaultBrandingConfig('Alpha'), mode: 'co_branded', companyName: 'Alpha' };
      const saved = await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: noLogo, expectedRevision: state.body.draftRevision });
      expect(saved.status).toBe(200);
      const refused = await call('POST', `/v1/admin/partners/${partnerA}/branding/publish`, superToken, { expectedRevision: saved.body.draftRevision });
      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.body)).toMatch(/logo/i);
      // a stale revision is a conflict, not an overwrite
      const stale = await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: noLogo, expectedRevision: state.body.draftRevision });
      expect(stale.status).toBe(409);
      // unreadable colours are refused at publish
      const logo = await upload(`/v1/admin/partners/${partnerA}/branding/assets`, superToken, 'logo');
      const bad = { ...noLogo, assets: { logo: logo.body.id }, theme: { ...noLogo.theme, palette: { ...noLogo.theme.palette, text: '#eeeeee', background: '#ffffff', surface: '#ffffff' } } };
      const rev = (await call('GET', `/v1/admin/partners/${partnerA}/branding`, superToken)).body.draftRevision;
      const savedBad = await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: bad, expectedRevision: rev });
      expect(savedBad.status).toBe(200);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/branding/publish`, superToken, { expectedRevision: savedBad.body.draftRevision })).status).toBe(422);
    });

    it('rejects unsafe values: scripts in names, http links, SVG uploads', async () => {
      const rev = (await call('GET', `/v1/admin/partners/${partnerA}/branding`, superToken)).body.draftRevision;
      const cfg = defaultBrandingConfig('Alpha');
      expect((await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: { ...cfg, companyName: '<script>alert(1)</script>' }, expectedRevision: rev })).status).toBe(400);
      expect((await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: { ...cfg, support: { privacyUrl: 'http://insecure.example/privacy' } }, expectedRevision: rev })).status).toBe(400);
      expect((await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config: { ...cfg, support: { privacyUrl: 'javascript:alert(1)' } }, expectedRevision: rev })).status).toBe(400);
      const form = new FormData();
      form.append('file', new Blob([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')], { type: 'image/svg+xml' }), 'x.svg');
      const svg = await fetch(`${base}/v1/admin/partners/${partnerA}/branding/assets?kind=logo`, { method: 'POST', headers: { Authorization: `Bearer ${superToken}` }, body: form });
      expect(svg.status).toBe(400);
    });

    it('a co-branded partner’s customers see the partner brand with “Powered by Haive”; direct customers still see HaiVE', async () => {
      const published = await publishPartnerBrand(partnerA, 'co_branded', 'Alpha Technologies');
      expect(published.publishedVersion).toBeGreaterThan(0);
      const eff = await call('GET', '/v1/branding/effective', a1.token);
      expect(eff.body.mode).toBe('co_branded');
      expect(eff.body.companyName).toBe('Alpha Technologies');
      expect(eff.body.attribution.showPoweredBy).toBe(true);
      expect(eff.body.support).toMatchObject({ email: 'help@partner.example', privacyUrl: 'https://partner.example/privacy' });
      expect(eff.body.assets.logoUrl).toMatch(/^\/v1\/branding\/assets\//);
      // the logo is public, since it is published
      const img = await fetch(`${base}${eff.body.assets.logoUrl}`);
      expect(img.status).toBe(200);
      expect(img.headers.get('content-type')).toBe('image/png');
      // the second customer of the same partner sees the same brand
      expect((await call('GET', '/v1/branding/effective', a2.token)).body.companyName).toBe('Alpha Technologies');
      // a direct customer, and another partner's customer, do not
      expect((await call('GET', '/v1/branding/effective', direct.token)).body.mode).toBe('haive');
      expect((await call('GET', '/v1/branding/effective', b1.token)).body.mode).toBe('haive');
      const assignment = await call('GET', '/v1/branding/assignment', a1.token);
      expect(assignment.body).toMatchObject({ origin: 'partner', managedBy: 'haive', partner: { companyName: `${PREFIX} Alpha` } });
    });

    it('a full white-label partner hides Haive branding; different partners show different brands', async () => {
      await call('POST', `/v1/admin/partners/${partnerB}/activate`, superToken);
      await call('PATCH', `/v1/admin/partners/${partnerB}`, superToken, { brandingModel: 'white_label' });
      await publishPartnerBrand(partnerB, 'white_label', 'Beta Solutions');
      const eff = await call('GET', '/v1/branding/effective', b1.token);
      expect(eff.body.mode).toBe('white_label');
      expect(eff.body.applicationName).toBe('Beta Solutions AI');
      expect(eff.body.attribution.showPoweredBy).toBe(false);
      expect(eff.body.documentTitle).toBe('Beta Solutions AI');
      expect((await call('GET', '/v1/branding/effective', a1.token)).body.companyName).toBe('Alpha Technologies');
      expect((await call('GET', `/v1/admin/partners/${partnerB}`, superToken)).body.brandingModel).toBe('white_label');
    });

    it('white-label can’t be published for a partner whose grants don’t include it', async () => {
      const coOnly = await createPartner('CoOnly');
      await call('POST', `/v1/admin/partners/${coOnly}/activate`, superToken);
      const config = await partnerConfig(coOnly, 'white_label', 'CoOnly');
      const rev = (await call('GET', `/v1/admin/partners/${coOnly}/branding`, superToken)).body.draftRevision;
      const saved = await call('PUT', `/v1/admin/partners/${coOnly}/branding/draft`, superToken, { config, expectedRevision: rev });
      expect(saved.status).toBe(200);
      expect(saved.body.publishProblems.some((p: any) => p.field === 'mode')).toBe(true);
      expect((await call('POST', `/v1/admin/partners/${coOnly}/branding/publish`, superToken, { expectedRevision: saved.body.draftRevision })).status).toBe(422);
    });

    it('an organization override beats its partner’s brand, and only for that organization', async () => {
      const logo = await upload(`/v1/admin/organizations/${a1.organizationId}/branding/assets`, superToken, 'logo');
      expect(logo.status).toBe(201);
      const state = await call('GET', `/v1/admin/organizations/${a1.organizationId}/branding`, superToken);
      // The organization has no plan, yet a Super Admin may publish white-label for it.
      expect(state.body.adminManaged).toBe(false);
      const config = { ...defaultBrandingConfig('A1 Co'), mode: 'white_label', applicationName: 'A1 Portal', companyName: 'A1 Co', assets: { logo: logo.body.id }, attribution: { showPoweredBy: false, placement: 'both' } };
      const saved = await call('PUT', `/v1/admin/organizations/${a1.organizationId}/branding/draft`, superToken, { config, expectedRevision: state.body.draftRevision });
      expect(saved.status).toBe(200);
      expect((await call('POST', `/v1/admin/organizations/${a1.organizationId}/branding/publish`, superToken, { expectedRevision: saved.body.draftRevision })).status).toBe(200);
      const eff = await call('GET', '/v1/branding/effective', a1.token);
      expect(eff.body.mode).toBe('white_label');
      expect(eff.body.applicationName).toBe('A1 Portal');
      expect((await call('GET', '/v1/branding/assignment', a1.token)).body.origin).toBe('organization');
      // its sibling still inherits the partner's brand
      expect((await call('GET', '/v1/branding/effective', a2.token)).body.companyName).toBe('Alpha Technologies');
      expect((await call('GET', `/v1/admin/organizations/${a1.organizationId}/branding`, superToken)).body.adminManaged).toBe(true);
      expect((await call('GET', `/v1/admin/organizations/${new Types.ObjectId()}/branding`, superToken)).status).toBe(404);
    });

    it('keeps versions, rolls back, and shows who changed what', async () => {
      const versions = await call('GET', `/v1/admin/partners/${partnerA}/branding/versions`, superToken);
      expect(versions.body.length).toBeGreaterThanOrEqual(1);
      const first = versions.body[versions.body.length - 1].version;
      const config = await partnerConfig(partnerA, 'co_branded', 'Alpha Renamed');
      const rev = (await call('GET', `/v1/admin/partners/${partnerA}/branding`, superToken)).body.draftRevision;
      const saved = await call('PUT', `/v1/admin/partners/${partnerA}/branding/draft`, superToken, { config, expectedRevision: rev });
      await call('POST', `/v1/admin/partners/${partnerA}/branding/publish`, superToken, { expectedRevision: saved.body.draftRevision });
      expect((await call('GET', '/v1/branding/effective', a2.token)).body.companyName).toBe('Alpha Renamed');
      const back = await call('POST', `/v1/admin/partners/${partnerA}/branding/rollback`, superToken, { version: first });
      expect(back.status).toBe(200);
      expect((await call('GET', '/v1/branding/effective', a2.token)).body.companyName).toBe('Alpha Technologies');
      expect((await call('POST', `/v1/admin/partners/${partnerA}/branding/rollback`, superToken, { version: 999 })).status).toBe(404);
      const audit = await call('GET', `/v1/admin/partners/${partnerA}/branding/audit`, superToken);
      expect(audit.body.map((e: any) => e.action)).toEqual(expect.arrayContaining(['branding.published', 'branding.rolled_back', 'partner.created']));
      expect(audit.body[0].actor.name).toMatch(/\(HaiVE\)/);
    });

    it('previews the draft, the email and capabilities without publishing anything', async () => {
      const preview = await call('GET', `/v1/admin/partners/${partnerA}/branding/preview`, superToken);
      expect(preview.status).toBe(200);
      const mail = await call('GET', `/v1/admin/partners/${partnerA}/branding/email-preview?template=invitation`, superToken);
      expect(mail.status).toBe(200);
      expect(mail.body.html).toContain('Alpha');
      expect((await call('GET', `/v1/admin/partners/${partnerA}/branding/capabilities`, superToken)).body.modes).toContain('co_branded');
    });

    it('suspending a partner stops its brand and its images at once; reactivating brings them back', async () => {
      const eff = await call('GET', '/v1/branding/effective', a2.token);
      const logoUrl = eff.body.assets.logoUrl as string;
      expect((await fetch(`${base}${logoUrl}`)).status).toBe(200);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/suspend`, superToken, { reason: 'test' })).status).toBe(200);
      const after = await call('GET', '/v1/branding/effective', a2.token);
      expect(after.body.mode).toBe('haive');
      expect((await fetch(`${base}${logoUrl}`)).status).toBe(404);
      // the org with its own override keeps its own brand (it is not the partner's)
      expect((await call('GET', '/v1/branding/effective', a1.token)).body.applicationName).toBe('A1 Portal');
      expect((await call('POST', `/v1/admin/partners/${partnerA}/activate`, superToken)).status).toBe(200);
      expect((await call('GET', '/v1/branding/effective', a2.token)).body.companyName).toBe('Alpha Technologies');
      expect((await fetch(`${base}${logoUrl}`)).status).toBe(200);
    });

    it('unassigning an organization drops the partner brand, and the direct customer is untouched', async () => {
      const moved = await register('detach');
      extraOrgIds.push(moved.organizationId);
      await call('POST', `/v1/admin/partners/${partnerA}/customers/assign`, superToken, { organizationId: moved.organizationId });
      expect((await call('GET', '/v1/branding/effective', moved.token)).body.mode).toBe('co_branded');
      await call('POST', `/v1/admin/partners/${partnerA}/customers/${moved.organizationId}/unassign`, superToken);
      expect((await call('GET', '/v1/branding/effective', moved.token)).body.mode).toBe('haive');
    });
  });

  describe('custom domains', () => {
    const domain = `${PREFIX}.partner-brand.example.com`;
    let domainId: string;

    it('an admin adds a partner domain; it is inert until DNS proves it', async () => {
      const added = await call('POST', `/v1/admin/partners/${partnerA}/domains`, superToken, { domain });
      expect(added.status).toBe(201);
      domainId = added.body.id;
      expect(added.body.verificationStatus).toBe('pending');
      expect(added.body.dns.verification.type).toBe('TXT');
      // pending: the host still shows HaiVE, and TLS-ask refuses
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('platform');
      expect((await call('GET', `/v1/branding/tls-ask?domain=${domain}`)).status).toBe(404);
      // a failed check records why and doesn't verify
      const failed = await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/verify`, superToken);
      expect(failed.body.verificationStatus).toBe('failed');
      // a wrong TXT value doesn't verify either
      txt.set(added.body.dns.verification.name, [['haive-verification=wrong']]);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/verify`, superToken)).body.verificationStatus).toBe('failed');
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('platform');
    });

    it('platform hosts and bad names are refused; a support admin can only look', async () => {
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains`, superToken, { domain: 'localhost' })).status).toBe(400);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains`, superToken, { domain: '10.0.0.1' })).status).toBe(400);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains`, superToken, { domain: 'not a domain' })).status).toBe(400);
      expect((await call('GET', `/v1/admin/partners/${partnerA}/domains`, supportToken)).status).toBe(200);
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/verify`, supportToken)).status).toBe(403);
    });

    it('once the TXT record exists the domain verifies and the host shows the partner’s brand', async () => {
      const list = await call('GET', `/v1/admin/partners/${partnerA}/domains`, superToken);
      const d = list.body.find((x: any) => x.id === domainId);
      txt.set(d.dns.verification.name, [[d.dns.verification.value]]);
      // Verified, but the TLS proxy hasn't issued the certificate yet: provisioning, never active.
      const first = await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/verify`, superToken);
      expect(first.body).toMatchObject({ verificationStatus: 'verified', sslStatus: 'provisioning', serving: true });
      expect(first.body.sslError).toBeTruthy();
      expect(first.body.sslNextCheckAt).toBeTruthy();
      // Once the certificate exists, "Retry certificate provisioning" turns it active.
      tls.set(domain, true);
      const verified = await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/retry-ssl`, superToken);
      expect(verified.status).toBe(200);
      expect(verified.body.verificationStatus).toBe('verified');
      expect(verified.body.sslStatus).toBe('active');
      expect(verified.body.sslError).toBeUndefined();
      expect(verified.body.sslExpiresAt).toBeTruthy();
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/retry-ssl`, supportToken)).status).toBe(403);
      const pub = await call('GET', `/v1/branding/public?host=${domain}`);
      expect(pub.body.source).toBe('custom_domain');
      expect(pub.body.branding.companyName).toBe('Alpha Technologies');
      expect((await call('GET', `/v1/branding/tls-ask?domain=${domain}`)).status).toBe(200);
      // its owner is a partner key, never an organization, in the platform-wide list
      const all = await call('GET', `/v1/admin/custom-domains?domain=${encodeURIComponent(PREFIX)}`, superToken);
      const row = all.body.find((x: any) => x.domain === domain);
      expect(row.partnerId).toBe(partnerA);
      expect(row.organizationId).toBeUndefined();
    });

    it('another partner can’t take a verified domain', async () => {
      const claim = await call('POST', `/v1/admin/partners/${partnerB}/domains`, superToken, { domain });
      expect(claim.status).toBe(409);
    });

    it('a suspended domain, or a suspended partner, serves nothing', async () => {
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/suspend`, superToken)).body.suspended).toBe(true);
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('platform');
      await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/resume`, superToken);
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('custom_domain');
      await call('POST', `/v1/admin/partners/${partnerA}/suspend`, superToken, {});
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('platform');
      expect((await call('GET', `/v1/branding/tls-ask?domain=${domain}`)).status).toBe(404);
      await call('POST', `/v1/admin/partners/${partnerA}/activate`, superToken);
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('custom_domain');
    });

    it('assigning a domain to one of the partner’s organizations starts verification over; other partners’ organizations are refused', async () => {
      const refused = await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/assign`, superToken, { target: 'organization', organizationId: b1.organizationId });
      expect(refused.status).toBe(404);
      const assigned = await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/assign`, superToken, { target: 'organization', organizationId: a2.organizationId });
      expect(assigned.status).toBe(200);
      expect(assigned.body.verificationStatus).toBe('pending');
      expect(assigned.body.partnerId).toBeUndefined();
      // not live, although the old TXT record is still in DNS: the token changed
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('platform');
      expect((await call('POST', `/v1/admin/organizations/${a2.organizationId}/domains/${domainId}/verify`, superToken)).body.verificationStatus).toBe('failed');
      // it is gone from the partner's list, and a second assign from there is a 404
      expect((await call('GET', `/v1/admin/partners/${partnerA}/domains`, superToken)).body.find((x: any) => x.id === domainId)).toBeUndefined();
      expect((await call('POST', `/v1/admin/partners/${partnerA}/domains/${domainId}/assign`, superToken, { target: 'partner' })).status).toBe(404);
      // proving the new token makes it live, serving that organization's brand
      const fresh = (await call('GET', `/v1/admin/organizations/${a2.organizationId}/domains`, superToken)).body.find((x: any) => x.id === domainId);
      txt.set(fresh.dns.verification.name, [[fresh.dns.verification.value]]);
      expect((await call('POST', `/v1/admin/organizations/${a2.organizationId}/domains/${domainId}/verify`, superToken)).body.verificationStatus).toBe('verified');
      expect((await call('GET', `/v1/branding/public?host=${domain}`)).body.source).toBe('custom_domain');
      // and back to the partner: unverified again
      const back = await call('POST', `/v1/admin/organizations/${a2.organizationId}/domains/${domainId}/assign`, superToken, { target: 'partner' });
      expect(back.body.verificationStatus).toBe('pending');
      expect((await call('DELETE', `/v1/admin/partners/${partnerA}/domains/${domainId}`, superToken)).status).toBe(200);
    });
  });

  describe('usage, subscriptions and revenue', () => {
    let paymentId: Types.ObjectId;

    it('aggregates only this partner’s organizations and leaves wallets alone', async () => {
      const walletsBefore = await db.collection('wallets').find({ organizationId: { $in: [a1.organizationId, a2.organizationId, b1.organizationId] } }).toArray();
      const now = new Date();
      await db.collection('wallet_transactions').insertMany([
        { organizationId: a1.organizationId, walletId: 'w', type: 'AI_USAGE', amountCredits: -5, balanceAfterCredits: 0, metadata: {}, createdBy: 'jest', createdAt: now },
        { organizationId: a2.organizationId, walletId: 'w', type: 'AI_USAGE', amountCredits: -7.5, balanceAfterCredits: 0, metadata: {}, createdBy: 'jest', createdAt: now },
        { organizationId: b1.organizationId, walletId: 'w', type: 'AI_USAGE', amountCredits: -100, balanceAfterCredits: 0, metadata: {}, createdBy: 'jest', createdAt: now },
        { organizationId: a1.organizationId, walletId: 'w', type: 'PURCHASE', amountCredits: 1000, balanceAfterCredits: 0, metadata: {}, createdBy: 'jest', createdAt: now },
      ]);
      await db.collection('agent_executions').insertMany([
        { organizationId: a1.organizationId, kind: 'llm', requestId: 'r1', costUsd: 0.25, occurredAt: now },
        { organizationId: a1.organizationId, kind: 'tool', requestId: 'r1', costUsd: 9, occurredAt: now },
        { organizationId: b1.organizationId, kind: 'llm', requestId: 'r9', costUsd: 5, occurredAt: now },
      ]);
      const usage = await call('GET', `/v1/admin/partners/${partnerA}/usage`, superToken);
      expect(usage.status).toBe(200);
      expect(usage.body.totals).toMatchObject({ creditsConsumed: 12.5, providerCostUsd: 0.25, requests: 1 });
      expect(usage.body.byOrganization.map((r: any) => r.organizationId)).not.toContain(b1.organizationId);
      const one = await call('GET', `/v1/admin/partners/${partnerA}/usage?organizationId=${a2.organizationId}`, superToken);
      expect(one.body.totals.creditsConsumed).toBe(7.5);
      const walletsAfter = await db.collection('wallets').find({ organizationId: { $in: [a1.organizationId, a2.organizationId, b1.organizationId] } }).toArray();
      expect(JSON.stringify(walletsAfter)).toBe(JSON.stringify(walletsBefore));
      expect((await call('GET', `/v1/admin/partners/${partnerA}/usage?from=2030-01-01&to=2020-01-01`, superToken)).status).toBe(400);
    });

    it('lists subscriptions with MRR, for this partner only', async () => {
      const plan = await db.collection('billing_plans').insertOne({ key: `${PREFIX}-plan`, name: `${PREFIX} Pro`, active: false, isPublic: false, entitlements: [] });
      const price = await db.collection('billing_plan_prices').insertOne({ planId: plan.insertedId.toString(), currencyCode: 'USD', billingCycle: 'yearly', amount: 1200, creditsGranted: 100, effectiveFrom: new Date(), effectiveTo: null, active: true });
      for (const org of [a1, b1]) {
        await db.collection('billing_subscriptions').insertOne({ organizationId: org.organizationId, planId: plan.insertedId.toString(), planPriceId: price.insertedId.toString(), status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 86_400_000), cancelAtPeriodEnd: false, renewalFailureCount: 0, createdBy: 'jest', createdAt: new Date() });
      }
      const subs = await call('GET', `/v1/admin/partners/${partnerA}/subscriptions`, superToken);
      expect(subs.status).toBe(200);
      expect(subs.body.items).toHaveLength(1);
      expect(subs.body.items[0]).toMatchObject({ organizationId: a1.organizationId, planName: `${PREFIX} Pro`, status: 'active' });
      expect(subs.body.mrr).toEqual({ USD: 100 });
      await db.collection('billing_plans').deleteOne({ _id: plan.insertedId });
      await db.collection('billing_plan_prices').deleteOne({ _id: price.insertedId });
    });

    it('computes revenue net of refunds, tax and simulated payments, and commission on an explicit basis', async () => {
      const now = new Date();
      const real = await db.collection('payment_records').insertOne({ organizationId: a1.organizationId, amount: 1000, currency: 'USD', status: 'partially_refunded', refundedAmount: 200, simulated: false, createdAt: now, type: 'purchase', gatewayOrderId: `${PREFIX}-o1`, creditsGranted: 10, provider: 'stripe', walletId: 'w' });
      paymentId = real.insertedId;
      await db.collection('payment_records').insertOne({ organizationId: a1.organizationId, amount: 5000, currency: 'USD', status: 'captured', refundedAmount: 0, simulated: true, createdAt: now, type: 'purchase', gatewayOrderId: `${PREFIX}-o2`, creditsGranted: 10, provider: 'stripe', walletId: 'w' });
      await db.collection('payment_records').insertOne({ organizationId: b1.organizationId, amount: 9999, currency: 'USD', status: 'captured', refundedAmount: 0, simulated: false, createdAt: now, type: 'purchase', gatewayOrderId: `${PREFIX}-o3`, creditsGranted: 10, provider: 'stripe', walletId: 'w' });
      await db.collection('payment_records').insertOne({ organizationId: a2.organizationId, amount: 300, currency: 'USD', status: 'created', refundedAmount: 0, simulated: false, createdAt: now, type: 'purchase', gatewayOrderId: `${PREFIX}-o4`, creditsGranted: 10, provider: 'stripe', walletId: 'w' });
      await db.collection('billing_invoices').insertOne({ organizationId: a1.organizationId, paymentRecordId: paymentId.toString(), invoiceNumber: `${PREFIX}-INV`, status: 'paid', taxAmount: 100, total: 1000, createdAt: now });

      const setCommission = (commission: Record<string, unknown>) => call('PATCH', `/v1/admin/partners/${partnerA}`, superToken, { commission });
      expect((await setCommission({ type: 'percentage', value: 10, basis: 'net_of_refunds_and_tax' })).status).toBe(200);
      const net = await call('GET', `/v1/admin/partners/${partnerA}/revenue`, superToken);
      expect(net.status).toBe(200);
      expect(net.body.revenueByCurrency.USD).toMatchObject({ gross: 1000, refunded: 200, tax: 100, net: 720, payments: 1, simulatedExcluded: 1 });
      expect(net.body.commissionByCurrency.USD).toBe(72);
      expect(net.body.payments[0].organizationName).toBe(`${PREFIX}-a1`);
      expect(net.body.outstanding.pendingPayments).toBe(1);
      expect(JSON.stringify(net.body)).not.toContain('9999');

      await setCommission({ type: 'percentage', value: 10, basis: 'gross' });
      expect((await call('GET', `/v1/admin/partners/${partnerA}/revenue`, superToken)).body.commissionByCurrency.USD).toBe(100);
      await setCommission({ type: 'percentage', value: 10, basis: 'net_of_refunds' });
      expect((await call('GET', `/v1/admin/partners/${partnerA}/revenue`, superToken)).body.commissionByCurrency.USD).toBe(80);
      await setCommission({ type: 'fixed', value: 25, basis: 'gross' });
      expect((await call('GET', `/v1/admin/partners/${partnerA}/revenue`, superToken)).body.commissionByCurrency.USD).toBe(25);
      // outside the agreement's dates, nothing accrues
      await setCommission({ type: 'percentage', value: 10, basis: 'gross', endDate: '2020-01-01' });
      expect((await call('GET', `/v1/admin/partners/${partnerA}/revenue`, superToken)).body.commissionByCurrency).toEqual({});
      expect((await setCommission({ type: 'percentage', value: 150, basis: 'gross' })).status).toBe(400);
      expect((await setCommission({ type: 'fixed', value: 1, basis: 'gross', startDate: '2030-01-01', endDate: '2020-01-01' })).status).toBe(400);
      // the status filter narrows the report
      const refunded = await call('GET', `/v1/admin/partners/${partnerA}/revenue?paymentStatus=failed`, superToken);
      expect(refunded.body.revenueByCurrency).toEqual({});
      // and the payment record itself was never touched
      expect((await db.collection('payment_records').findOne({ _id: paymentId }))?.amount).toBe(1000);
    });

    it('the platform dashboard totals partners, customers, usage and money', async () => {
      await call('PATCH', `/v1/admin/partners/${partnerA}`, superToken, { commission: { type: 'percentage', value: 10, basis: 'net_of_refunds_and_tax' } });
      const summary = await call('GET', '/v1/admin/partners/summary', superToken);
      expect(summary.status).toBe(200);
      expect(summary.body.partners.total).toBeGreaterThanOrEqual(3);
      expect(summary.body.partners.active).toBeGreaterThanOrEqual(2);
      expect(summary.body.customers).toBeGreaterThanOrEqual(3);
      expect(summary.body.usage.creditsConsumed).toBeGreaterThanOrEqual(12.5);
      expect(summary.body.revenueByCurrency.USD).toBeGreaterThanOrEqual(720);
      const filtered = await call('GET', `/v1/admin/partners/summary?partnerId=${partnerA}`, superToken);
      expect(filtered.body.revenueByCurrency.USD).toBe(720);
      expect(filtered.body.commissionAccruedByCurrency.USD).toBe(72);
      expect((await call('GET', '/v1/admin/partners/summary', supportToken)).status).toBe(200);
    });
  });

  describe('direct HaiVE customers keep working exactly as before', () => {
    it('sign in, effective branding, wallet and AI configuration all work without any partner', async () => {
      const login = await auth.login(email('direct'), 'Passw0rd!23', {});
      expect((login as { accessToken: string }).accessToken).toBeTruthy();
      expect((await call('GET', '/v1/branding/effective', direct.token)).body.mode).toBe('haive');
      expect((await call('GET', '/billing/wallet', direct.token)).status).toBe(200);
      expect((await call('GET', '/organizations/me', direct.token)).status).toBe(200);
      const org = await db.collection('organizations').findOne({ _id: new Types.ObjectId(direct.organizationId) });
      expect('partnerId' in (org ?? {})).toBe(false);
      void forget();
    });
  });

  describe('commission arithmetic', () => {
    const percent = (value: number, basis: any) => ({ type: 'percentage' as const, value, basis, status: 'active' as const });
    it('applies each basis explicitly', () => {
      const payment = { amount: 1000, refundedAmount: 200 };
      expect(commissionBaseOf(payment, 100, 'gross')).toBe(1000);
      expect(commissionBaseOf(payment, 100, 'net_of_refunds')).toBe(800);
      expect(commissionBaseOf(payment, 100, 'net_of_refunds_and_tax')).toBe(720);
      expect(commissionBaseOf({ amount: 1000, refundedAmount: 1000 }, 100, 'net_of_refunds_and_tax')).toBe(0);
      expect(commissionBaseOf({ amount: 100, refundedAmount: 500 }, 0, 'net_of_refunds')).toBe(0);
    });
    it('percentage, fixed, paused and none', () => {
      expect(commissionFor(percent(10, 'gross'), [1000, 500])).toBe(150);
      expect(commissionFor({ type: 'fixed', value: 25, basis: 'gross', status: 'active' }, [1000, 0, 500])).toBe(50);
      expect(commissionFor({ ...percent(10, 'gross'), status: 'paused' }, [1000])).toBe(0);
      expect(commissionFor({ type: 'none', value: 0, basis: 'gross', status: 'active' }, [1000])).toBe(0);
    });
  });
});
