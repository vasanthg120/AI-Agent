import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MetaCapabilitiesService, safeId } from './meta-capabilities.service';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService, hashState } from './meta-connections.service';
import { metaProductByKey } from './meta-products';
import { MetaWhatsappService } from './meta-whatsapp.service';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const settings = (key: string, extra: Row = {}) => ({ configId: '64b000000000000000000001', def: metaProductByKey(key)!, appId: '1234567890', appSecret: 'shh', graphApiVersion: 'v21.0', scopes: [...metaProductByKey(key)!.scopes], loginConfigId: 'CFG1', redirectUri: 'https://api.example.test/meta/callback', enabled: true, ...extra });
const enc = { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, '') };

// ---------------------------------------------------------------------------------------------------- Embedded Signup
function signup(opts: { granted?: string[]; phones?: Row[]; registerFails?: boolean } = {}) {
  const states = new Map<string, Row>();
  const assets: Row[] = [];
  const stateModel = { create: jest.fn(async (d: Row) => void states.set(d.stateHash, d)), findOneAndDelete: jest.fn(async (q: Row) => { const v = states.get(q.stateHash) ?? null; states.delete(q.stateHash); return v; }) };
  const conn: Row = { _id: 'c1', organizationId: 'org-a', productKey: 'whatsapp', connectionStatus: 'pending_selection', encryptedAccessToken: undefined };
  const connectionModel = {
    findOneAndUpdate: jest.fn(async (_q: Row, u: Row) => Object.assign(conn, u.$set)),
    updateOne: jest.fn(async (_q: Row, u: Row) => Object.assign(conn, u.$set ?? {})),
    findOne: jest.fn(async () => conn),
    countDocuments: jest.fn(async () => 0),
  };
  const assetModel = {
    exists: jest.fn(async () => null),
    find: jest.fn(() => Object.assign(Promise.resolve(assets), { sort: async () => assets })), // awaitable and chainable like a Mongoose query
    updateOne: jest.fn(async (q: Row, u: Row) => {
      let a = assets.find((x) => x.assetType === q.assetType && x.assetId === q.assetId);
      if (!a && q._id) a = assets.find((x) => x._id === q._id);
      if (!a && q.assetId) { a = { _id: `${q.assetType}:${q.assetId}`, organizationId: q.organizationId, productKey: q.productKey, assetType: q.assetType, assetId: q.assetId, selected: false }; assets.push(a); }
      if (a) Object.assign(a, u.$setOnInsert && !a.name ? u.$setOnInsert : {}, u.$set ?? {});
      return {};
    }),
    updateMany: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({})),
  };
  const subscriptionModel = { updateOne: jest.fn(async () => ({})) };
  const calls: { method: string; url: string; body?: unknown; token?: string }[] = [];
  const graph = {
    get: jest.fn(async (url: string, params: Row = {}, token?: string) => {
      calls.push({ method: 'GET', url, token, body: params });
      if (url.endsWith('/oauth/access_token')) return { access_token: 'BUSINESS_TOKEN' };
      if (url.endsWith('/me')) return { id: 'META_USER', name: 'Owner' };
      if (url.endsWith('/debug_token')) return { data: { is_valid: true, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'], granular_scopes: opts.granted ? [{ scope: 'whatsapp_business_management', target_ids: opts.granted }] : [] } };
      if (url.endsWith('/phone_numbers')) return { data: opts.phones ?? [{ id: 'PH1', display_phone_number: '+1 555', verified_name: 'Shop' }] };
      return { id: url.split('/').pop(), name: 'Shop WABA' };
    }),
    post: jest.fn(async (url: string, body: unknown, token?: string) => {
      calls.push({ method: 'POST', url, body, token });
      if (opts.registerFails && url.endsWith('/register')) throw new Error('register failed');
      return { success: true };
    }),
    delete: jest.fn(),
  };
  const metaConfig = { isFeatureEnabled: () => true, findUsable: jest.fn(async () => settings('whatsapp')), findById: jest.fn(async () => settings('whatsapp')) };
  const svc = new MetaConnectionsService({} as never, metaConfig as never, graph as never, enc as never, { log: jest.fn(async () => undefined) } as never, stateModel as never, connectionModel as never, assetModel as never, subscriptionModel as never);
  return { svc, states, calls, assets, conn, assetModel, graph };
}

describe('WhatsApp Embedded Signup (Facebook JS SDK)', () => {
  it('hands the SPA only public values plus a single-use state bound to the user and organization', async () => {
    const { svc, states } = signup();
    const cfg = await svc.buildSignupConfig('u1', 'org-a');
    expect(cfg).toEqual({ appId: '1234567890', configurationId: 'CFG1', graphApiVersion: 'v21.0', state: expect.any(String) });
    expect(JSON.stringify(cfg)).not.toContain('shh');
    const row = states.get(hashState(cfg.state))!;
    expect(row).toMatchObject({ userId: 'u1', organizationId: 'org-a', productKey: 'whatsapp', flow: 'embedded_signup' });
    expect(row.stateHash).not.toContain(cfg.state);
  });

  it('exchanges the code on the server without redirect_uri, verifies ids, registers the number, subscribes the WABA and connects', async () => {
    const { svc, calls, assets, conn } = signup({ granted: ['W1'] });
    const { state } = await svc.buildSignupConfig('u1', 'org-a');
    const res = await svc.completeEmbeddedSignup('u1', 'org-a', { state, code: 'CODE', wabaId: 'W1', phoneNumberId: 'PH1' });

    const exchange = calls.find((c) => c.url.endsWith('/oauth/access_token'))!;
    expect(exchange.body).toMatchObject({ client_id: '1234567890', client_secret: 'shh', code: 'CODE' });
    expect(exchange.body).not.toHaveProperty('redirect_uri');
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/PH1/register') && (c.body as Row).messaging_product === 'whatsapp' && /^\d{6}$/.test((c.body as Row).pin))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/W1/subscribed_apps') && c.token === 'BUSINESS_TOKEN')).toBe(true);
    expect(res).toMatchObject({ productKey: 'whatsapp', connectionStatus: 'connected', wabaId: 'W1', phoneNumberId: 'PH1', warnings: [] });
    expect(conn.encryptedAccessToken).toBe('enc:BUSINESS_TOKEN');
    expect(assets.find((a) => a.assetId === 'PH1')).toMatchObject({ selected: true, encryptedPin: expect.stringMatching(/^enc:\d{6}$/) });
  });

  it('refuses ids the token cannot reach (a browser cannot claim another customer\'s WABA or number)', async () => {
    const a = signup({ granted: ['W1'] });
    const s1 = (await a.svc.buildSignupConfig('u1', 'org-a')).state;
    await expect(a.svc.completeEmbeddedSignup('u1', 'org-a', { state: s1, code: 'C', wabaId: 'OTHER_WABA', phoneNumberId: 'PH1' })).rejects.toBeInstanceOf(BadRequestException);
    const b = signup({ granted: ['W1'] });
    const s2 = (await b.svc.buildSignupConfig('u1', 'org-a')).state;
    await expect(b.svc.completeEmbeddedSignup('u1', 'org-a', { state: s2, code: 'C', wabaId: 'W1', phoneNumberId: 'STOLEN' })).rejects.toBeInstanceOf(BadRequestException);
    expect(b.conn.encryptedAccessToken).toBeUndefined();
  });

  it('rejects replayed, foreign-user, foreign-organization and redirect-flow states', async () => {
    const { svc, states } = signup({ granted: ['W1'] });
    const { state } = await svc.buildSignupConfig('u1', 'org-a');
    await expect(svc.completeEmbeddedSignup('u2', 'org-a', { state, code: 'C' })).rejects.toBeInstanceOf(BadRequestException); // consumed even on failure
    await expect(svc.completeEmbeddedSignup('u1', 'org-a', { state, code: 'C' })).rejects.toBeInstanceOf(BadRequestException); // replay
    const fresh = (await svc.buildSignupConfig('u1', 'org-a')).state;
    await expect(svc.completeEmbeddedSignup('u1', 'org-b', { state: fresh, code: 'C' })).rejects.toBeInstanceOf(BadRequestException);
    states.set(hashState('x'.repeat(30)), { stateHash: hashState('x'.repeat(30)), userId: 'u1', organizationId: 'org-a', productKey: 'whatsapp', flow: 'redirect', expiresAt: new Date(Date.now() + 1000) });
    await expect(svc.completeEmbeddedSignup('u1', 'org-a', { state: 'x'.repeat(30), code: 'C' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a signup state cannot be used on the classic OAuth callback', async () => {
    const { svc } = signup({ granted: ['W1'] });
    const { state } = await svc.buildSignupConfig('u1', 'org-a');
    await expect(svc.handleCallback('code', state)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still connects when registration fails, and tells the customer', async () => {
    const { svc } = signup({ granted: ['W1'], registerFails: true });
    const { state } = await svc.buildSignupConfig('u1', 'org-a');
    const res = await svc.completeEmbeddedSignup('u1', 'org-a', { state, code: 'C', wabaId: 'W1', phoneNumberId: 'PH1' });
    expect(res.warnings).toEqual([expect.stringContaining('could not be registered')]);
  });

  it('skips registration for a number onboarded from the WhatsApp Business app (coexistence)', async () => {
    const { svc, calls } = signup({ granted: ['W1'] });
    const { state } = await svc.buildSignupConfig('u1', 'org-a');
    await svc.completeEmbeddedSignup('u1', 'org-a', { state, code: 'C', wabaId: 'W1', phoneNumberId: 'PH1', flowType: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    expect(calls.some((c) => c.url.endsWith('/register'))).toBe(false);
  });

  it('refuses to start while the admin has not configured an Embedded Signup configuration id', async () => {
    const s = signup();
    (s.svc as unknown as { metaConfig: { findUsable: jest.Mock } }).metaConfig.findUsable.mockResolvedValue(settings('whatsapp', { loginConfigId: '' }));
    await expect(s.svc.buildSignupConfig('u1', 'org-a')).rejects.toMatchObject({ response: { code: 'META_NOT_AVAILABLE' } });
  });
});

// ---------------------------------------------------------------------------------------------------- shared app
describe('Shared Meta app configuration across a product group', () => {
  function configSvc(rows: Row[]) {
    const model = {
      find: jest.fn(async () => rows),
      findOne: jest.fn(async (q: Row) => rows.find((r) => r.productKey === q.productKey) ?? null),
      findById: jest.fn(async (id: string) => rows.find((r) => String(r._id) === id) ?? null),
      updateOne: jest.fn(async (q: Row, u: Row) => { const r = rows.find((x) => x.productKey === q.productKey); if (r) Object.assign(r, u.$set); else rows.push({ _id: `id-${rows.length}`, ...u.$set }); return {}; }),
    };
    const svc = new MetaConfigService({ get: (k: string) => ({ PUBLIC_API_BASE_URL: 'https://api.example.test', nodeEnv: 'production' } as Row)[k] } as never, {} as never, enc as never, { log: jest.fn(async () => undefined) } as never, model as never, {} as never, {} as never, {} as never);
    return { svc, rows, model };
  }
  const owner = { _id: 'id-wa', productKey: 'whatsapp', appId: '1234567890', appSecretEncrypted: 'enc:APP_SECRET', webhookVerifyTokenEncrypted: 'enc:VERIFY', graphApiVersion: 'v21.0', scopes: ['whatsapp_business_management'], loginConfigId: 'CFG', enabled: true };

  it('lets a sibling product use the shared App ID, secret and verify token the admin entered once', async () => {
    const { svc } = configSvc([owner]);
    const view = await svc.getAdminView('messenger');
    expect(view.appId).toBe('1234567890');
    expect(view.appSecretConfigured).toBe(true);
    expect(view.webhookVerifyTokenConfigured).toBe(true);
    expect(view.sharedAppFields).toEqual(expect.arrayContaining(['appId', 'appSecret', 'webhookVerifyToken']));
    expect(view.missing).toEqual([]);
    expect(JSON.stringify(view)).not.toContain('APP_SECRET');
  });

  it('can switch the sibling on without re-entering credentials, and then serves it with the shared secret', async () => {
    const { svc, rows } = configSvc([owner]);
    expect((await svc.setEnabled('messenger', true)).enabled).toBe(true);
    expect(rows.find((r) => r.productKey === 'messenger')).toMatchObject({ enabled: true, scopes: expect.arrayContaining(['pages_messaging']) });
    expect(await svc.findUsable('messenger')).toMatchObject({ appId: '1234567890', appSecret: 'APP_SECRET' });
  });

  it('keeps per-product requirements per product: WhatsApp needs a configuration id, Messenger does not', async () => {
    const { svc } = configSvc([{ ...owner, loginConfigId: '' }]);
    expect((await svc.getAdminView('whatsapp')).missing).toContain('Embedded Signup Configuration ID');
    expect((await svc.getAdminView('messenger')).missing).toEqual([]);
  });

  it('does not share credentials with the separate Threads app', async () => {
    const { svc } = configSvc([owner]);
    const view = await svc.getAdminView('threads');
    expect(view.appId).toBe('');
    expect(view.configStatus).toBe('not_configured');
    await expect(svc.setEnabled('threads', true)).rejects.toMatchObject({ response: { code: 'META_CONFIG_INCOMPLETE' } });
  });

  it('a product\'s own value wins over the shared one', async () => {
    const { svc } = configSvc([owner, { _id: 'id-m', productKey: 'messenger', appId: '99999999', graphApiVersion: 'v21.0', scopes: ['pages_messaging'], enabled: false }]);
    expect((await svc.getAdminView('messenger')).appId).toBe('99999999');
  });

  it('webhook signature checks accept a sibling signed with the shared secret via its own row id', async () => {
    const { svc } = configSvc([owner, { _id: 'id-m', productKey: 'messenger', graphApiVersion: 'v21.0', scopes: [], enabled: true }]);
    expect(await svc.allAppSecretsWithConfigIds()).toEqual([{ configId: 'id-wa', secret: 'APP_SECRET' }, { configId: 'id-m', secret: 'APP_SECRET' }]);
  });
});

// ---------------------------------------------------------------------------------------------------- capabilities
function caps(opts: { assets?: Row[]; inbound?: Row | null } = {}) {
  const assets = opts.assets ?? [];
  const assetModel = {
    findOne: jest.fn(async (q: Row) => assets.find((a) => Object.entries(q).every(([k, v]) => a[k] === v)) ?? null),
    updateOne: jest.fn(async () => ({})),
  };
  const messageModel = { findOne: jest.fn(() => ({ sort: async () => opts.inbound ?? null })), updateOne: jest.fn(async () => ({})) };
  const graph = { get: jest.fn(async () => ({ data: [] })), post: jest.fn(async () => ({ message_id: 'mid.1', id: 'x' })) };
  const connections = { getLiveToken: jest.fn(async () => ({ token: 'USER_TOKEN', connection: { _id: 'conn' } })), isAuthFailure: () => false, markNeedsReauth: jest.fn() };
  const metaConfig = { findUsable: jest.fn(async (k: string) => settings(k)) };
  const svc = new MetaCapabilitiesService(metaConfig as never, connections as never, graph as never, enc as never, assetModel as never, messageModel as never, {} as never, {} as never);
  return { svc, graph, assetModel, messageModel, connections };
}
const page = (org: string, product: string, id = 'PG1') => ({ organizationId: org, productKey: product, assetType: 'page', assetId: id, selected: true, encryptedAccessToken: 'enc:PAGE_TOKEN' });

describe('Meta product capabilities — tenant isolation and policy', () => {
  it('only acts on assets the calling organization selected under that exact product', async () => {
    const { svc, graph } = caps({ assets: [page('org-a', 'facebook_pages')] });
    await expect(svc.pageInfo('org-b', 'PG1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.leadForms('org-a', 'PG1')).rejects.toBeInstanceOf(ForbiddenException); // selected as Pages, not Lead Ads
    expect(graph.get).not.toHaveBeenCalled();
    await svc.pageInfo('org-a', 'PG1');
    expect(graph.get).toHaveBeenCalledWith(expect.stringContaining('/PG1'), expect.anything(), 'PAGE_TOKEN');
  });

  it('rejects ids that could alter the Graph path', async () => {
    expect(() => safeId('123/../me')).toThrow(BadRequestException);
    expect(() => safeId('a?x=1')).toThrow();
    expect(safeId('1784_abc.9')).toBe('1784_abc.9');
    const { svc } = caps({ assets: [page('org-a', 'facebook_pages')] });
    await expect(svc.pageComments('org-a', 'PG1', '1/../../me')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('Messenger: refuses to message someone outside the 24-hour window, sends and records inside it', async () => {
    const closed = caps({ assets: [page('org-a', 'messenger')], inbound: null });
    await expect(closed.svc.sendMessenger('org-a', 'PG1', 'U1', 'hi')).rejects.toMatchObject({ response: { code: 'MESSAGING_WINDOW_CLOSED' } });
    expect(closed.graph.post).not.toHaveBeenCalled();
    const stale = caps({ assets: [page('org-a', 'messenger')], inbound: { occurredAt: new Date(Date.now() - 25 * 3600_000) } });
    await expect(stale.svc.sendMessenger('org-a', 'PG1', 'U1', 'hi')).rejects.toBeInstanceOf(BadRequestException);
    const open = caps({ assets: [page('org-a', 'messenger')], inbound: { occurredAt: new Date(Date.now() - 3600_000) } });
    expect(await open.svc.sendMessenger('org-a', 'PG1', 'U1', 'hi')).toEqual({ messageId: 'mid.1' });
    expect(open.graph.post).toHaveBeenCalledWith(expect.stringContaining('/PG1/messages'), expect.objectContaining({ messaging_type: 'RESPONSE', recipient: { id: 'U1' } }), 'PAGE_TOKEN');
    expect(open.messageModel.updateOne).toHaveBeenCalled();
  });

  it('Ads: read-only date-filtered insights; bad dates are refused before any Meta call', async () => {
    const ad = { organizationId: 'org-a', productKey: 'ads', assetType: 'ad_account', assetId: 'act_55', selected: true };
    const { svc, graph } = caps({ assets: [ad] });
    await expect(svc.adsInsights('org-a', '55', { since: '2025-1-1', until: '2025-01-31' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.adsInsights('org-a', '55', { since: '2025-01-01', until: '2025-01-31', level: 'campaign' });
    const [url, params, token] = graph.get.mock.calls[0] as unknown as [string, Row, string];
    expect(url).toContain('/act_55/insights');
    expect(JSON.parse(params.time_range)).toEqual({ since: '2025-01-01', until: '2025-01-31' });
    expect(params.fields).toContain('spend');
    expect(token).toBe('USER_TOKEN');
    expect(graph.post).not.toHaveBeenCalled();
    await expect(caps({ assets: [ad] }).svc.adsInsights('org-b', '55', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('Instagram publish needs an https image; Threads publish is the documented two-step', async () => {
    const ig = { organizationId: 'org-a', productKey: 'instagram', assetType: 'instagram_account', assetId: 'IG1', selected: true, encryptedAccessToken: 'enc:T' };
    const c = caps({ assets: [ig] });
    await expect(c.svc.instagramPublish('org-a', 'IG1', 'http://x/y.jpg')).rejects.toBeInstanceOf(BadRequestException);
    await c.svc.instagramPublish('org-a', 'IG1', 'https://x.test/y.jpg', 'cap');
    expect(c.graph.post.mock.calls.map((x) => (x as unknown as [string])[0].split('/').pop())).toEqual(['media', 'media_publish']);
    const th = { organizationId: 'org-a', productKey: 'threads', assetType: 'threads_account', assetId: 'TH1', selected: true };
    const t = caps({ assets: [th] });
    await t.svc.threadsPublish('org-a', 'TH1', 'hello');
    expect(t.graph.post.mock.calls.map((x) => (x as unknown as [string])[0].split('/').pop())).toEqual(['threads', 'threads_publish']);
    expect((t.graph.post.mock.calls[0] as unknown as [string])[0]).toContain('graph.threads.net');
  });
});

describe('WhatsApp sending — policy and isolation', () => {
  function wa(opts: { phones?: Row[]; inbound?: Row | null } = {}) {
    const phones = opts.phones ?? [{ _id: 'p', organizationId: 'org-a', productKey: 'whatsapp', assetType: 'phone_number', assetId: 'PH1', selected: true, details: { displayPhoneNumber: '+1' } }];
    const assetModel = { findOne: jest.fn(async (q: Row) => phones.find((p) => p.organizationId === q.organizationId && p.assetId === q.assetId) ?? null), find: jest.fn(async (q: Row) => phones.filter((p) => p.organizationId === q.organizationId)) };
    const messageModel = { findOne: jest.fn(() => ({ sort: async () => opts.inbound ?? null })), updateOne: jest.fn(async () => ({})) };
    const graph = { post: jest.fn(async () => ({ messages: [{ id: 'wamid.out' }] })) };
    const connections = { getLiveToken: jest.fn(async (org: string) => ({ token: `TOKEN_${org}`, connection: { _id: 'c' } })), isAuthFailure: () => false, markNeedsReauth: jest.fn() };
    const svc = new MetaWhatsappService({ findUsable: jest.fn(async () => settings('whatsapp')) } as never, connections as never, graph as never, enc as never, assetModel as never, messageModel as never);
    return { svc, graph, messageModel, connections };
  }

  it('sends free text only inside the 24h window, and a template any time; the message is recorded', async () => {
    const closed = wa();
    await expect(closed.svc.send('org-a', { to: '+91 99999 99999', text: 'hi' })).rejects.toMatchObject({ response: { code: 'WHATSAPP_OUTSIDE_WINDOW' } });
    await closed.svc.send('org-a', { to: '919999999999', template: { name: 'hello', languageCode: 'en' } });
    expect(closed.graph.post).toHaveBeenCalledWith(expect.stringContaining('/PH1/messages'), expect.objectContaining({ type: 'template', to: '919999999999' }), 'TOKEN_org-a');
    const open = wa({ inbound: { occurredAt: new Date() } });
    expect(await open.svc.send('org-a', { to: '919999999999', text: ' hi ' })).toEqual({ messageId: 'wamid.out', phoneNumberId: 'PH1' });
    expect(open.messageModel.updateOne).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'wamid.out' }), expect.objectContaining({ $setOnInsert: expect.objectContaining({ direction: 'out', status: 'sent' }) }), { upsert: true });
  });

  it('supports media messages by https link', async () => {
    const open = wa({ inbound: { occurredAt: new Date() } });
    await open.svc.send('org-a', { to: '919999999999', media: { type: 'image', link: 'https://x.test/a.png', caption: 'look' } });
    expect(open.graph.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'image', image: { link: 'https://x.test/a.png', caption: 'look' } }), expect.anything());
  });

  it('never sends from, or with the token of, another organization (the AI agent path included)', async () => {
    const w = wa();
    await expect(w.svc.send('org-b', { to: '919999999999', phoneNumberId: 'PH1', template: { name: 't', languageCode: 'en' } })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.svc.send('org-b', { to: '919999999999', template: { name: 't', languageCode: 'en' } })).rejects.toBeInstanceOf(BadRequestException); // org-b has no number
    expect(w.graph.post).not.toHaveBeenCalled();
    expect(await w.svc.listNumbers('org-b')).toEqual([]);
    expect(await w.svc.listNumbers('org-a')).toEqual([{ phoneNumberId: 'PH1', displayPhoneNumber: '+1', verifiedName: '', wabaId: undefined }]);
  });

  it('asks which number to use when an organization has several', async () => {
    const two = [1, 2].map((n) => ({ _id: `p${n}`, organizationId: 'org-a', productKey: 'whatsapp', assetType: 'phone_number', assetId: `PH${n}`, selected: true }));
    await expect(wa({ phones: two }).svc.send('org-a', { to: '919999999999', template: { name: 't', languageCode: 'en' } })).rejects.toThrow(/which phoneNumberId/);
  });
});

describe('AI-agent interface access control', () => {
  it('is reachable only with the agent\'s service token (a signed-in person or API token is refused)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MetaAgentController } = require('./meta-capabilities.controller');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ServiceAuthGuard } = require('../billing/guards/service-auth.guard');
    const guards: unknown[] = Reflect.getMetadata('__guards__', MetaAgentController);
    expect(guards).toContain(ServiceAuthGuard);
    const service = { switchToHttp: () => ({ getRequest: () => ({ user: { authMethod: 'service', organizationId: 'org-a' } }) }) };
    const person = { switchToHttp: () => ({ getRequest: () => ({ user: { authMethod: 'session', organizationId: 'org-a' } }) }) };
    expect(new ServiceAuthGuard().canActivate(service)).toBe(true);
    expect(() => new ServiceAuthGuard().canActivate(person)).toThrow();
  });
});
