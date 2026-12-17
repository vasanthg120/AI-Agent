import { BadRequestException } from '@nestjs/common';
import { MetaConfigService, SECRET_MASK } from './meta-config.service';
import { META_PRODUCTS, metaProductByKey, permissionStatuses } from './meta-products';

// Reversible stand-in for EncryptionService so tests can prove nothing is stored in the clear.
const encryption = { encrypt: (v: string) => `enc(${Buffer.from(v).toString('base64')})`, decrypt: (v: string) => Buffer.from(v.slice(4, -1), 'base64').toString() };

function build(initial: Record<string, Record<string, unknown>> = {}) {
  const rows = new Map(Object.entries(initial).map(([k, v]) => [k, { productKey: k, ...v }]));
  const configModel = {
    findOne: jest.fn(async (q: { productKey: string }) => rows.get(q.productKey) ?? null),
    find: jest.fn(async () => [...rows.values()]),
    findOneAndUpdate: jest.fn(async (q: { productKey: string }, u: { $set: Record<string, unknown> }) => {
      const next = { enabled: false, graphApiVersion: 'v21.0', scopes: [], permissionReview: {}, redirectUri: '', webhookCallbackUrl: '', loginConfigId: '', businessPortfolioId: '', appName: '', appId: '', environment: 'development', ...(rows.get(q.productKey) ?? {}), ...u.$set };
      rows.set(q.productKey, next as never);
      return next;
    }),
    updateOne: jest.fn(async (q: { productKey: string }, u: { $set: Record<string, unknown> }) => {
      rows.set(q.productKey, { ...(rows.get(q.productKey) as object), ...u.$set } as never);
    }),
  };
  const config = { get: (k: string) => ({ PUBLIC_API_BASE_URL: 'https://api.example.test', nodeEnv: 'production' } as Record<string, string>)[k] };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new MetaConfigService(config as never, {} as never, encryption as never, audit as never, configModel as never, {} as never, {} as never, {} as never);
  return { svc, rows, audit };
}

describe('Meta product catalog', () => {
  it('defines all eight products once, each with its own permissions', () => {
    expect(META_PRODUCTS.map((p) => p.key)).toEqual(['whatsapp', 'facebook_pages', 'messenger', 'instagram', 'threads', 'ads', 'lead_ads', 'catalog']);
    expect(new Set(META_PRODUCTS.map((p) => p.key)).size).toBe(8);
  });
  it('does not let Threads reuse Instagram permissions', () => {
    const threads = metaProductByKey('threads')!;
    expect(threads.flow).toBe('threads');
    expect(threads.scopes.every((s) => s.startsWith('threads_'))).toBe(true);
    expect(metaProductByKey('instagram')!.scopes.some((s) => s.startsWith('threads_'))).toBe(false);
  });
  it('reports review-gated scopes as requiring review unless the admin recorded otherwise', () => {
    const wa = metaProductByKey('whatsapp')!;
    expect(permissionStatuses(wa, {}, wa.scopes)[0].status).toBe('requires_review');
    expect(permissionStatuses(wa, { whatsapp_business_management: 'approved' }, wa.scopes)[0].status).toBe('approved');
    expect(permissionStatuses(metaProductByKey('facebook_pages')!, {}, ['pages_show_list'])[0].status).toBe('testing');
  });
});

describe('MetaConfigService', () => {
  const full = { appName: 'Haive', businessPortfolioId: '', graphApiVersion: 'v21.0' };

  it('stores the App Secret and verify token encrypted and never returns them', async () => {
    const { svc, rows } = build();
    const view = await svc.save('whatsapp', { ...full, appId: '1234567890', appSecret: 'super-secret-value', generateVerifyToken: true, loginConfigId: '555' });
    const stored = rows.get('whatsapp') as Record<string, string>;
    expect(stored.appSecretEncrypted).not.toContain('super-secret-value');
    expect(encryption.decrypt(stored.appSecretEncrypted)).toBe('super-secret-value');
    expect(view.appSecretMasked).toBe(SECRET_MASK);
    expect(view.generatedVerifyToken).toBeTruthy();
    const json = JSON.stringify(view);
    expect(json).not.toContain('super-secret-value');
    expect(json).not.toContain('appSecretEncrypted');
    expect(json.replace(view.generatedVerifyToken!, '')).not.toContain(view.generatedVerifyToken!);
  });

  it('keeps the saved secret when a later save omits it', async () => {
    const { svc, rows } = build();
    await svc.save('ads', { appId: '1234567890', appSecret: 'first-secret-value' });
    await svc.save('ads', { appName: 'renamed' });
    expect(encryption.decrypt((rows.get('ads') as Record<string, string>).appSecretEncrypted)).toBe('first-secret-value');
  });

  it('refuses to enable an incomplete product and says what is missing', async () => {
    const { svc } = build();
    await svc.save('whatsapp', { appId: '1234567890' });
    await expect(svc.setEnabled('whatsapp', true)).rejects.toMatchObject({ response: { code: 'META_CONFIG_INCOMPLETE' } });
    const view = await svc.getAdminView('whatsapp');
    expect(view.missing).toEqual(expect.arrayContaining(['App Secret', 'Webhook Verify Token', 'Embedded Signup Configuration ID']));
    expect(view.enabled).toBe(false);
  });

  it('enables a complete product, and switches it off again if it stops validating', async () => {
    const { svc } = build();
    await svc.save('ads', { appId: '1234567890', appSecret: 'secret-value-123' });
    expect((await svc.setEnabled('ads', true)).enabled).toBe(true);
    // Ads needs no webhook, so clearing the permissions is enough to make the config invalid.
    await svc.save('ads', { scopes: [] });
    const view = await svc.getAdminView('ads');
    expect(view.enabled).toBe(false);
    expect(view.missing).toContain('Permissions');
  });

  it('rejects bad input: non-numeric app id, bad Graph version, bad scope, bad status, plain-http callback in production', async () => {
    const { svc } = build();
    await expect(svc.save('ads', { appId: 'abc' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.save('ads', { graphApiVersion: '21' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.save('ads', { scopes: ['ads read'] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.save('ads', { permissionReview: { ads_read: 'maybe' } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.save('ads', { redirectUri: 'http://evil.example/cb' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects unknown products', async () => {
    await expect(build().svc.getAdminView('tiktok')).rejects.toThrow(/Unknown Meta product/);
  });

  it('findUsable only returns decrypted settings for an enabled, complete product', async () => {
    const { svc } = build();
    expect(await svc.findUsable('ads')).toBeNull();
    await svc.save('ads', { appId: '1234567890', appSecret: 'secret-value-123' });
    expect(await svc.findUsable('ads')).toBeNull(); // saved but not enabled
    await svc.setEnabled('ads', true);
    expect(await svc.findUsable('ads')).toMatchObject({ appId: '1234567890', appSecret: 'secret-value-123', redirectUri: 'https://api.example.test/meta/callback' });
  });

  it('audits changes without any credential in the entry', async () => {
    const { svc, audit } = build();
    await svc.save('ads', { appId: '1234567890', appSecret: 'secret-value-123' }, 'admin-1');
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain('secret-value-123');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', action: 'meta.config.saved' }));
  });
});
