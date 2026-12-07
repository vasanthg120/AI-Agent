import { BadRequestException } from '@nestjs/common';
import { of } from 'rxjs';
import { EncryptionService } from '../common/encryption/encryption.service';
import { OutlookService } from './outlook.service';

// The Microsoft app (Client ID/Secret) comes only from what a HaiVE admin saved
// (POST /integrations/admin/outlook/app-credentials) — never from env vars —
// and a secret Value saved in the Client ID field is refused with a clear error
// instead of sending Microsoft an AADSTS700016 "application not found" request.
const CLIENT_ID = '00000000-1111-2222-3333-444444444444';

describe('OutlookService — Microsoft app credentials from the database', () => {
  let http: { post: jest.Mock; get: jest.Mock };
  let saved: { clientId: string; clientSecret: string; meta?: Record<string, string> } | null;

  const buildOutlookService = (env: Record<string, string> = {}) => {
    const values: Record<string, string | undefined> = {
      'integrations.msGraph.redirectUri': 'https://app.example.com/outlook/callback',
      'integrations.msGraph.adminConsentRedirectUri': 'https://app.example.com/outlook/admin-consent-callback',
      ...env,
    };
    const config = { get: (key: string) => values[key] };
    const integrations = { resolveOAuthAppCredentials: jest.fn(async () => saved) };
    const connectionModel = {
      updateMany: jest.fn().mockResolvedValue({}),
      findOneAndUpdate: jest.fn().mockResolvedValue({}),
    };
    return new OutlookService(
      config as never,
      http as never,
      new EncryptionService({ get: () => 'jest-outlook-key-at-least-32-bytes-long!!' } as never),
      { findAll: async () => [] } as never,
      integrations as never,
      connectionModel as never,
      null as never,
    );
  };

  beforeEach(() => {
    http = { post: jest.fn(), get: jest.fn() };
    saved = { clientId: CLIENT_ID, clientSecret: 'db-client-secret' };
  });

  it('uses the saved Client ID and ignores env values', async () => {
    const service = buildOutlookService({ 'integrations.msGraph.clientId': 'env-client-id' });
    const url = new URL(await service.buildAuthorizeUrl('state-123'));
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/outlook/callback');
    expect(url.toString()).not.toContain('db-client-secret');
  });

  it('uses a redirect URI saved with the app over the default', async () => {
    saved = { ...saved!, meta: { redirectUri: 'https://haive.example.com/api/outlook/callback' } };
    const url = new URL(await buildOutlookService().buildAuthorizeUrl('s'));
    expect(url.searchParams.get('redirect_uri')).toBe('https://haive.example.com/api/outlook/callback');
  });

  it('throws OUTLOOK_APP_CREDENTIALS_REQUIRED when nothing is saved, even if env vars are set', async () => {
    saved = null;
    const service = buildOutlookService({ 'integrations.msGraph.clientId': CLIENT_ID, 'integrations.msGraph.clientSecret': 'x' });
    const error = await service.buildAuthorizeUrl('state-123').catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.response).toMatchObject({ code: 'OUTLOOK_APP_CREDENTIALS_REQUIRED' });
  });

  it('refuses a saved Client ID that is really a client secret value (AADSTS700016)', async () => {
    saved = { clientId: 'abcD~fakeSecretValueNotAGuid~x', clientSecret: 'whatever' };
    const error = await buildOutlookService().buildAuthorizeUrl('s').catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.response).toMatchObject({ code: 'OUTLOOK_APP_CLIENT_ID_INVALID' });
  });

  it('the token exchange sends the saved client secret to Microsoft', async () => {
    const service = buildOutlookService({ 'integrations.msGraph.clientSecret': 'env-client-secret' });
    http.post.mockReturnValueOnce(of({ data: { access_token: 'a.e30.c', refresh_token: 'rt', expires_in: 3600, scope: 'Mail.Read' } }));
    http.get.mockReturnValueOnce(of({ data: { mail: 'someone@example.com' } }));

    await service.handleCallback('auth-code', 'user-1', undefined);

    const [endpoint, sentBody] = http.post.mock.calls[0];
    expect(endpoint).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token');
    expect(String(sentBody)).toContain('client_secret=db-client-secret');
    expect(String(sentBody)).toContain(`client_id=${CLIENT_ID}`);
    expect(String(sentBody)).not.toContain('env-client-secret');
  });
});
