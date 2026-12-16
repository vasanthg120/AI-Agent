import { beforeEach, describe, expect, it, vi } from 'vitest';

const axios = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), put: vi.fn() }));
vi.mock('@/api/axiosClient', () => ({ axiosClient: axios }));
const adminAxios = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/api/adminAxiosClient', () => ({ adminAxiosClient: adminAxios }));

import { adminIntegrationsService } from './adminIntegrationsService';
import { integrationsService } from './integrationsService';

beforeEach(() => vi.clearAllMocks());

describe('Zoho Mail API service calls', () => {
  it('connect returns only the Zoho authorize URL (no tokens ever reach the browser)', async () => {
    axios.get.mockResolvedValue({ data: { url: 'https://accounts.zoho.in/oauth/v2/auth?state=abc' } });
    expect(await integrationsService.getZohoMailConnectUrl()).toBe('https://accounts.zoho.in/oauth/v2/auth?state=abc');
    expect(axios.get).toHaveBeenCalledWith('/integrations/zoho/connect');
  });

  it('lists, activates and disconnects the user’s own mailboxes through the Zoho routes', async () => {
    axios.get.mockResolvedValue({ data: [{ email: 'a@acme.in', isActive: true, status: 'connected', region: 'in' }] });
    expect((await integrationsService.getZohoMailAccounts())[0].region).toBe('in');
    expect(axios.get).toHaveBeenCalledWith('/integrations/zoho/accounts');
    await integrationsService.setActiveZohoMailAccount('a+b@acme.in');
    expect(axios.post).toHaveBeenCalledWith('/integrations/zoho/accounts/a%2Bb%40acme.in/activate');
    await integrationsService.disconnectZohoMailAccount('a@acme.in');
    expect(axios.post).toHaveBeenCalledWith('/integrations/zoho/disconnect', { email: 'a@acme.in' });
  });

  it('reads whether Zoho Mail is available at all (a boolean, not the credentials)', async () => {
    axios.get.mockResolvedValue({ data: { configured: true } });
    expect(await integrationsService.getZohoMailAppStatus()).toEqual({ configured: true });
    expect(axios.get).toHaveBeenCalledWith('/integrations/zoho/app-status');
  });

  it('admin credential calls go through the admin session to /integrations/admin/zoho/*', async () => {
    adminAxios.get.mockResolvedValue({ data: { configured: false } });
    await adminIntegrationsService.getZohoMailAppCredentialsStatus();
    expect(adminAxios.get).toHaveBeenCalledWith('/integrations/admin/zoho/app-credentials');
    adminAxios.post.mockResolvedValue({ data: { configured: true } });
    await adminIntegrationsService.saveZohoMailAppCredentials({ clientId: 'id', clientSecret: 's', region: 'in' });
    expect(adminAxios.post).toHaveBeenCalledWith('/integrations/admin/zoho/app-credentials', { clientId: 'id', clientSecret: 's', region: 'in' });
    await adminIntegrationsService.setZohoMailEnabled(false);
    expect(adminAxios.post).toHaveBeenCalledWith('/integrations/admin/zoho/enabled', { enabled: false });
    expect(axios.post).not.toHaveBeenCalled();
  });
});
