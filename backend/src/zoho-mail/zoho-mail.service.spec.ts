import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { getConnectionToken, getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model } from 'mongoose';
import { of } from 'rxjs';
import { EncryptionService } from '../common/encryption/encryption.service';
import {
  ZohoMailConnection,
  ZohoMailConnectionDocument,
  ZohoMailConnectionSchema,
  ZohoMailOAuthState,
  ZohoMailOAuthStateDocument,
  ZohoMailOAuthStateSchema,
} from './schemas/zoho-mail-connection.schema';
import { ZOHO_MAIL_SCOPES, ZohoMailService } from './zoho-mail.service';

// Real Mongo (a throwaway database via MONGODB_URI) + real encryption; Zoho's HTTP is mocked.
const PREFIX = `jest-zmail-${Date.now()}`;

describe('ZohoMailService (real Mongo, mocked Zoho)', () => {
  let connection: Connection;
  let connectionModel: Model<ZohoMailConnectionDocument>;
  let stateModel: Model<ZohoMailOAuthStateDocument>;
  let encryption: EncryptionService;
  let service: ZohoMailService;
  let seq = 0;
  let userA: string;
  let userB: string;
  let orgA: string;
  let orgB: string;
  const http = { post: jest.fn(), get: jest.fn() };
  const audit = { log: jest.fn() };
  const config = { get: (key: string) => ({ PUBLIC_API_BASE_URL: 'https://api.haive.test', nodeEnv: 'test', corsOrigin: 'https://app.haive.test' })[key] } as never;
  let app: { clientId: string; clientSecret: string; meta?: Record<string, string> } | null;
  const integrations = { resolveOAuthAppCredentials: jest.fn() };

  const accountsReply = (id: string | number, email: string) => ({ data: { data: [{ accountId: id, primaryEmailAddress: email, type: 'ZOHO_ACCOUNT' }] } });
  const tokenReply = (extra: Record<string, unknown> = {}) => ({ data: { access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600, api_domain: 'https://www.zohoapis.in', scope: ZOHO_MAIL_SCOPES, ...extra } });

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: ZohoMailConnection.name, schema: ZohoMailConnectionSchema },
          { name: ZohoMailOAuthState.name, schema: ZohoMailOAuthStateSchema },
        ]),
      ],
    }).compile();
    connectionModel = moduleRef.get(getModelToken(ZohoMailConnection.name));
    stateModel = moduleRef.get(getModelToken(ZohoMailOAuthState.name));
    connection = moduleRef.get(getConnectionToken());
    await connectionModel.init();
    await stateModel.init();
    encryption = new EncryptionService({ get: () => `${PREFIX}-key` } as never);
    service = new ZohoMailService(config, http as never, encryption, integrations as never, audit as never, connectionModel, stateModel);
  });

  beforeEach(() => {
    seq += 1;
    userA = `${PREFIX}-ua-${seq}`;
    userB = `${PREFIX}-ub-${seq}`;
    orgA = `${PREFIX}-oa-${seq}`;
    orgB = `${PREFIX}-ob-${seq}`;
    jest.resetAllMocks();
    app = { clientId: 'client-id-123', clientSecret: 'client-secret-456', meta: { region: 'in', enabled: 'true' } };
    integrations.resolveOAuthAppCredentials.mockImplementation(async () => app);
  });

  afterAll(async () => {
    await connectionModel.deleteMany({ userId: { $regex: `^${PREFIX}` } });
    await stateModel.deleteMany({ userId: { $regex: `^${PREFIX}` } });
    await connection.close();
  });

  /** Runs connect → callback for a user, Zoho mocked to say the mailbox lives on `accountsServer`. */
  async function connect(userId: string, orgId: string, accountsServer: string, email: string, accountId: string | number = '9001', tokens = tokenReply()) {
    const url = new URL(await service.buildAuthorizeUrl(userId, orgId));
    const state = url.searchParams.get('state')!;
    http.post.mockReturnValueOnce(of(tokens));
    http.get.mockReturnValueOnce(of(accountsReply(accountId, email)));
    return { state, result: await service.handleCallback('code-1', state, accountsServer) };
  }

  it('builds the authorize URL from the saved platform app: starting region, offline access, least-privilege scopes, random state', async () => {
    const url = new URL(await service.buildAuthorizeUrl(userA, orgA));
    expect(url.origin).toBe('https://accounts.zoho.in');
    expect(url.pathname).toBe('/oauth/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('client-id-123');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.haive.test/integrations/zoho/callback');
    expect(url.searchParams.get('scope')).toBe(ZOHO_MAIL_SCOPES);
    expect(url.searchParams.get('scope')).not.toMatch(/DELETE|ALL|admin/i);
    expect(url.searchParams.get('client_secret')).toBeNull();
    const state = url.searchParams.get('state')!;
    expect(state.length).toBeGreaterThanOrEqual(40);
    const second = new URL(await service.buildAuthorizeUrl(userA, orgA)).searchParams.get('state');
    expect(second).not.toBe(state);
    // Only a hash of the state is stored, bound to the user and organization.
    const saved = await stateModel.findOne({ userId: userA });
    expect(saved?.stateHash).not.toBe(state);
    expect(saved?.organizationId).toBe(orgA);
  });

  it('refuses to start without a saved app, or when the admin has disabled Zoho Mail — no .env fallback', async () => {
    app = null;
    await expect(service.buildAuthorizeUrl(userA, orgA)).rejects.toMatchObject({ response: { code: 'ZOHO_MAIL_APP_CREDENTIALS_REQUIRED' } });
    expect(await service.isAppAvailable()).toBe(false);
    app = { clientId: 'client-id-123', clientSecret: 's'.repeat(12), meta: { enabled: 'false' } };
    await expect(service.buildAuthorizeUrl(userA, orgA)).rejects.toMatchObject({ response: { code: 'ZOHO_MAIL_DISABLED' } });
    expect(await service.isAppAvailable()).toBe(false);
  });

  it('India data centre: exchanges the code on accounts.zoho.in, discovers the mailbox on mail.zoho.in, stores regional hosts', async () => {
    const { result } = await connect(userA, orgA, 'https://accounts.zoho.in', 'Sales@Acme.in');
    expect(result.email).toBe('sales@acme.in');
    const [tokenUrl, tokenBody] = http.post.mock.calls[0];
    expect(tokenUrl).toBe('https://accounts.zoho.in/oauth/v2/token');
    expect(tokenBody).toContain('grant_type=authorization_code');
    expect(tokenBody).toContain('client_secret=client-secret-456');
    const [accountsUrl, accountsOpts] = http.get.mock.calls[0];
    expect(accountsUrl).toBe('https://mail.zoho.in/api/accounts');
    expect(accountsOpts.headers.Authorization).toBe('Zoho-oauthtoken AT-1');
    const row = (await connectionModel.findOne({ userId: userA }))!;
    expect(row).toMatchObject({ region: 'in', accountsBaseUrl: 'https://accounts.zoho.in', mailBaseUrl: 'https://mail.zoho.in', zohoAccountId: '9001', provider: 'zoho', isActive: true, status: 'connected', organizationId: orgA });
  });

  it('US data centre: everything goes to the .com hosts', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.com', 'x@acme.com');
    expect(http.post.mock.calls[0][0]).toBe('https://accounts.zoho.com/oauth/v2/token');
    expect(http.get.mock.calls[0][0]).toBe('https://mail.zoho.com/api/accounts');
    expect((await connectionModel.findOne({ userId: userA }))!.mailBaseUrl).toBe('https://mail.zoho.com');
  });

  it('access and refresh tokens are encrypted at rest, never plaintext, and never returned by the account list/status', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
    const raw = await connection.collection('zoho_mail_connections').findOne({ userId: userA });
    expect(JSON.stringify(raw)).not.toContain('AT-1');
    expect(JSON.stringify(raw)).not.toContain('RT-1');
    expect(encryption.decrypt(raw!.accessToken)).toBe('AT-1');
    expect(encryption.decrypt(raw!.refreshToken)).toBe('RT-1');
    const listed = JSON.stringify(await service.listAccounts(userA)) + JSON.stringify(await service.getStatus(userA));
    expect(listed).not.toMatch(/AT-1|RT-1|accessToken|refreshToken/);
    expect(JSON.parse(JSON.stringify(await service.listAccounts(userA)))[0]).toMatchObject({ email: 'a@acme.in', region: 'in', status: 'connected' });
  });

  it('rejects an accounts-server outside the allowlist before any token is exchanged (client secret never sent to it)', async () => {
    const url = new URL(await service.buildAuthorizeUrl(userA, orgA));
    await expect(service.handleCallback('code', url.searchParams.get('state')!, 'https://accounts.zoho.evil.com')).rejects.toBeInstanceOf(BadRequestException);
    expect(http.post).not.toHaveBeenCalled();
    expect(await connectionModel.countDocuments({ userId: userA })).toBe(0);
  });

  it('falls back to the starting region only when Zoho sent no accounts-server at all', async () => {
    const url = new URL(await service.buildAuthorizeUrl(userA, orgA));
    http.post.mockReturnValueOnce(of(tokenReply()));
    http.get.mockReturnValueOnce(of(accountsReply('77', 'fallback@acme.in')));
    await service.handleCallback('code', url.searchParams.get('state')!, undefined);
    expect(http.post.mock.calls[0][0]).toBe('https://accounts.zoho.in/oauth/v2/token');
  });

  it('state is single-use, expires, and cannot be forged or replayed', async () => {
    const { state } = await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
    await expect(service.handleCallback('code', state, 'https://accounts.zoho.in')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.handleCallback('code', 'x'.repeat(43), 'https://accounts.zoho.in')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.handleCallback('code', '', 'https://accounts.zoho.in')).rejects.toBeInstanceOf(BadRequestException);

    const fresh = new URL(await service.buildAuthorizeUrl(userA, orgA)).searchParams.get('state')!;
    await stateModel.updateMany({ userId: userA }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(service.handleCallback('code', fresh, 'https://accounts.zoho.in')).rejects.toThrow(/expired|invalid/i);
  });

  it('state is bound to the user and organization that started it', async () => {
    const state = new URL(await service.buildAuthorizeUrl(userA, orgA)).searchParams.get('state')!;
    await expect(service.handleCallback('code', state, 'https://accounts.zoho.in', { userId: userB })).rejects.toThrow(/different user/);
    const state2 = new URL(await service.buildAuthorizeUrl(userA, orgA)).searchParams.get('state')!;
    await expect(service.handleCallback('code', state2, 'https://accounts.zoho.in', { userId: userA, organizationId: orgB })).rejects.toThrow(/different organization/);
    expect(await connectionModel.countDocuments({ userId: { $in: [userA, userB] } })).toBe(0);
    // A user with no organization cannot start the flow at all.
    await expect(service.buildAuthorizeUrl(userA, '')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a Zoho refusal of the code (HTTP 200 + error) is reported without connecting anything', async () => {
    const state = new URL(await service.buildAuthorizeUrl(userA, orgA)).searchParams.get('state')!;
    http.post.mockReturnValueOnce(of({ data: { error: 'invalid_code' } }));
    await expect(service.handleCallback('bad', state, 'https://accounts.zoho.in')).rejects.toThrow(/invalid_code/);
    expect(await connectionModel.countDocuments({ userId: userA })).toBe(0);
  });

  it('multiple Zoho mailboxes per user; the newest becomes active; setActive switches; reconnecting does not duplicate', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'one@acme.in', '1');
    await connect(userA, orgA, 'https://accounts.zoho.in', 'two@acme.in', '2');
    let accounts = await service.listAccounts(userA);
    expect(accounts.map((a) => a.email).sort()).toEqual(['one@acme.in', 'two@acme.in']);
    expect(accounts.find((a) => a.isActive)?.email).toBe('two@acme.in');
    await service.setActive(userA, 'one@acme.in');
    expect((await service.getStatus(userA)).email).toBe('one@acme.in');
    await expect(service.setActive(userA, 'nope@acme.in')).rejects.toBeInstanceOf(NotFoundException);
    // Reconnecting the same mailbox (no new refresh token this time) updates the row and keeps the old refresh token.
    await connect(userA, orgA, 'https://accounts.zoho.in', 'one@acme.in', '1', tokenReply({ access_token: 'AT-2', refresh_token: undefined }));
    accounts = await service.listAccounts(userA);
    expect(accounts).toHaveLength(2);
    const row = (await connectionModel.findOne({ userId: userA, email: 'one@acme.in' }))!;
    expect(encryption.decrypt(row.accessToken)).toBe('AT-2');
    expect(encryption.decrypt(row.refreshToken)).toBe('RT-1');
  });

  it('the same Zoho mailbox cannot be connected twice inside one organization, but may exist in another', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'shared@acme.in', '555');
    const state = new URL(await service.buildAuthorizeUrl(userB, orgA)).searchParams.get('state')!;
    http.post.mockReturnValueOnce(of(tokenReply()));
    http.get.mockReturnValueOnce(of(accountsReply('555', 'shared@acme.in')));
    await expect(service.handleCallback('code', state, 'https://accounts.zoho.in')).rejects.toBeInstanceOf(ConflictException);
    expect(await connectionModel.countDocuments({ organizationId: orgA, zohoAccountId: '555' })).toBe(1);
    // A different organization is a different tenant: no clash.
    await connect(userB, orgB, 'https://accounts.zoho.in', 'shared@acme.in', '555');
    expect(await connectionModel.countDocuments({ zohoAccountId: '555', organizationId: { $in: [orgA, orgB] } })).toBe(2);
  });

  it('users and organizations only ever see their own mailboxes', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in', '11');
    await connect(userB, orgB, 'https://accounts.zoho.com', 'b@other.com', '22');
    expect((await service.listAccounts(userA)).map((a) => a.email)).toEqual(['a@acme.in']);
    expect((await service.listAccounts(userB)).map((a) => a.email)).toEqual(['b@other.com']);
    // userB cannot activate or disconnect userA's mailbox.
    await expect(service.setActive(userB, 'a@acme.in')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.disconnect(userB, orgB, 'a@acme.in')).rejects.toBeInstanceOf(NotFoundException);
    expect(await connectionModel.countDocuments({ userId: userA })).toBe(1);
  });

  it('disconnect revokes the grant at that mailbox’s own data centre, deletes the row, promotes another mailbox, and is audited', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'one@acme.in', '1');
    await connect(userA, orgA, 'https://accounts.zoho.com', 'two@acme.com', '2');
    http.post.mockReturnValueOnce(of({ data: {} }));
    await service.disconnect(userA, orgA, 'two@acme.com');
    const [revokeUrl, , revokeOpts] = http.post.mock.calls[http.post.mock.calls.length - 1];
    expect(revokeUrl).toBe('https://accounts.zoho.com/oauth/v2/token/revoke');
    expect(revokeOpts.params.token).toBe('RT-1');
    expect(await connectionModel.countDocuments({ userId: userA, email: 'two@acme.com' })).toBe(0);
    expect((await service.getStatus(userA)).email).toBe('one@acme.in');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'zoho_mail.disconnected', userId: userA, organizationId: orgA }));
    expect(JSON.stringify(audit.log.mock.calls)).not.toMatch(/RT-1|AT-1/);
  });

  it('disconnect still removes the mailbox when Zoho cannot be reached for the revocation', async () => {
    await connect(userA, orgA, 'https://accounts.zoho.in', 'one@acme.in', '1');
    http.post.mockImplementationOnce(() => { throw new Error('network down'); });
    await expect(service.disconnect(userA, orgA)).resolves.toEqual({ disconnected: true });
    expect(await connectionModel.countDocuments({ userId: userA })).toBe(0);
  });

  describe('access-token refresh', () => {
    const expire = (email: string, userId = userA) => connectionModel.updateOne({ userId, email }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    it('returns the stored token while it is valid, without calling Zoho', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      http.post.mockClear();
      const id = String((await connectionModel.findOne({ userId: userA }))!._id);
      expect(await service.accessTokenFor(id)).toBe('AT-1');
      expect(http.post).not.toHaveBeenCalled();
    });

    it('refreshes against the mailbox’s own regional accounts server and re-encrypts the new token', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      await expire('a@acme.in');
      http.post.mockClear();
      http.post.mockReturnValueOnce(of({ data: { access_token: 'AT-NEW', expires_in: 3600 } }));
      const row = (await connectionModel.findOne({ userId: userA }))!;
      expect(await service.accessTokenFor(String(row._id))).toBe('AT-NEW');
      expect(http.post.mock.calls[0][0]).toBe('https://accounts.zoho.in/oauth/v2/token');
      expect(http.post.mock.calls[0][1]).toContain('grant_type=refresh_token');
      expect(http.post.mock.calls[0][1]).toContain('refresh_token=RT-1');
      const raw = await connection.collection('zoho_mail_connections').findOne({ _id: row._id });
      expect(raw!.accessToken).not.toContain('AT-NEW');
      expect(encryption.decrypt(raw!.accessToken)).toBe('AT-NEW');
    });

    it('a revoked grant marks the mailbox needs_reauth and stops using it', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      await expire('a@acme.in');
      http.post.mockReturnValueOnce(of({ data: { error: 'invalid_code' } }));
      const id = String((await connectionModel.findOne({ userId: userA }))!._id);
      expect(await service.accessTokenFor(id)).toBeNull();
      expect((await connectionModel.findOne({ userId: userA }))!.status).toBe('needs_reauth');
      expect((await service.getStatus(userA))).toMatchObject({ connected: false, needsReauth: true });
      http.post.mockClear();
      expect(await service.accessTokenFor(id)).toBeNull();
      expect(http.post).not.toHaveBeenCalled();
    });

    it('reauthorizing a needs_reauth mailbox restores it without creating a duplicate', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      await connectionModel.updateOne({ userId: userA }, { $set: { status: 'needs_reauth', statusReason: 'invalid_code' } });
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      expect(await connectionModel.countDocuments({ userId: userA })).toBe(1);
      expect((await service.getStatus(userA)).connected).toBe(true);
    });

    it('a network failure does not disconnect the mailbox', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      await expire('a@acme.in');
      http.post.mockImplementationOnce(() => { throw new Error('ETIMEDOUT'); });
      const id = String((await connectionModel.findOne({ userId: userA }))!._id);
      expect(await service.accessTokenFor(id)).toBeNull();
      expect((await connectionModel.findOne({ userId: userA }))!.status).toBe('connected');
    });

    it('refuses a connection whose saved region was tampered with (token is never sent to another host)', async () => {
      await connect(userA, orgA, 'https://accounts.zoho.in', 'a@acme.in');
      await connectionModel.updateOne({ userId: userA }, { $set: { accountsBaseUrl: 'https://accounts.evil.com', expiresAt: new Date(Date.now() - 1000) } });
      http.post.mockClear();
      const id = String((await connectionModel.findOne({ userId: userA }))!._id);
      expect(await service.accessTokenFor(id)).toBeNull();
      expect(http.post).not.toHaveBeenCalled();
    });
  });

  it('indexes: unique per user+mailbox, and unique per organization+Zoho account', async () => {
    const indexes = await connectionModel.collection.indexes();
    const keys = indexes.map((i) => JSON.stringify(i.key));
    expect(keys).toContain(JSON.stringify({ userId: 1, email: 1 }));
    expect(keys).toContain(JSON.stringify({ organizationId: 1, zohoAccountId: 1 }));
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ userId: 1, email: 1 }))?.unique).toBe(true);
    const stateIndexes = await stateModel.collection.indexes();
    expect(stateIndexes.some((i) => i.expireAfterSeconds === 0)).toBe(true);
  });
});
