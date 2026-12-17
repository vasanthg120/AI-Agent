import { BadRequestException, ConflictException } from '@nestjs/common';
import { MetaConnectionsService, hashState, missingScopes } from './meta-connections.service';
import { META_PRODUCTS, metaProductByKey } from './meta-products';

const settings = (key: string, extra: Record<string, unknown> = {}) => ({
  configId: '64b000000000000000000001',
  def: metaProductByKey(key)!,
  appId: '1234567890',
  appSecret: 'secret',
  graphApiVersion: 'v21.0',
  scopes: [...metaProductByKey(key)!.scopes],
  loginConfigId: '',
  redirectUri: 'https://api.example.test/meta/callback',
  enabled: true,
  ...extra,
});

function build(opts: { usable?: Record<string, unknown>; states?: Map<string, Record<string, unknown>>; assets?: Record<string, unknown>[]; conn?: Record<string, unknown> | null } = {}) {
  const states = opts.states ?? new Map<string, Record<string, unknown>>();
  const stateModel = {
    create: jest.fn(async (doc: { stateHash: string }) => void states.set(doc.stateHash, doc as never)),
    findOneAndDelete: jest.fn(async (q: { stateHash: string }) => {
      const v = states.get(q.stateHash);
      states.delete(q.stateHash);
      return v ?? null;
    }),
  };
  const assets = opts.assets ?? [];
  const assetModel = {
    find: jest.fn(async () => assets),
    updateOne: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({})),
  };
  const connectionModel = { findOne: jest.fn(async () => opts.conn ?? null), updateOne: jest.fn(async () => ({})) };
  const metaConfig = {
    isFeatureEnabled: () => true,
    findUsable: jest.fn(async (key: string) => (opts.usable && key in opts.usable ? opts.usable[key] : null)),
    findById: jest.fn(async () => null),
  };
  const svc = new MetaConnectionsService({} as never, metaConfig as never, {} as never, { encrypt: (v: string) => v, decrypt: (v: string) => v } as never, { log: jest.fn() } as never, stateModel as never, connectionModel as never, assetModel as never, {} as never);
  return { svc, states, stateModel, assetModel, connectionModel };
}

describe('missingScopes', () => {
  it('lists requested permissions Meta did not grant', () => {
    expect(missingScopes(['a', 'b', 'c'], ['a', 'c'])).toEqual(['b']);
    expect(missingScopes(['a'], ['a'])).toEqual([]);
  });
});

describe('MetaConnectionsService.buildAuthorizeUrl', () => {
  it('refuses while the admin has not configured the product, with the customer-facing message', async () => {
    await expect(build().svc.buildAuthorizeUrl('u1', 'org1', 'ads')).rejects.toMatchObject({ response: { message: 'Meta integration is currently being configured by your administrator.' } });
  });

  it('builds a Facebook Login URL with only that product\'s scopes and a stored single-use state', async () => {
    const { svc, states } = build({ usable: { facebook_pages: settings('facebook_pages') } });
    const url = new URL(await svc.buildAuthorizeUrl('u1', 'org1', 'facebook_pages'));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v21.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe('1234567890');
    expect(url.searchParams.get('scope')).toBe(metaProductByKey('facebook_pages')!.scopes.join(','));
    expect(url.searchParams.get('scope')).not.toContain('whatsapp');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.test/meta/callback');
    expect(url.toString()).not.toContain('secret');
    const state = url.searchParams.get('state')!;
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(states.get(hashState(state))).toMatchObject({ userId: 'u1', organizationId: 'org1', productKey: 'facebook_pages' });
    expect(JSON.stringify([...states.keys()])).not.toContain(state); // only the hash is stored
  });

  it('uses the Embedded Signup configuration for WhatsApp', async () => {
    const { svc } = build({ usable: { whatsapp: settings('whatsapp', { loginConfigId: '999' }) } });
    const url = new URL(await svc.buildAuthorizeUrl('u1', 'org1', 'whatsapp'));
    expect(url.searchParams.get('config_id')).toBe('999');
    expect(url.searchParams.get('scope')).toBeNull();
    expect(JSON.parse(url.searchParams.get('extras')!)).toMatchObject({ sessionInfoVersion: '3' });
  });

  it('uses the Threads authorization host and Threads scopes for Threads', async () => {
    const { svc } = build({ usable: { threads: settings('threads') } });
    const url = new URL(await svc.buildAuthorizeUrl('u1', 'org1', 'threads'));
    expect(url.origin + url.pathname).toBe('https://threads.net/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('threads_basic,threads_content_publish,threads_manage_insights');
  });

  it('asks again for declined permissions when reconnecting an expired connection', async () => {
    const { svc } = build({ usable: { ads: settings('ads') }, conn: { connectionStatus: 'expired' } });
    expect(new URL(await svc.buildAuthorizeUrl('u1', 'org1', 'ads')).searchParams.get('auth_type')).toBe('rerequest');
  });

  it('rejects an unknown product and a user with no organization', async () => {
    await expect(build().svc.buildAuthorizeUrl('u1', 'org1', 'tiktok')).rejects.toThrow(/Unknown Meta product/);
    await expect(build({ usable: { ads: settings('ads') } }).svc.buildAuthorizeUrl('u1', '', 'ads')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('MetaConnectionsService.consumeState (CSRF protection)', () => {
  it('accepts a state once and then refuses a replay', async () => {
    const { svc } = build({ usable: { ads: settings('ads') } });
    const url = new URL(await svc.buildAuthorizeUrl('u1', 'org1', 'ads'));
    const state = url.searchParams.get('state')!;
    await expect(svc.consumeState(state)).resolves.toMatchObject({ organizationId: 'org1', userId: 'u1' });
    await expect(svc.consumeState(state)).rejects.toBeInstanceOf(BadRequestException);
  });
  it('rejects forged, malformed and expired states', async () => {
    const states = new Map<string, Record<string, unknown>>();
    const forged = 'x'.repeat(43);
    const { svc } = build({ states });
    await expect(svc.consumeState(forged)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.consumeState('short')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.consumeState('')).rejects.toBeInstanceOf(BadRequestException);
    states.set(hashState(forged), { expiresAt: new Date(Date.now() - 1000), organizationId: 'org1' });
    await expect(svc.consumeState(forged)).rejects.toThrow(/expired/);
  });
});

describe('MetaConnectionsService.listForOrganization', () => {
  function listBuild(views: Record<string, Record<string, unknown>>, conns: Record<string, unknown>[] = []) {
    const base = build();
    const adminViews = META_PRODUCTS.map((d) => ({ productKey: d.key, scopes: [...d.scopes], enabled: false, missing: ['App ID'], configStatus: 'not_configured', ...views[d.key] }));
    const metaConfig = { isFeatureEnabled: () => true, listAdminViews: async () => adminViews };
    const connectionModel = { find: async () => conns };
    const assetModel = { aggregate: async () => [] };
    return new MetaConnectionsService({} as never, metaConfig as never, {} as never, {} as never, { log: jest.fn() } as never, base.stateModel as never, connectionModel as never, assetModel as never, {} as never);
  }

  it('tells customers the administrator is still configuring when nothing is enabled', async () => {
    const res = await listBuild({}).listForOrganization('org1');
    expect(res).toMatchObject({ configured: false, message: 'Meta integration is currently being configured by your administrator.', products: [] });
  });

  it('shows only enabled products, as available to connect, and exposes no admin data', async () => {
    const res = await listBuild({ ads: { enabled: true, missing: [], configStatus: 'enabled' } }).listForOrganization('org1');
    expect(res.products.map((p) => p.productKey)).toEqual(['ads']);
    expect(res.products[0]).toMatchObject({ state: 'available', canConnect: true });
    const json = JSON.stringify(res);
    for (const forbidden of ['appId', 'appSecret', 'verifyToken', 'redirectUri', 'loginConfigId']) expect(json).not.toContain(forbidden);
  });

  it('reflects each connection state: expired, needs reconnect, permission missing, connected', async () => {
    const views = { ads: { enabled: true, missing: [], configStatus: 'enabled' }, catalog: { enabled: true, missing: [], configStatus: 'enabled' }, threads: { enabled: true, missing: [], configStatus: 'enabled' }, instagram: { enabled: true, missing: [], configStatus: 'enabled' } };
    const future = new Date(Date.now() + 86_400_000);
    const conns = [
      { productKey: 'ads', organizationId: 'org1', connectionStatus: 'connected', tokenExpiry: new Date(Date.now() - 1000), grantedScopes: metaProductByKey('ads')!.scopes, accountName: 'Acme' },
      { productKey: 'catalog', organizationId: 'org1', connectionStatus: 'needs_reauth', statusReason: 'revoked', grantedScopes: [], tokenExpiry: future },
      { productKey: 'threads', organizationId: 'org1', connectionStatus: 'connected', grantedScopes: ['threads_basic'], tokenExpiry: future },
      { productKey: 'instagram', organizationId: 'org1', connectionStatus: 'connected', grantedScopes: metaProductByKey('instagram')!.scopes, tokenExpiry: future, accountName: 'Acme IG' },
    ];
    const byKey = Object.fromEntries((await listBuild(views, conns).listForOrganization('org1')).products.map((p) => [p.productKey, p]));
    expect(byKey.ads).toMatchObject({ state: 'expired', canReconnect: true });
    expect(byKey.catalog).toMatchObject({ state: 'needs_reauth', canReconnect: true });
    expect(byKey.threads).toMatchObject({ state: 'permission_missing', missingPermissions: ['threads_content_publish', 'threads_manage_insights'] });
    expect(byKey.instagram).toMatchObject({ state: 'connected', accountName: 'Acme IG', canManage: true, canConnect: false });
  });

  it('keeps a connected service visible (so it can be disconnected) even after the admin disables it', async () => {
    const res = await listBuild({}, [{ productKey: 'ads', connectionStatus: 'connected', grantedScopes: metaProductByKey('ads')!.scopes, tokenExpiry: new Date(Date.now() + 86_400_000) }]).listForOrganization('org1');
    expect(res.products.map((p) => p.productKey)).toEqual(['ads']);
    expect(res.products[0].canConnect).toBe(false);
  });
});

describe('MetaConnectionsService.selectAssets (organization isolation)', () => {
  const conn = { _id: 'c1', organizationId: 'org1', productKey: 'whatsapp', connectionStatus: 'pending_selection' };
  const asset = (over: Record<string, unknown>) => ({ _id: `${over.assetType}-${over.assetId}`, organizationId: 'org1', productKey: 'whatsapp', selected: false, name: 'n', ...over });

  it('refuses ids that are not among the assets this organization\'s own authorization discovered', async () => {
    const { svc, assetModel } = build({ conn, assets: [asset({ assetType: 'phone_number', assetId: 'P1' })] });
    await expect(svc.selectAssets('org1', 'u1', 'whatsapp', ['SOMEONE_ELSES_PHONE'])).rejects.toBeInstanceOf(BadRequestException);
    expect(assetModel.updateOne).not.toHaveBeenCalled();
  });

  it('requires at least one phone number for WhatsApp', async () => {
    const { svc } = build({ conn, assets: [asset({ assetType: 'waba', assetId: 'W1' })] });
    await expect(svc.selectAssets('org1', 'u1', 'whatsapp', ['W1'])).rejects.toThrow(/phone number/);
  });

  it('reports an asset already claimed by another organization', async () => {
    const dup = Object.assign(new Error('E11000'), { code: 11000 });
    const { svc, assetModel } = build({ conn, assets: [asset({ assetType: 'phone_number', assetId: 'P1', parentAssetId: 'W1' }), asset({ assetType: 'waba', assetId: 'W1' })] });
    assetModel.updateOne.mockRejectedValueOnce(dup);
    await expect(svc.selectAssets('org1', 'u1', 'whatsapp', ['P1'])).rejects.toBeInstanceOf(ConflictException);
  });
});
