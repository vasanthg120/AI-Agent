import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { IntegrationsController } from '../integrations/integrations.controller';
import { IntegrationsService } from '../integrations/integrations.service';
import { ZohoMailController } from './zoho-mail.controller';
import { ZohoMailService } from './zoho-mail.service';

// Real HTTP routing with BOTH controllers registered — IntegrationsController first, the worst case for
// `integrations/:provider/status` shadowing — and the services mocked.
describe('ZohoMailController (routing, auth, callback redirects)', () => {
  let app: INestApplication;
  let base: string;
  let currentUser: { sub: string; organizationId: string } | null;
  const zoho = {
    isAppAvailable: jest.fn().mockResolvedValue(true),
    buildAuthorizeUrl: jest.fn().mockResolvedValue('https://accounts.zoho.in/oauth/v2/auth?x=1'),
    handleCallback: jest.fn(),
    getStatus: jest.fn().mockResolvedValue({ connected: true, email: 'a@acme.in' }),
    listAccounts: jest.fn().mockResolvedValue([{ email: 'a@acme.in' }]),
    setActive: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue({ disconnected: true }),
  };
  const crm = { status: jest.fn().mockResolvedValue({ connected: false, crm: true }) };
  const guard: CanActivate = {
    canActivate(ctx: ExecutionContext) {
      const req = ctx.switchToHttp().getRequest();
      if (!currentUser) return false;
      req.user = currentUser;
      return true;
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [IntegrationsController, ZohoMailController],
      providers: [
        { provide: ZohoMailService, useValue: zoho },
        { provide: IntegrationsService, useValue: crm },
        { provide: ConfigService, useValue: { get: (k: string) => (k === 'corsOrigin' ? 'https://app.haive.test' : undefined) } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(guard)
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    currentUser = { sub: 'user-1', organizationId: 'org-1' };
    jest.clearAllMocks();
    zoho.buildAuthorizeUrl.mockResolvedValue('https://accounts.zoho.in/oauth/v2/auth?x=1');
    zoho.getStatus.mockResolvedValue({ connected: true, email: 'a@acme.in' });
    zoho.disconnect.mockResolvedValue({ disconnected: true });
    crm.status.mockResolvedValue({ connected: false, crm: true });
  });

  const call = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...init });

  it('GET /integrations/zoho/connect starts the flow for the signed-in user and organization (from the token)', async () => {
    const res = await call('/integrations/zoho/connect');
    expect(await res.json()).toEqual({ url: 'https://accounts.zoho.in/oauth/v2/auth?x=1' });
    expect(zoho.buildAuthorizeUrl).toHaveBeenCalledWith('user-1', 'org-1');
  });

  it('Zoho Mail status is served at /integrations/zoho/mail/status and does NOT shadow the Zoho CRM status route', async () => {
    expect((await (await call('/integrations/zoho/mail/status')).json()).email).toBe('a@acme.in');
    expect(zoho.getStatus).toHaveBeenCalledWith('user-1');
    // The CRM credential route still answers exactly as before.
    expect(crm.status).not.toHaveBeenCalled();
    await call('/integrations/zoho/status');
    expect(crm.status).toHaveBeenCalledWith('org-1', 'zoho');
  });

  it('every authenticated route refuses an anonymous caller', async () => {
    currentUser = null;
    for (const [method, path] of [['GET', '/integrations/zoho/connect'], ['GET', '/integrations/zoho/mail/status'], ['GET', '/integrations/zoho/accounts'], ['POST', '/integrations/zoho/disconnect'], ['POST', '/integrations/zoho/accounts/a%40acme.in/activate']] as const) {
      expect((await call(path, { method })).status).toBe(403);
    }
    expect(zoho.disconnect).not.toHaveBeenCalled();
  });

  it('disconnect is scoped to the caller: the user id comes from the token, never the body', async () => {
    const res = await call('/integrations/zoho/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'A@Acme.in', userId: 'someone-else' }) });
    expect(res.status).toBe(201);
    expect(zoho.disconnect).toHaveBeenCalledWith('user-1', 'org-1', 'a@acme.in');
    expect((await call('/integrations/zoho/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'not-an-email' }) })).status).toBe(201);
  });

  it('callback: success redirects to the integrations page; the accounts-server Zoho sent is passed on for validation', async () => {
    zoho.handleCallback.mockResolvedValue({ email: 'a@acme.in' });
    const res = await call('/integrations/zoho/callback?code=C&state=S&accounts-server=https%3A%2F%2Faccounts.zoho.in');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://app.haive.test/integrations?zoho=connected');
    expect(zoho.handleCallback).toHaveBeenCalledWith('C', 'S', 'https://accounts.zoho.in');
  });

  it('callback: user denial, missing params, duplicate mailbox and failures all redirect with a safe status and no detail', async () => {
    let res = await call('/integrations/zoho/callback?error=access_denied&state=S');
    expect(res.headers.get('location')).toBe('https://app.haive.test/integrations?zoho=denied');
    res = await call('/integrations/zoho/callback');
    expect(res.headers.get('location')).toBe('https://app.haive.test/integrations?zoho=error');
    zoho.handleCallback.mockRejectedValueOnce(new Error('That Zoho mailbox is already connected by another user in your organization.'));
    res = await call('/integrations/zoho/callback?code=C&state=S');
    expect(res.headers.get('location')).toBe('https://app.haive.test/integrations?zoho=duplicate');
    zoho.handleCallback.mockRejectedValueOnce(new Error('secret-ish detail client_secret=abc'));
    res = await call('/integrations/zoho/callback?code=C&state=S');
    expect(res.headers.get('location')).toBe('https://app.haive.test/integrations?zoho=error');
    expect(res.headers.get('location')).not.toMatch(/secret/);
  });

  it('the callback needs no login (Zoho redirects the browser) — the single-use state is what authenticates it', async () => {
    currentUser = null;
    zoho.handleCallback.mockResolvedValue({ email: 'a@acme.in' });
    expect((await call('/integrations/zoho/callback?code=C&state=S')).status).toBe(302);
  });
});
