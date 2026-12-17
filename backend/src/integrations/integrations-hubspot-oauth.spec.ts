import { getConnectionToken, getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model } from 'mongoose';
import { of, throwError } from 'rxjs';
import { EncryptionService } from '../common/encryption/encryption.service';
import { IntegrationsService } from './integrations.service';
import { IntegrationCredential, IntegrationCredentialDocument, IntegrationCredentialSchema } from './schemas/integration-credential.schema';

// Real Mongo + real encryption, HTTP mocked (same split as integrations-oauth.spec.ts): what is
// actually persisted for a HubSpot connection and how it refreshes — per-organization app,
// encrypted client secret/access/refresh token, isolation between organizations.
const PREFIX = `jest-hubspot-${Date.now()}`;

describe('IntegrationsService — HubSpot OAuth storage and refresh', () => {
  let connection: Connection;
  let credentialModel: Model<IntegrationCredentialDocument>;
  let service: IntegrationsService;
  const http = { post: jest.fn() };
  const dataSources = { reconcile: jest.fn().mockResolvedValue(undefined) };
  let seq = 0;
  let org: string;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(uri), MongooseModule.forFeature([{ name: IntegrationCredential.name, schema: IntegrationCredentialSchema }])],
    }).compile();
    credentialModel = moduleRef.get(getModelToken(IntegrationCredential.name));
    connection = moduleRef.get(getConnectionToken());
    await credentialModel.init();
    const encryption = new EncryptionService({ get: () => `${PREFIX}-key-at-least-32-bytes-long!!` } as never);
    const config = { get: (key: string) => (key === 'pythonAgentUrl' ? 'http://localhost:8000' : undefined) } as never;
    service = new IntegrationsService(credentialModel, encryption, http as never, { sign: () => 'jwt' } as never, config, dataSources as never);
  });

  beforeEach(() => {
    seq += 1;
    org = `${PREFIX}-org-${seq}`;
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await credentialModel.deleteMany({ organizationId: { $regex: `^${PREFIX}` } });
    await connection.close();
  });

  const connectHubspot = (organizationId: string, expiresInSeconds: number) =>
    service.connectWithOAuth(
      organizationId,
      'hubspot',
      { accessToken: 'ACCESS-TOKEN-1', refreshToken: 'REFRESH-TOKEN-1', expiresInSeconds, oauthMeta: { hubId: '4242', hubDomain: 'acme.example' } },
      { skipSync: true },
    );

  it('hubspot allows the oauth2 connection (and still bearer for an existing private-app token)', async () => {
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid', clientSecret: 'csecret' });
    await expect(connectHubspot(org, 1800)).resolves.toEqual({ connected: true });
    await expect(service.connectWithAuth(`${org}-b`, 'hubspot', { authType: 'bearer', credentials: { bearerToken: 'pat-token' } } as never, { skipSync: true })).resolves.toMatchObject({
      connected: true,
    });
  });

  it('stores the client secret, access token and refresh token encrypted — never as plaintext in Mongo', async () => {
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'client-id-plain', clientSecret: 'CLIENT-SECRET-VALUE' });
    await connectHubspot(org, 1800);

    const raw = await connection.collection('integration_credentials').findOne({ organizationId: org, provider: 'hubspot' });
    const serialized = JSON.stringify(raw);
    expect(serialized).not.toContain('CLIENT-SECRET-VALUE');
    expect(serialized).not.toContain('ACCESS-TOKEN-1');
    expect(serialized).not.toContain('REFRESH-TOKEN-1');
    expect(raw).toMatchObject({ authType: 'oauth2', oauthClientId: 'client-id-plain', status: 'connected', oauthMeta: { hubId: '4242', hubDomain: 'acme.example' } });
    expect(raw!.oauthClientSecretEncrypted).toEqual(expect.any(String));
    expect(raw!.refreshTokenEncrypted).toEqual(expect.any(String));
    expect(raw!.credentialsEncrypted).toEqual(expect.any(String));
    // ...and round-trips through the server-side resolvers.
    expect(await service.resolveOAuthAppCredentials(org, 'hubspot')).toMatchObject({ clientId: 'client-id-plain', clientSecret: 'CLIENT-SECRET-VALUE' });
    expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBe('ACCESS-TOKEN-1');
  });

  it('the status endpoint never returns the secret, only a fixed mask', async () => {
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid', clientSecret: 'CLIENT-SECRET-VALUE' });
    const status = await service.getOAuthAppCredentialsStatus(org, 'hubspot');
    expect(status).toMatchObject({ configured: true, clientId: 'cid' });
    expect(JSON.stringify(status)).not.toContain('CLIENT-SECRET-VALUE');
  });

  it('keeps each organization\'s app and tokens isolated', async () => {
    const orgB = `${org}-B`;
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid-A', clientSecret: 'secret-A' });
    await service.saveOAuthAppCredentials(orgB, 'hubspot', { clientId: 'cid-B', clientSecret: 'secret-B' });
    await connectHubspot(org, 1800);
    expect(await service.resolveOAuthAppCredentials(org, 'hubspot')).toMatchObject({ clientId: 'cid-A', clientSecret: 'secret-A' });
    expect(await service.resolveOAuthAppCredentials(orgB, 'hubspot')).toMatchObject({ clientId: 'cid-B', clientSecret: 'secret-B' });
    expect((await service.resolveAuth(orgB, 'hubspot'))!.credentials.accessToken).toBeUndefined(); // B has an app but no tokens
    expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBe('ACCESS-TOKEN-1');
    await service.disconnect(org, 'hubspot');
    expect(await service.resolveOAuthAppCredentials(orgB, 'hubspot')).toMatchObject({ clientId: 'cid-B' });
  });

  it('an app saved before authorizing does not clear later tokens, and saving a new app does not disconnect', async () => {
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid-1', clientSecret: 'secret-1' });
    await connectHubspot(org, 1800);
    await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid-2', clientSecret: 'secret-2' });
    expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBe('ACCESS-TOKEN-1');
    expect(await service.resolveOAuthAppCredentials(org, 'hubspot')).toMatchObject({ clientId: 'cid-2' });
  });

  describe('automatic refresh', () => {
    it('does not call HubSpot while the access token is still valid', async () => {
      await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid', clientSecret: 'csecret' });
      await connectHubspot(org, 1800);
      const auth = await service.resolveAuth(org, 'hubspot');
      expect(auth!.credentials.accessToken).toBe('ACCESS-TOKEN-1');
      expect(http.post).not.toHaveBeenCalled();
    });

    it('refreshes an expired token with THIS organization\'s own app, stores the new one encrypted, and keeps the refresh token', async () => {
      await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid-own', clientSecret: 'secret-own' });
      await connectHubspot(org, -10);
      http.post.mockReturnValue(of({ data: { access_token: 'ACCESS-TOKEN-2', expires_in: 1800 } }));

      const auth = await service.resolveAuth(org, 'hubspot');

      expect(auth!.credentials.accessToken).toBe('ACCESS-TOKEN-2');
      const [url, body] = http.post.mock.calls[0];
      expect(url).toBe('https://api.hubapi.com/oauth/v1/token');
      expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
        grant_type: 'refresh_token',
        refresh_token: 'REFRESH-TOKEN-1',
        client_id: 'cid-own',
        client_secret: 'secret-own',
      });
      const raw = await connection.collection('integration_credentials').findOne({ organizationId: org, provider: 'hubspot' });
      expect(JSON.stringify(raw)).not.toContain('ACCESS-TOKEN-2');
      expect(raw!.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(raw!.oauthMeta).toMatchObject({ hubId: '4242' });
      // Next call uses the refreshed token without another HubSpot request.
      http.post.mockClear();
      expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBe('ACCESS-TOKEN-2');
      expect(http.post).not.toHaveBeenCalled();
    });

    it('marks the connection needs_reauth when HubSpot rejects the refresh, and stops retrying', async () => {
      await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid', clientSecret: 'csecret' });
      await connectHubspot(org, -10);
      http.post.mockReturnValue(throwError(() => new Error('invalid_grant')));
      expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBeUndefined();
      const raw = await connection.collection('integration_credentials').findOne({ organizationId: org, provider: 'hubspot' });
      expect(raw!.status).toBe('needs_reauth');
      http.post.mockClear();
      await service.resolveAuth(org, 'hubspot');
      expect(http.post).not.toHaveBeenCalled();
    });

    it('reconnecting after needs_reauth restores a connected state', async () => {
      await service.saveOAuthAppCredentials(org, 'hubspot', { clientId: 'cid', clientSecret: 'csecret' });
      await connectHubspot(org, -10);
      http.post.mockReturnValue(throwError(() => new Error('invalid_grant')));
      await service.resolveAuth(org, 'hubspot');
      await connectHubspot(org, 1800);
      const raw = await connection.collection('integration_credentials').findOne({ organizationId: org, provider: 'hubspot' });
      expect(raw!.status).toBe('connected');
      expect((await service.resolveAuth(org, 'hubspot'))!.credentials.accessToken).toBe('ACCESS-TOKEN-1');
    });
  });
});
