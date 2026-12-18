import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { MetaConnectionsService } from './meta-connections.service';
import { MetaPlatformCallbacksService } from './meta-platform-callbacks.service';
import { MetaWhatsappService } from './meta-whatsapp.service';
import { MetaController, MetaPlatformCallbacksController } from './meta.controller';

/** Real HTTP through Nest's router: proves the routes exist at the exact paths Meta will call and how they behave. */
describe('Meta public routes (real HTTP)', () => {
  let app: INestApplication;
  let base: string;
  const callbacks = {
    deauthorize: jest.fn(async (sr: unknown) => {
      if (sr !== 'good') throw new UnauthorizedException('Invalid signed request.');
      return { received: true };
    }),
    requestDeletion: jest.fn(async () => ({ url: 'https://api.example.test/api/meta/data-deletion/status?code=abc', confirmation_code: 'abc' })),
    deletionStatus: jest.fn(async (code?: string) => ({ confirmationCode: code, status: 'completed' })),
  };
  const connections = {
    handleCallback: jest.fn(async (code: string) => {
      if (code === 'boom') throw new Error('exchange failed');
      return { productKey: 'whatsapp', organizationId: 'org-1' };
    }),
  };
  const settings: Record<string, string> = {};

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [MetaController, MetaPlatformCallbacksController],
      providers: [
        { provide: MetaPlatformCallbacksService, useValue: callbacks },
        { provide: MetaConnectionsService, useValue: connections },
        { provide: MetaWhatsappService, useValue: {} },
        { provide: ConfigService, useValue: { get: (k: string) => settings[k] } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(settings, { 'mail.appUrl': 'https://app.example.test', corsOrigin: 'https://app.example.test,https://other.example.test', nodeEnv: 'production' });
  });

  const post = (path: string, body: string, type: string) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': type }, body });

  it('POST /meta/deauthorize accepts Meta’s form-encoded signed_request', async () => {
    const res = await post('/meta/deauthorize', 'signed_request=good', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(callbacks.deauthorize).toHaveBeenCalledWith('good');
  });

  it('POST /meta/deauthorize returns 401 for a bad signature and 400 when extra fields (e.g. an organizationId) are sent', async () => {
    expect((await post('/meta/deauthorize', 'signed_request=bad', 'application/x-www-form-urlencoded')).status).toBe(401);
    const res = await post('/meta/deauthorize', JSON.stringify({ signed_request: 'good', organizationId: 'org-2' }), 'application/json');
    expect(res.status).toBe(400);
    expect(callbacks.deauthorize).toHaveBeenCalledTimes(1);
  });

  it('POST /meta/data-deletion returns {url, confirmation_code}; a missing body is a 400', async () => {
    const res = await post('/meta/data-deletion', 'signed_request=good', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: expect.stringContaining('/meta/data-deletion/status?code='), confirmation_code: 'abc' });
    expect((await post('/meta/data-deletion', '', 'application/x-www-form-urlencoded')).status).toBe(400);
  });

  it('GET /meta/data-deletion/status?code= is public and reaches the status lookup', async () => {
    const res = await fetch(`${base}/meta/data-deletion/status?code=abc`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'completed' });
    expect(callbacks.deletionStatus).toHaveBeenCalledWith('abc');
  });

  describe('GET /meta/callback', () => {
    const go = (qs: string) => fetch(`${base}/meta/callback?${qs}`, { redirect: 'manual' });

    it('redirects to the validated app URL on success — not to the raw, comma-separated CORS_ORIGIN', async () => {
      const res = await go('code=abc123&state=s');
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://app.example.test/settings/integrations?meta=connected&product=whatsapp');
    });

    it('uses the first valid CORS origin when APP_URL is empty', async () => {
      Object.assign(settings, { 'mail.appUrl': '', corsOrigin: 'https://a.example.test,https://b.example.test' });
      expect((await go('code=abc123&state=s')).headers.get('location')).toBe('https://a.example.test/settings/integrations?meta=connected&product=whatsapp');
    });

    it('keeps the denied and error outcomes', async () => {
      expect((await go('error=access_denied')).headers.get('location')).toBe('https://app.example.test/settings/integrations?meta=denied');
      expect((await go('error=server_error')).headers.get('location')).toBe('https://app.example.test/settings/integrations?meta=error');
      expect((await go('code=abc123')).headers.get('location')).toBe('https://app.example.test/settings/integrations?meta=error');
      expect((await go('code=boom&state=s')).headers.get('location')).toBe('https://app.example.test/settings/integrations?meta=error');
    });
  });
});
