import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ZohoMailAppCredentialsStatus } from '@/services/adminIntegrationsService';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/adminIntegrationsService', () => ({
  adminIntegrationsService: {
    getZohoMailAppCredentialsStatus: vi.fn(),
    saveZohoMailAppCredentials: vi.fn(),
    setZohoMailEnabled: vi.fn(),
  },
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { adminIntegrationsService as api } from '@/services/adminIntegrationsService';
import { ZohoMailOAuthTab } from './AdminSettingsPage';

const REGIONS = [
  { key: 'us', label: 'United States (.com)' },
  { key: 'in', label: 'India (.in)' },
];
const empty: ZohoMailAppCredentialsStatus = { configured: false, region: 'us', redirectUri: '', enabled: false, regions: REGIONS };
const saved: ZohoMailAppCredentialsStatus = {
  configured: true,
  clientId: '1000.ABCDEFGHIJ',
  clientSecretMasked: '••••••••••••',
  region: 'in',
  redirectUri: 'https://api.haive.test/integrations/zoho/callback',
  enabled: true,
  regions: REGIONS,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Admin → Settings → Zoho Mail OAuth', () => {
  it('shows "Not configured" and refuses to save without both a Client ID and Secret the first time', async () => {
    vi.mocked(api.getZohoMailAppCredentialsStatus).mockResolvedValue(empty);
    renderWithProviders(<ZohoMailOAuthTab />);
    expect(await screen.findByText('Not configured')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /connect/i }));
    await userEvent.type(screen.getByLabelText('Client ID'), '1000.ABCDEFGHIJ');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(toast.error).toHaveBeenCalledWith('Enter the Client Secret.');
    expect(api.saveZohoMailAppCredentials).not.toHaveBeenCalled();
  });

  it('saves the Client ID, Secret and data centre, then shows the masked state', async () => {
    vi.mocked(api.getZohoMailAppCredentialsStatus).mockResolvedValue(empty);
    vi.mocked(api.saveZohoMailAppCredentials).mockResolvedValue(saved);
    renderWithProviders(<ZohoMailOAuthTab />);
    await userEvent.click(await screen.findByRole('button', { name: /connect/i }));
    await userEvent.type(screen.getByLabelText('Client ID'), '1000.ABCDEFGHIJ');
    await userEvent.type(screen.getByLabelText('Client Secret'), 'super-secret-value');
    await userEvent.selectOptions(screen.getByRole('combobox'), 'in');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.saveZohoMailAppCredentials).toHaveBeenCalledWith({ clientId: '1000.ABCDEFGHIJ', clientSecret: 'super-secret-value', region: 'in', redirectUri: '' }),
    );
    expect(await screen.findByText('Enabled')).toBeInTheDocument();
    expect(screen.getByText(/Client Secret: ••••••••••••/)).toBeInTheDocument();
    // The secret is never rendered back anywhere.
    expect(document.body.textContent).not.toContain('super-secret-value');
  });

  it('a configured app never shows its secret, and a later save may leave the secret blank (keeps the saved one)', async () => {
    vi.mocked(api.getZohoMailAppCredentialsStatus).mockResolvedValue(saved);
    vi.mocked(api.saveZohoMailAppCredentials).mockResolvedValue({ ...saved, region: 'in' });
    renderWithProviders(<ZohoMailOAuthTab />);
    expect(await screen.findByText('Enabled')).toBeInTheDocument();
    expect(screen.getByText(/Client ID: 1000.ABCDEFGHIJ/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /replace credentials/i }));
    expect((screen.getByLabelText('Client Secret') as HTMLInputElement).value).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveZohoMailAppCredentials).toHaveBeenCalled());
    const payload = vi.mocked(api.saveZohoMailAppCredentials).mock.calls[0][0];
    expect(payload).not.toHaveProperty('clientSecret');
    expect(payload).toMatchObject({ clientId: '1000.ABCDEFGHIJ', region: 'in' });
  });

  it('turns the provider off and on without touching the credentials', async () => {
    vi.mocked(api.getZohoMailAppCredentialsStatus).mockResolvedValue(saved);
    vi.mocked(api.setZohoMailEnabled).mockResolvedValue({ ...saved, enabled: false });
    renderWithProviders(<ZohoMailOAuthTab />);
    await userEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(api.setZohoMailEnabled).toHaveBeenCalledWith(false));
    expect(await screen.findByText('Disabled')).toBeInTheDocument();
    expect(api.saveZohoMailAppCredentials).not.toHaveBeenCalled();
  });
});
