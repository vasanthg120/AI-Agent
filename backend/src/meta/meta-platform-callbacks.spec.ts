import { BadRequestException, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { resolveFrontendUrl } from './meta-frontend-url';
import { MetaConfigService, SECRET_MASK } from './meta-config.service';
import { MetaPlatformCallbacksService } from './meta-platform-callbacks.service';
import { parseSignedRequest } from './meta-signed-request';

const SECRET_A = 'app-secret-A-for-tests';
const SECRET_B = 'app-secret-B-for-tests';
const CONFIG_A = new Types.ObjectId();
const CONFIG_B = new Types.ObjectId();

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url');
function signedRequest(payload: Record<string, unknown>, secret = SECRET_A) {
  const body = b64(JSON.stringify({ algorithm: 'HMAC-SHA256', issued_at: 1700000000, ...payload }));
  return `${b64(createHmac('sha256', secret).update(body).digest())}.${body}`;
}

describe('parseSignedRequest', () => {
  it('accepts a correctly signed request and returns the Meta user id', () => {
    expect(parseSignedRequest(signedRequest({ user_id: '1234567' }), SECRET_A)).toMatchObject({ user_id: '1234567' });
  });
  it('rejects a wrong secret, a tampered payload, a wrong algorithm and malformed input without throwing', () => {
    const good = signedRequest({ user_id: '1234567' });
    expect(parseSignedRequest(good, SECRET_B)).toBeNull();
    const [sig] = good.split('.');
    expect(parseSignedRequest(`${sig}.${b64(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: '999' }))}`, SECRET_A)).toBeNull();
    expect(parseSignedRequest(signedRequest({ user_id: '1', algorithm: 'HMAC-SHA1' }), SECRET_A)).toBeNull();
    for (const bad of [undefined, null, 42, {}, '', 'abc', 'a.b.c', '!!!.???', `${sig}.`, 'x'.repeat(5000)]) {
      expect(parseSignedRequest(bad, SECRET_A)).toBeNull();
    }
    expect(parseSignedRequest(good, '')).toBeNull();
  });
  it('rejects a payload with a missing or unsafe user id even if correctly signed', () => {
    expect(parseSignedRequest(signedRequest({}), SECRET_A)).toBeNull();
    expect(parseSignedRequest(signedRequest({ user_id: { $ne: '' } }), SECRET_A)).toBeNull();
    expect(parseSignedRequest(signedRequest({ user_id: 'a b;{}' }), SECRET_A)).toBeNull();
  });
});

// A tiny in-memory stand-in for the Mongoose models: supports the equality / $in / $ne filters the service uses.
function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    const v = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Types.ObjectId)) {
      const c = cond as { $in?: unknown[]; $ne?: unknown };
      if (c.$in) return c.$in.some((x) => String(x) === String(v) || (Array.isArray(v) && v.map(String).includes(String(x))));
      if ('$ne' in c) return String(v) !== String(c.$ne);
    }
    if (Array.isArray(cond)) return JSON.stringify(v) === JSON.stringify(cond);
    return String(v) === String(cond);
  });
}
function fakeModel<T extends Record<string, unknown>>(rows: T[]) {
  return {
    rows,
    find: jest.fn(async (f: Record<string, unknown>) => rows.filter((r) => matches(r, f))),
    findOne: jest.fn(async (f: Record<string, unknown>) => rows.find((r) => matches(r, f)) ?? null),
    create: jest.fn(async (d: T) => {
      rows.push({ ...d, createdAt: new Date() });
    }),
    updateOne: jest.fn(async (f: Record<string, unknown>, u: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) => {
      const r = rows.find((x) => matches(x, f));
      if (r) {
        Object.assign(r, u.$set ?? {});
        for (const k of Object.keys(u.$unset ?? {})) delete r[k];
      }
    }),
    updateMany: jest.fn(async (f: Record<string, unknown>, u: { $set: Record<string, unknown> }) => {
      rows.filter((x) => matches(x, f)).forEach((r) => Object.assign(r, u.$set));
    }),
    deleteMany: jest.fn(async (f: Record<string, unknown>) => {
      const gone = rows.filter((r) => matches(r, f));
      gone.forEach((r) => rows.splice(rows.indexOf(r), 1));
      return { deletedCount: gone.length };
    }),
    deleteOne: jest.fn(async (f: Record<string, unknown>) => {
      const r = rows.find((x) => matches(x, f));
      if (r) rows.splice(rows.indexOf(r), 1);
      return { deletedCount: r ? 1 : 0 };
    }),
  };
}

function seed() {
  const connA1 = { _id: new Types.ObjectId(), organizationId: 'org-1', productKey: 'whatsapp', metaUserId: '1111', metaAppConfigurationId: CONFIG_A, connectionStatus: 'connected', encryptedAccessToken: 'enc', tokenExpiry: new Date() };
  const connA2 = { _id: new Types.ObjectId(), organizationId: 'org-2', productKey: 'whatsapp', metaUserId: '2222', metaAppConfigurationId: CONFIG_A, connectionStatus: 'connected', encryptedAccessToken: 'enc' };
  // Same Meta user id, but created through a different Meta app (Threads) — a different id space; must never match.
  const connB = { _id: new Types.ObjectId(), organizationId: 'org-3', productKey: 'threads', metaUserId: '1111', metaAppConfigurationId: CONFIG_B, connectionStatus: 'connected', encryptedAccessToken: 'enc' };
  const already = { _id: new Types.ObjectId(), organizationId: 'org-1', productKey: 'messenger', metaUserId: '1111', metaAppConfigurationId: CONFIG_A, connectionStatus: 'disconnected' };
  const connections = fakeModel([connA1, connA2, connB, already]);
  const assets = fakeModel([
    { organizationId: 'org-1', productKey: 'whatsapp', connectionId: connA1._id, assetId: 'PHONE1' },
    { organizationId: 'org-2', productKey: 'whatsapp', connectionId: connA2._id, assetId: 'PHONE2' },
    { organizationId: 'org-3', productKey: 'threads', connectionId: connB._id, assetId: 'TH1' },
  ]);
  const subs = fakeModel([
    { organizationId: 'org-1', productKey: 'whatsapp', assetId: 'PHONE1', status: 'active' },
    { organizationId: 'org-2', productKey: 'whatsapp', assetId: 'PHONE2', status: 'active' },
  ]);
  const events = fakeModel([
    { assetId: 'PHONE1', organizationIds: ['org-1'] },
    { assetId: 'PHONE1', organizationIds: ['org-1'] },
    { assetId: 'PHONE2', organizationIds: ['org-2'] },
  ]);
  const deletions = fakeModel<Record<string, unknown>>([]);
  return { connA1, connA2, connB, already, connections, assets, subs, events, deletions };
}

function build(opts: { base?: string } = {}) {
  const s = seed();
  const metaConfig = {
    allAppSecretsWithConfigIds: async () => [
      { configId: String(CONFIG_A), secret: SECRET_A },
      { configId: String(CONFIG_B), secret: SECRET_B },
    ],
  };
  const audit = { log: jest.fn(async () => undefined) };
  const config = { get: (k: string) => (k === 'PUBLIC_API_BASE_URL' ? ('base' in opts ? opts.base : 'https://api.example.test/api') : undefined) };
  const svc = new MetaPlatformCallbacksService(config as never, metaConfig as never, audit as never, s.connections as never, s.assets as never, s.subs as never, s.events as never, s.deletions as never);
  return { svc, audit, ...s };
}

describe('MetaPlatformCallbacksService.deauthorize', () => {
  it('rejects an invalid signature with 401 and changes nothing', async () => {
    const { svc, connections, assets } = build();
    await expect(svc.deauthorize(signedRequest({ user_id: '1111' }, 'wrong-secret'))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.deauthorize('garbage')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.deauthorize(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(connections.updateOne).not.toHaveBeenCalled();
    expect(assets.deleteMany).not.toHaveBeenCalled();
  });

  it('disconnects only the connections of the Meta user in the signed request, within the signing app', async () => {
    const { svc, connA1, connA2, connB, assets, subs } = build();
    await expect(svc.deauthorize(signedRequest({ user_id: '1111' }))).resolves.toEqual({ received: true });
    expect(connA1).toMatchObject({ connectionStatus: 'disconnected' });
    expect(connA1).not.toHaveProperty('encryptedAccessToken');
    expect(connA1).not.toHaveProperty('tokenExpiry');
    // Another organization's user, and the same id under a different Meta app, are untouched.
    expect(connA2).toMatchObject({ connectionStatus: 'connected', encryptedAccessToken: 'enc' });
    expect(connB).toMatchObject({ connectionStatus: 'connected', encryptedAccessToken: 'enc' });
    expect(assets.rows.map((a) => a.assetId).sort()).toEqual(['PHONE2', 'TH1']);
    expect(subs.rows.find((r) => r.assetId === 'PHONE1')).toMatchObject({ status: 'removed' });
    expect(subs.rows.find((r) => r.assetId === 'PHONE2')).toMatchObject({ status: 'active' });
  });

  it('uses the app that signed the request: the Threads-app signature only reaches Threads connections', async () => {
    const { svc, connA1, connB } = build();
    await svc.deauthorize(signedRequest({ user_id: '1111' }, SECRET_B));
    expect(connB).toMatchObject({ connectionStatus: 'disconnected' });
    expect(connA1).toMatchObject({ connectionStatus: 'connected' });
  });

  it('never trusts an organizationId smuggled into the request', async () => {
    const { svc, connA2 } = build();
    // The service accepts only the signed_request string; a hostile organization id inside the signed payload is ignored.
    await svc.deauthorize(signedRequest({ user_id: '1111', organizationId: 'org-2' }));
    expect(connA2).toMatchObject({ connectionStatus: 'connected' });
  });

  it('is a harmless no-op for a Meta user with no connection, and writes an audit entry per affected org without credentials', async () => {
    const { svc, audit } = build();
    await expect(svc.deauthorize(signedRequest({ user_id: '9999' }))).resolves.toEqual({ received: true });
    expect(audit.log).not.toHaveBeenCalled();
    await svc.deauthorize(signedRequest({ user_id: '1111' }));
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.log.mock.calls)).not.toMatch(/enc|secret|token/i);
  });
});

describe('MetaPlatformCallbacksService data deletion', () => {
  it('rejects an invalid signature, records nothing and deletes nothing', async () => {
    const { svc, deletions, connections } = build();
    await expect(svc.requestDeletion(signedRequest({ user_id: '1111' }, 'wrong'))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(deletions.create).not.toHaveBeenCalled();
    expect(connections.rows).toHaveLength(4);
  });

  it('returns Meta the url + confirmation_code, deletes only that user’s Meta data and leaves other organizations alone', async () => {
    const { svc, connections, assets, subs, events, deletions } = build();
    const res = await svc.requestDeletion(signedRequest({ user_id: '1111' }));
    expect(res.confirmation_code).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
    expect(res.url).toBe(`https://api.example.test/api/meta/data-deletion/status?code=${res.confirmation_code}`);
    // org-1's whatsapp connection (and its disconnected messenger row) are gone; org-2 and org-3 remain.
    expect(connections.rows.map((c) => c.organizationId).sort()).toEqual(['org-2', 'org-3']);
    expect(assets.rows.map((a) => a.assetId).sort()).toEqual(['PHONE2', 'TH1']);
    expect(subs.rows.map((s) => s.assetId)).toEqual(['PHONE2']);
    expect(events.rows.map((e) => e.assetId)).toEqual(['PHONE2']);
    // The stored request keeps only a hash of the Meta user id.
    expect(JSON.stringify(deletions.rows)).not.toContain('1111');
    expect(deletions.rows[0]).toMatchObject({ status: 'completed', deleted: { connections: 2, assets: 1, subscriptions: 1, webhookEvents: 2 } });
  });

  it('keeps events routed to another organization even when the asset id is shared', async () => {
    const { svc, events } = build();
    events.rows.push({ assetId: 'PHONE1', organizationIds: ['org-2'] });
    await svc.requestDeletion(signedRequest({ user_id: '1111' }));
    expect(events.rows.filter((e) => e.assetId === 'PHONE1')).toEqual([{ assetId: 'PHONE1', organizationIds: ['org-2'] }]);
  });

  it('still completes (zero records) for a Meta user we hold no data for', async () => {
    const { svc, deletions } = build();
    await svc.requestDeletion(signedRequest({ user_id: '5555' }));
    expect(deletions.rows[0]).toMatchObject({ status: 'completed', deleted: { connections: 0, assets: 0, subscriptions: 0, webhookEvents: 0 } });
  });

  it('answers a status lookup with state and counts only', async () => {
    const { svc } = build();
    const { confirmation_code } = await svc.requestDeletion(signedRequest({ user_id: '1111' }));
    const status = await svc.deletionStatus(confirmation_code);
    expect(status).toMatchObject({ confirmationCode: confirmation_code, status: 'completed', deleted: { connections: 2 } });
    expect(JSON.stringify(status)).not.toMatch(/org-|1111|PHONE/);
  });

  it('reports a failed deletion on the status URL instead of hiding it, and still returns the code to Meta', async () => {
    const h = build();
    h.assets.find.mockRejectedValueOnce(new Error('db down'));
    const { confirmation_code } = await h.svc.requestDeletion(signedRequest({ user_id: '1111' }));
    expect(await h.svc.deletionStatus(confirmation_code)).toMatchObject({ status: 'failed' });
  });

  it('rejects malformed and unknown confirmation codes', async () => {
    const { svc } = build();
    await expect(svc.deletionStatus(undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.deletionStatus('short')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.deletionStatus('{"$ne":""}')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.deletionStatus('A'.repeat(32))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses (503) before deleting anything when the server has no public API base URL to give Meta', async () => {
    const { svc, connections, deletions } = build({ base: '' });
    await expect(svc.requestDeletion(signedRequest({ user_id: '1111' }))).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(deletions.create).not.toHaveBeenCalled();
    expect(connections.rows).toHaveLength(4);
  });
});

describe('resolveFrontendUrl (OAuth callback redirect target)', () => {
  it('prefers APP_URL and strips a trailing slash', () => {
    expect(resolveFrontendUrl('https://app.example.com/', 'https://other.example.com', 'production')).toBe('https://app.example.com');
  });
  it('uses the first valid CORS origin when several are listed and APP_URL is empty', () => {
    expect(resolveFrontendUrl('', 'https://a.example.com, https://b.example.com', 'production')).toBe('https://a.example.com');
    expect(resolveFrontendUrl(undefined, ' ,not a url, https://b.example.com', 'production')).toBe('https://b.example.com');
  });
  it('never returns a comma-joined list', () => {
    expect(resolveFrontendUrl('', 'https://a.example.com,https://b.example.com', 'production')).not.toContain(',');
  });
  it('allows http://localhost only outside production', () => {
    expect(resolveFrontendUrl('http://localhost:5173', '', 'development')).toBe('http://localhost:5173');
    expect(resolveFrontendUrl('http://localhost:5173', '', 'production')).toBe('');
    expect(resolveFrontendUrl('http://evil.example.com', '', 'development')).toBe('');
  });
  it('falls back to a same-host relative redirect when nothing valid is configured', () => {
    expect(resolveFrontendUrl('', '', 'production')).toBe('');
  });
});

describe('MetaConfigService admin view: effective URLs, missing configuration and secret masking', () => {
  const encryption = { encrypt: (v: string) => `enc(${Buffer.from(v).toString('base64')})`, decrypt: (v: string) => Buffer.from(v.slice(4, -1), 'base64').toString() };
  function make(env: Record<string, string | undefined>) {
    const rows = new Map<string, Record<string, unknown>>();
    const configModel = {
      findOne: jest.fn(async (q: { productKey: string }) => rows.get(q.productKey) ?? null),
      find: jest.fn(async () => [...rows.values()]),
      findOneAndUpdate: jest.fn(async (q: { productKey: string }, u: { $set: Record<string, unknown> }) => {
        const next = { enabled: false, graphApiVersion: 'v21.0', scopes: [], permissionReview: {}, redirectUri: '', webhookCallbackUrl: '', loginConfigId: '', ...(rows.get(q.productKey) ?? {}), ...u.$set };
        rows.set(q.productKey, next);
        return next;
      }),
      updateOne: jest.fn(async () => undefined),
    };
    const svc = new MetaConfigService({ get: (k: string) => env[k] } as never, {} as never, encryption as never, { log: async () => undefined } as never, configModel as never, {} as never, {} as never, {} as never);
    return svc;
  }

  it('shows effective redirect, webhook, deauthorize and data-deletion URLs built from PUBLIC_API_BASE_URL (including /api)', async () => {
    const view = await make({ PUBLIC_API_BASE_URL: 'https://api.example.test/api/', nodeEnv: 'production' }).getAdminView('whatsapp');
    expect(view).toMatchObject({
      effectiveRedirectUri: 'https://api.example.test/api/meta/callback',
      effectiveWebhookCallbackUrl: 'https://api.example.test/api/meta/webhooks',
      effectiveDeauthorizeUrl: 'https://api.example.test/api/meta/deauthorize',
      effectiveDataDeletionUrl: 'https://api.example.test/api/meta/data-deletion',
      publicApiBaseConfigured: true,
    });
  });

  it('flags missing configuration clearly when PUBLIC_API_BASE_URL is unset', async () => {
    const view = await make({ nodeEnv: 'development' }).getAdminView('whatsapp');
    expect(view.publicApiBaseConfigured).toBe(false);
    expect(view.effectiveRedirectUri).toBe('');
    expect(view.missing).toEqual(expect.arrayContaining(['App ID', 'App Secret', 'OAuth Redirect URI', 'Webhook Callback URL']));
  });

  it('accepts http://localhost only in development', async () => {
    const dev = make({ PUBLIC_API_BASE_URL: 'http://localhost:3000', nodeEnv: 'development' });
    expect((await dev.getAdminView('ads')).missing).not.toContain('OAuth Redirect URI (must be a valid https URL)');
    const prod = make({ PUBLIC_API_BASE_URL: 'http://localhost:3000', nodeEnv: 'production' });
    expect((await prod.getAdminView('ads')).missing).toContain('OAuth Redirect URI (must be a valid https URL)');
  });

  it('never returns the App Secret or verify token in any admin view after saving', async () => {
    const svc = make({ PUBLIC_API_BASE_URL: 'https://api.example.test', nodeEnv: 'production' });
    const saved = await svc.save('whatsapp', { appId: '1234567890', appSecret: 'plain-secret-xyz', webhookVerifyToken: 'plain-verify-xyz', loginConfigId: '1' });
    const reread = await svc.getAdminView('whatsapp');
    const all = await svc.listAdminViews();
    for (const out of [JSON.stringify(saved), JSON.stringify(reread), JSON.stringify(all)]) {
      expect(out).not.toContain('plain-secret-xyz');
      expect(out).not.toContain('plain-verify-xyz');
      expect(out).not.toContain('Encrypted');
    }
    expect(reread.appSecretMasked).toBe(SECRET_MASK);
    expect(reread.webhookVerifyTokenMasked).toBe(SECRET_MASK);
  });
});
