import { BadRequestException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AdminIntegrationsController } from './admin-integrations.controller';
import { SaveZohoMailAppCredentialsDto } from './dto/save-zoho-mail-app-credentials.dto';

describe('Admin Zoho Mail app credentials (POST/GET /integrations/admin/zoho/app-credentials)', () => {
  const saved: { clientId?: string; clientSecret?: string; meta?: Record<string, string> } = {};
  const integrations = {
    resolveOAuthAppCredentials: jest.fn(async () => (saved.clientId ? { clientId: saved.clientId, clientSecret: saved.clientSecret!, meta: saved.meta } : null)),
    saveOAuthAppCredentials: jest.fn(async (_org: string, _provider: string, app: { clientId: string; clientSecret: string; meta?: Record<string, string> }) => {
      Object.assign(saved, app);
    }),
    getOAuthAppCredentialsStatus: jest.fn(async () => (saved.clientId ? { configured: true, clientId: saved.clientId, clientSecretMasked: '••••••••••••', meta: saved.meta } : { configured: false })),
    updateOAuthAppMeta: jest.fn(async (_o: string, _p: string, meta: Record<string, string>) => {
      if (!saved.clientId) return false;
      saved.meta = { ...saved.meta, ...meta };
      return true;
    }),
  };
  const controller = new AdminIntegrationsController(integrations as never, { get: () => '' } as never);

  beforeEach(() => {
    for (const k of Object.keys(saved)) delete (saved as Record<string, unknown>)[k];
    jest.clearAllMocks();
  });

  it('is on the platform-admin-only controller (AdminJwtAuthGuard), under the fixed platform scope', () => {
    const guards = Reflect.getMetadata('__guards__', AdminIntegrationsController) as { name: string }[];
    expect(guards.map((g) => g.name)).toContain('AdminJwtAuthGuard');
    expect(Reflect.getMetadata('path', AdminIntegrationsController)).toBe('integrations/admin');
    expect(Reflect.getMetadata('path', AdminIntegrationsController.prototype.saveZohoMailAppCredentials)).toBe('zoho/app-credentials');
    expect(Reflect.getMetadata('path', AdminIntegrationsController.prototype.getZohoMailAppCredentialsStatus)).toBe('zoho/app-credentials');
  });

  it('saves Client ID + Secret under platform/zoho_mail with region and enabled, and never returns the secret', async () => {
    const status = await controller.saveZohoMailAppCredentials({ clientId: ' 1000.ABCDEFGH ', clientSecret: ' super-secret-value ', region: 'in', redirectUri: 'https://api.haive.test/integrations/zoho/callback' });
    expect(integrations.saveOAuthAppCredentials).toHaveBeenCalledWith('platform', 'zoho_mail', {
      clientId: '1000.ABCDEFGH',
      clientSecret: 'super-secret-value',
      meta: { region: 'in', enabled: 'true', redirectUri: 'https://api.haive.test/integrations/zoho/callback' },
    });
    expect(status).toMatchObject({ configured: true, clientId: '1000.ABCDEFGH', region: 'in', enabled: true, clientSecretMasked: '••••••••••••' });
    expect(JSON.stringify(status)).not.toContain('super-secret-value');
    expect((status as { regions: { key: string }[] }).regions.map((r) => r.key)).toEqual(expect.arrayContaining(['us', 'in', 'eu']));
    expect(new Set((status as { regions: { key: string }[] }).regions.map((r) => r.key)).size).toBe((status as { regions: unknown[] }).regions.length);
  });

  it('requires a secret the first time, but a later save may omit it to change region/enabled without re-entering it', async () => {
    await expect(controller.saveZohoMailAppCredentials({ clientId: '1000.ABCDEFGH' } as never)).rejects.toBeInstanceOf(BadRequestException);
    await controller.saveZohoMailAppCredentials({ clientId: '1000.ABCDEFGH', clientSecret: 'super-secret-value', region: 'us' });
    const status = await controller.saveZohoMailAppCredentials({ clientId: '1000.ABCDEFGH', region: 'eu', enabled: false });
    expect(saved.clientSecret).toBe('super-secret-value');
    expect(status).toMatchObject({ region: 'eu', enabled: false });
  });

  it('enable / disable the provider without touching the credentials', async () => {
    await expect(controller.setZohoMailEnabled({ enabled: true })).rejects.toBeInstanceOf(BadRequestException);
    await controller.saveZohoMailAppCredentials({ clientId: '1000.ABCDEFGH', clientSecret: 'super-secret-value' });
    expect(await controller.setZohoMailEnabled({ enabled: false })).toMatchObject({ configured: true, enabled: false });
    expect(saved.clientSecret).toBe('super-secret-value');
    expect(await controller.setZohoMailEnabled({ enabled: true })).toMatchObject({ enabled: true });
  });

  it('reports not configured / disabled when nothing is saved (no .env fallback)', async () => {
    expect(await controller.getZohoMailAppCredentialsStatus()).toMatchObject({ configured: false, enabled: false });
  });

  it('validates input: short ids, unknown regions and non-URL redirects are refused', async () => {
    const bad = plainToInstance(SaveZohoMailAppCredentialsDto, { clientId: 'x', clientSecret: 'y', region: 'mars', redirectUri: 'nope' });
    const errors = (await validate(bad)).map((e) => e.property).sort();
    expect(errors).toEqual(['clientId', 'clientSecret', 'redirectUri', 'region']);
    expect(await validate(plainToInstance(SaveZohoMailAppCredentialsDto, { clientId: '1000.ABCDEFGH', clientSecret: 'super-secret-value', region: 'in' }))).toHaveLength(0);
  });
});
