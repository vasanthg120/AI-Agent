import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { of, throwError } from 'rxjs';
import { HUBSPOT_OPTIONAL_SCOPES, HUBSPOT_REQUIRED_SCOPES } from './hubspot.constants';
import { HubspotService } from './hubspot.service';

// Unit-level, no Mongo: persistence/encryption/refresh are IntegrationsService's job (covered
// against real Mongo in integrations-hubspot-oauth.spec.ts). This covers what HubspotService
// itself owns: the generated authorize URL, state binding (organization + user), single-use
// nonce, the callback's token/account handling, rollback, disconnect-keeps-app, and that the
// status never exposes a secret.
describe('HubspotService', () => {
  const jwt = new JwtService({ secret: 'test-secret' });
  const REDIRECT = 'https://api.example.test/hubspot/callback';
  const config = { get: (key: string) => (key === 'integrations.hubspot.redirectUri' ? REDIRECT : undefined) } as never;

  // A tiny in-memory stand-in for the one collection the service reads/writes directly.
  function makeFakeConnection() {
    const rows: Record<string, any>[] = [];
    const credentials = {
      findOneAndUpdate: jest.fn(async (filter: Record<string, any>, update: Record<string, any>) => {
        const row = rows.find((r) => r.organizationId === filter.organizationId && r.provider === filter.provider && r.oauthMeta?.pendingNonce === filter['oauthMeta.pendingNonce']);
        if (!row) return null;
        if (update.$unset) delete row.oauthMeta.pendingNonce;
        return row;
      }),
      findOne: jest.fn(async (filter: Record<string, any>) => rows.find((r) => r.organizationId === filter.organizationId && r.provider === filter.provider) ?? null),
    };
    const others = { findOne: jest.fn().mockResolvedValue(null), deleteMany: jest.fn().mockResolvedValue({}) };
    const connection = { collection: (name: string) => (name === 'integration_credentials' ? credentials : others) };
    return { connection, rows, others };
  }

  function makeService(opts: { app?: { clientId: string; clientSecret: string } | null } = {}) {
    const fake = makeFakeConnection();
    const app = opts.app === undefined ? { clientId: 'client-id-123', clientSecret: 'client-secret-456' } : opts.app;
    const http = { post: jest.fn(), get: jest.fn() };
    const integrations = {
      connectWithOAuth: jest.fn().mockResolvedValue({ connected: true }),
      disconnect: jest.fn().mockResolvedValue(undefined),
      saveOAuthAppCredentials: jest.fn().mockResolvedValue(undefined),
      resolveOAuthAppCredentials: jest.fn().mockResolvedValue(app),
      // Mirrors IntegrationsService.mergeOAuthMeta's narrow $set into the saved row.
      mergeOAuthMeta: jest.fn(async (organizationId: string, provider: string, patch: Record<string, string>) => {
        let row = fake.rows.find((r) => r.organizationId === organizationId && r.provider === provider);
        if (!row) {
          row = { organizationId, provider, oauthMeta: {} };
          fake.rows.push(row);
        }
        row.oauthMeta = { ...(row.oauthMeta ?? {}), ...patch };
      }),
    };
    const crmIntegrations = { rediscover: jest.fn().mockResolvedValue({ status: 'ok', modules: {} }) };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new HubspotService(config, http as never, jwt, integrations as never, crmIntegrations as never, audit as never, fake.connection as never);
    return { service, http, integrations, crmIntegrations, audit, fake };
  }

  const tokenResponse = { data: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1800 } };
  const tokenInfo = { data: { hub_id: 4242, hub_domain: 'acme.example', user: 'owner@acme.example', scopes: ['crm.objects.deals.read'] } };

  function stateOf(url: string) {
    return new URL(url).searchParams.get('state')!;
  }

  describe('saveAppCredentials', () => {
    it('stores the trimmed pair for the caller\'s own organization and audits it without the secret', async () => {
      const { service, integrations, audit } = makeService();
      await expect(service.saveAppCredentials('org-1', 'user-1', '  my-client-id  ', '  my-client-secret ')).resolves.toEqual({ configured: true });
      expect(integrations.saveOAuthAppCredentials).toHaveBeenCalledWith('org-1', 'hubspot', { clientId: 'my-client-id', clientSecret: 'my-client-secret' });
      const logged = JSON.stringify(audit.log.mock.calls);
      expect(logged).toContain('hubspot.app_credentials_saved');
      expect(logged).not.toContain('my-client-secret');
    });

    it.each([
      ['', 'secret-value-1'],
      ['client-id-1', ''],
      ['client id with spaces', 'secret-value-1'],
      ['client-id-1', 'https://app.hubspot.com'],
      ['same-value-1', 'same-value-1'],
    ])('rejects an unusable pair (%j, %j) without saving', async (id, secret) => {
      const { service, integrations } = makeService();
      await expect(service.saveAppCredentials('org-1', 'user-1', id, secret)).rejects.toBeInstanceOf(BadRequestException);
      expect(integrations.saveOAuthAppCredentials).not.toHaveBeenCalled();
    });
  });

  describe('buildAuthorizeUrl', () => {
    it('is generated entirely server-side: the org\'s client id, the configured redirect URI and the central scopes', async () => {
      const { service, integrations } = makeService();
      const url = new URL(await service.buildAuthorizeUrl('org-1', 'user-1'));
      expect(url.origin + url.pathname).toBe('https://app.hubspot.com/oauth/authorize');
      expect(url.searchParams.get('client_id')).toBe('client-id-123');
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
      expect(url.searchParams.get('scope')).toBe(HUBSPOT_REQUIRED_SCOPES.join(' '));
      expect(url.searchParams.get('optional_scope')).toBe(HUBSPOT_OPTIONAL_SCOPES.join(' '));
      expect(integrations.resolveOAuthAppCredentials).toHaveBeenCalledWith('org-1', 'hubspot');
    });

    it('binds the signed state to the organization and the initiating user, and never leaks the secret', async () => {
      const { service } = makeService();
      const url = await service.buildAuthorizeUrl('org-1', 'user-9');
      expect(url).not.toContain('client-secret-456');
      const payload = jwt.verify<Record<string, string>>(stateOf(url));
      expect(payload).toMatchObject({ organizationId: 'org-1', userId: 'user-9', purpose: 'hubspot-oauth' });
      expect(payload.nonce).toMatch(/^[0-9a-f]{32}$/);
    });

    it('asks for the app credentials first when the organization has none (no platform fallback)', async () => {
      const { service } = makeService({ app: null });
      await expect(service.buildAuthorizeUrl('org-1', 'user-1')).rejects.toMatchObject({ response: { code: 'HUBSPOT_APP_CREDENTIALS_REQUIRED' } });
    });

    it('refuses to start when the server has no callback address configured', async () => {
      const { integrations } = makeService();
      const fake = makeFakeConnection();
      const service = new HubspotService(
        { get: () => undefined } as never,
        { post: jest.fn(), get: jest.fn() } as never,
        jwt,
        integrations as never,
        {} as never,
        { log: jest.fn() } as never,
        fake.connection as never,
      );
      await expect(service.buildAuthorizeUrl('org-1', 'user-1')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('handleCallback', () => {
    it('rejects an invalid or expired state before touching HubSpot', async () => {
      const { service, http } = makeService();
      await expect(service.handleCallback('code', 'not-a-jwt')).rejects.toBeInstanceOf(UnauthorizedException);
      const expired = jwt.sign({ organizationId: 'org-1', userId: 'u', purpose: 'hubspot-oauth', nonce: 'n' }, { expiresIn: '-1s' });
      await expect(service.handleCallback('code', expired)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(http.post).not.toHaveBeenCalled();
    });

    it('rejects a state signed for a different purpose or missing the user', async () => {
      const { service, http } = makeService();
      await expect(service.handleCallback('code', jwt.sign({ organizationId: 'org-1', userId: 'u', purpose: 'zoho-oauth', nonce: 'n' }))).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(service.handleCallback('code', jwt.sign({ organizationId: 'org-1', purpose: 'hubspot-oauth', nonce: 'n' }))).rejects.toBeInstanceOf(UnauthorizedException);
      expect(http.post).not.toHaveBeenCalled();
    });

    it('rejects a validly signed state whose nonce was never issued (forged/replayed)', async () => {
      const { service, http, audit } = makeService();
      const state = jwt.sign({ organizationId: 'org-1', userId: 'user-1', purpose: 'hubspot-oauth', nonce: 'forged' });
      await expect(service.handleCallback('code', state)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(http.post).not.toHaveBeenCalled();
      expect(JSON.stringify(audit.log.mock.calls)).toContain('hubspot.callback_rejected');
    });

    it('on success: exchanges the code with the org\'s own app + generated redirect, stores tokens and account details, audits it', async () => {
      const { service, http, integrations, crmIntegrations, audit } = makeService();
      http.post.mockReturnValue(of(tokenResponse));
      http.get.mockReturnValue(of(tokenInfo));
      const state = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));

      await expect(service.handleCallback('the-code', state)).resolves.toEqual({ organizationId: 'org-1', userId: 'user-1' });

      const [tokenUrl, body] = http.post.mock.calls[0];
      expect(tokenUrl).toBe('https://api.hubapi.com/oauth/v1/token');
      const form = new URLSearchParams(body);
      expect(Object.fromEntries(form)).toEqual({
        grant_type: 'authorization_code',
        client_id: 'client-id-123',
        client_secret: 'client-secret-456',
        redirect_uri: REDIRECT,
        code: 'the-code',
      });
      expect(integrations.connectWithOAuth).toHaveBeenCalledWith(
        'org-1',
        'hubspot',
        expect.objectContaining({
          accessToken: 'at-1',
          refreshToken: 'rt-1',
          expiresInSeconds: 1800,
          oauthMeta: expect.objectContaining({ hubId: '4242', hubDomain: 'acme.example', userEmail: 'owner@acme.example', connectedBy: 'user-1' }),
        }),
        { skipSync: true },
      );
      expect(crmIntegrations.rediscover).toHaveBeenCalledWith('org-1', 'hubspot');
      const logged = JSON.stringify(audit.log.mock.calls);
      expect(logged).toContain('hubspot.connected');
      expect(logged).not.toContain('at-1');
      expect(logged).not.toContain('rt-1');
    });

    it('a state can be used only once (replay is refused)', async () => {
      const { service, http } = makeService();
      http.post.mockReturnValue(of(tokenResponse));
      http.get.mockReturnValue(of(tokenInfo));
      const state = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));
      await service.handleCallback('code', state);
      await expect(service.handleCallback('code', state)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('a state minted for one organization cannot connect another (the org comes only from the signed state)', async () => {
      const { service, http, integrations } = makeService();
      http.post.mockReturnValue(of(tokenResponse));
      http.get.mockReturnValue(of(tokenInfo));
      await service.buildAuthorizeUrl('org-OTHER', 'user-2');
      const stateForOrg1 = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));
      await service.handleCallback('code', stateForOrg1);
      expect(integrations.connectWithOAuth.mock.calls.map((c) => c[0])).toEqual(['org-1']);
    });

    it('still connects when HubSpot\'s account-details call fails (display data only)', async () => {
      const { service, http, integrations } = makeService();
      http.post.mockReturnValue(of(tokenResponse));
      http.get.mockReturnValue(throwError(() => new Error('boom')));
      const state = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));
      await service.handleCallback('code', state);
      expect(integrations.connectWithOAuth).toHaveBeenCalledTimes(1);
    });

    it('stores nothing when HubSpot does not return a token pair', async () => {
      const { service, http, integrations } = makeService();
      http.post.mockReturnValue(of({ data: { access_token: 'at-only' } }));
      const state = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));
      await expect(service.handleCallback('code', state)).rejects.toThrow();
      expect(integrations.connectWithOAuth).not.toHaveBeenCalled();
    });

    it('rolls back (tokens removed, the org\'s app kept) when the post-connect read fails', async () => {
      const { service, http, integrations, crmIntegrations } = makeService();
      http.post.mockReturnValue(of(tokenResponse));
      http.get.mockReturnValue(of(tokenInfo));
      crmIntegrations.rediscover.mockResolvedValue({ status: 'error', message: 'no scopes' });
      const state = stateOf(await service.buildAuthorizeUrl('org-1', 'user-1'));
      await expect(service.handleCallback('code', state)).rejects.toThrow('no scopes');
      expect(integrations.disconnect).toHaveBeenCalledWith('org-1', 'hubspot');
      expect(integrations.saveOAuthAppCredentials).toHaveBeenCalledWith('org-1', 'hubspot', { clientId: 'client-id-123', clientSecret: 'client-secret-456' });
    });
  });

  describe('disconnect / removeApp', () => {
    it('disconnect removes the connection and synced data but keeps the org\'s app for a one-click reconnect', async () => {
      const { service, integrations, fake, audit } = makeService();
      await service.disconnect('org-1', 'user-1');
      expect(integrations.disconnect).toHaveBeenCalledWith('org-1', 'hubspot');
      expect(integrations.saveOAuthAppCredentials).toHaveBeenCalledWith('org-1', 'hubspot', { clientId: 'client-id-123', clientSecret: 'client-secret-456' });
      expect(fake.others.deleteMany).toHaveBeenCalledWith({ organizationId: 'org-1' });
      expect(JSON.stringify(audit.log.mock.calls)).toContain('hubspot.disconnected');
    });

    it('removeApp forgets the credentials as well', async () => {
      const { service, integrations } = makeService();
      await service.removeApp('org-1', 'user-1');
      expect(integrations.disconnect).toHaveBeenCalledWith('org-1', 'hubspot');
      expect(integrations.saveOAuthAppCredentials).not.toHaveBeenCalled();
    });
  });

  describe('getStatus', () => {
    it('reports connected + account details, and never includes a secret', async () => {
      const { service, fake } = makeService();
      fake.rows.push({
        organizationId: 'org-1',
        provider: 'hubspot',
        authType: 'oauth2',
        oauthClientId: 'client-id-123',
        oauthClientSecretEncrypted: 'ENCRYPTED',
        oauthMeta: { hubId: '4242', hubDomain: 'acme.example', userEmail: 'owner@acme.example', scopes: 'a b' },
      });
      const status = await service.getStatus('org-1');
      expect(status).toMatchObject({
        configured: true,
        clientId: 'client-id-123',
        connected: true,
        needsReauth: false,
        connectionType: 'oauth',
        account: { hubId: '4242', hubDomain: 'acme.example', scopes: ['a', 'b'] },
        redirectUri: REDIRECT,
      });
      expect(JSON.stringify(status)).not.toContain('ENCRYPTED');
      expect(JSON.stringify(status)).not.toContain('client-secret-456');
    });

    it('an app saved but not yet authorized is "configured", not "connected"', async () => {
      const { service, fake } = makeService();
      fake.rows.push({ organizationId: 'org-1', provider: 'hubspot', oauthClientId: 'client-id-123', oauthClientSecretEncrypted: 'E' });
      expect(await service.getStatus('org-1')).toMatchObject({ configured: true, connected: false });
    });

    it('flags needsReauth, and another organization sees nothing', async () => {
      const { service, fake } = makeService();
      fake.rows.push({ organizationId: 'org-1', provider: 'hubspot', authType: 'oauth2', status: 'needs_reauth', oauthMeta: {} });
      expect(await service.getStatus('org-1')).toMatchObject({ connected: true, needsReauth: true });
      expect(await service.getStatus('org-2')).toMatchObject({ configured: false, connected: false, needsReauth: false });
    });
  });
});
