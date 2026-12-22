import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CrmIntegration } from '@/services/crmIntegrationsService';
import type { HubspotStatus } from '@/services/hubspotService';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/hubspotService', () => ({
  hubspotService: { getStatus: vi.fn(), saveAppCredentials: vi.fn(), getConnectUrl: vi.fn() },
}));
vi.mock('@/services/crmIntegrationsService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/crmIntegrationsService')>()),
  crmIntegrationsService: { getOAuthConnectUrl: vi.fn(), getZohoAppCredentialsStatus: vi.fn() },
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { crmIntegrationsService } from '@/services/crmIntegrationsService';
import { hubspotService } from '@/services/hubspotService';
import { CrmSetupWizard } from './CrmSetupWizard';

const hubspot: CrmIntegration = {
  id: 'hubspot',
  label: 'HubSpot',
  description: 'HubSpot CRM',
  connection: 'pull',
  setup: { fields: [], authMethod: 'oauth', provides: ['Deals, contacts and companies'], limitations: [] },
  status: 'not_connected',
} as CrmIntegration;

const status = (over: Partial<HubspotStatus> = {}): HubspotStatus => ({
  configured: false,
  connected: false,
  needsReauth: false,
  redirectUri: 'https://api.haive.test/hubspot/callback',
  requiredScopes: [],
  optionalScopes: [],
  sync: null,
  summary: { records: {}, metadata: [] },
  ...over,
});

beforeEach(() => vi.clearAllMocks());

describe('Settings → Integrations → HubSpot', () => {
  it('asks only for Client ID and Client Secret, and shows (never asks for) the generated redirect URL', async () => {
    vi.mocked(hubspotService.getStatus).mockResolvedValue(status());
    renderWithProviders(<CrmSetupWizard integration={hubspot} onClose={() => {}} />);

    expect(await screen.findByLabelText('Client ID')).toBeInTheDocument();
    expect(screen.getByLabelText('Client Secret')).toBeInTheDocument();
    expect(screen.queryByLabelText(/redirect/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/scope/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/url/i)).not.toBeInTheDocument();
    expect(screen.getByText('https://api.haive.test/hubspot/callback')).toBeInTheDocument();
  });

  it('saves the pair, then offers "Connect HubSpot"', async () => {
    vi.mocked(hubspotService.getStatus).mockResolvedValueOnce(status()).mockResolvedValue(status({ configured: true, clientId: 'my-client-id' }));
    renderWithProviders(<CrmSetupWizard integration={hubspot} onClose={() => {}} />);

    await userEvent.type(await screen.findByLabelText('Client ID'), 'my-client-id');
    await userEvent.type(screen.getByLabelText('Client Secret'), 'my-client-secret');
    await userEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(hubspotService.saveAppCredentials).toHaveBeenCalledWith({ clientId: 'my-client-id', clientSecret: 'my-client-secret' }));
    expect(await screen.findByRole('button', { name: 'Connect HubSpot' })).toBeInTheDocument();
    expect(screen.getByText(/my-client-id/)).toBeInTheDocument();
  });

  it('does not save an incomplete pair', async () => {
    vi.mocked(hubspotService.getStatus).mockResolvedValue(status());
    renderWithProviders(<CrmSetupWizard integration={hubspot} onClose={() => {}} />);
    await userEvent.type(await screen.findByLabelText('Client ID'), 'only-id');
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(hubspotService.saveAppCredentials).not.toHaveBeenCalled();
    expect(await screen.findByText(/Enter both the Client ID and the Client Secret/)).toBeInTheDocument();
  });

  it('with an app on file, "Connect HubSpot" sends the browser to the generated authorization URL', async () => {
    vi.mocked(hubspotService.getStatus).mockResolvedValue(status({ configured: true, clientId: 'my-client-id' }));
    vi.mocked(crmIntegrationsService.getOAuthConnectUrl).mockRejectedValue(new Error('stop before navigating'));
    renderWithProviders(<CrmSetupWizard integration={hubspot} onClose={() => {}} />);

    await userEvent.click(await screen.findByRole('button', { name: 'Connect HubSpot' }));
    await waitFor(() => expect(crmIntegrationsService.getOAuthConnectUrl).toHaveBeenCalledWith('hubspot'));
    expect(screen.queryByLabelText('Client ID')).not.toBeInTheDocument();
  });
});
