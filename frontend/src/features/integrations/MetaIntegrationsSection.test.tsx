import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { MetaConnectionsOverview, MetaProductCard } from '@/services/metaService';

vi.mock('@/services/metaService', () => ({
  metaService: { list: vi.fn(), connectUrl: vi.fn(), assets: vi.fn(), selectAssets: vi.fn(), disconnect: vi.fn(), signupConfig: vi.fn(), signupComplete: vi.fn() },
}));
const sdk = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock('@/services/whatsappSignup', async (orig) => ({ ...(await orig<typeof import('@/services/whatsappSignup')>()), launchEmbeddedSignup: sdk.launch }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { metaService } from '@/services/metaService';
import { SignupCancelledError } from '@/services/whatsappSignup';
import { MetaIntegrationsSection } from './MetaIntegrationsSection';

const card = (over: Partial<MetaProductCard>): MetaProductCard => ({
  productKey: 'ads',
  label: 'Meta Ads',
  description: 'Connect an ad account.',
  state: 'available',
  selectedAssets: 0,
  missingPermissions: [],
  canConnect: true,
  canReconnect: false,
  canManage: false,
  ...over,
});
const overview = (products: MetaProductCard[], configured = true): MetaConnectionsOverview => ({
  configured,
  message: configured ? undefined : 'Meta integration is currently being configured by your administrator.',
  products,
});

beforeEach(() => vi.clearAllMocks());

describe('Settings → Integrations → Meta Business', () => {
  it('tells the customer the administrator is still configuring when nothing is enabled', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([], false));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByText('Meta integration is currently being configured by your administrator.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect/i })).not.toBeInTheDocument();
  });

  it('shows an available service with a Connect button', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([card({})]));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByText('Meta Ads')).toBeInTheDocument();
    expect(screen.getByText('Available to connect')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^connect$/i })).toBeEnabled();
  });

  it('shows Manage and Disconnect for a connected service, and Reconnect for an expired one', async () => {
    vi.mocked(metaService.list).mockResolvedValue(
      overview([
        card({ productKey: 'instagram', label: 'Instagram', state: 'connected', canConnect: false, canManage: true, accountName: 'Acme IG', selectedAssets: 1 }),
        card({ productKey: 'threads', label: 'Threads', state: 'expired', canConnect: false, canReconnect: true, message: 'The Meta authorization has expired. Reconnect to continue.' }),
      ]),
    );
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByText('Acme IG')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /manage/i })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /disconnect/i }).length).toBeGreaterThan(0);
    expect(screen.getByText('Connection expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reconnect/i })).toBeInTheDocument();
  });

  it('shows which permissions are missing', async () => {
    vi.mocked(metaService.list).mockResolvedValue(
      overview([card({ productKey: 'threads', label: 'Threads', state: 'permission_missing', canConnect: false, canReconnect: true, canManage: true, missingPermissions: ['threads_content_publish'], message: 'Some permissions were not granted.' })]),
    );
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByText(/threads_content_publish/)).toBeInTheDocument();
  });

  it('disables connecting for users who cannot manage integrations', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([card({})]));
    renderWithProviders(<MetaIntegrationsSection canManage={false} />);
    expect(await screen.findByRole('button', { name: /^connect$/i })).toBeDisabled();
  });

  it('asks the backend for the authorization URL when Connect is clicked (no app credentials involved)', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([card({})]));
    vi.mocked(metaService.connectUrl).mockRejectedValue(new Error('stop before navigating'));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    await userEvent.click(await screen.findByRole('button', { name: /^connect$/i }));
    expect(metaService.connectUrl).toHaveBeenCalledWith('ads');
  });
});

describe('WhatsApp connects through Embedded Signup, not the redirect flow', () => {
  const wa = card({ productKey: 'whatsapp', label: 'WhatsApp Business' });
  const cfg = { appId: '1', configurationId: 'C', graphApiVersion: 'v21.0', state: 'STATE' };

  it('launches the SDK popup and completes the signup on the backend with the code and session ids', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([wa]));
    vi.mocked(metaService.signupConfig).mockResolvedValue(cfg);
    sdk.launch.mockResolvedValue({ code: 'CODE', wabaId: '2', phoneNumberId: '3', flowType: 'FINISH' });
    vi.mocked(metaService.signupComplete).mockResolvedValue({ productKey: 'whatsapp', connectionStatus: 'connected', warnings: [] });
    renderWithProviders(<MetaIntegrationsSection canManage />);
    await userEvent.click(await screen.findByRole('button', { name: /^connect$/i }));
    await vi.waitFor(() => expect(metaService.signupComplete).toHaveBeenCalledWith({ state: 'STATE', code: 'CODE', wabaId: '2', phoneNumberId: '3', flowType: 'FINISH' }));
    expect(metaService.connectUrl).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('WhatsApp is connected.');
  });

  it('says so, and connects nothing, when the customer cancels the popup', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([wa]));
    vi.mocked(metaService.signupConfig).mockResolvedValue(cfg);
    sdk.launch.mockRejectedValue(new SignupCancelledError());
    renderWithProviders(<MetaIntegrationsSection canManage />);
    await userEvent.click(await screen.findByRole('button', { name: /^connect$/i }));
    await vi.waitFor(() => expect(sdk.launch).toHaveBeenCalled());
    expect(metaService.signupComplete).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the server\'s reason when completing the signup fails', async () => {
    vi.mocked(metaService.list).mockResolvedValue(overview([wa]));
    vi.mocked(metaService.signupConfig).mockResolvedValue(cfg);
    sdk.launch.mockResolvedValue({ code: 'CODE' });
    vi.mocked(metaService.signupComplete).mockRejectedValue(new Error('The phone number reported by the browser does not belong to this authorization.'));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    await userEvent.click(await screen.findByRole('button', { name: /^connect$/i }));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('does not belong to this authorization')));
  });
});

describe('Meta services failing to load shows the real cause', () => {
  const httpError = (status: number, message?: string) => Object.assign(new axios.AxiosError('failed'), { response: { status, data: message ? { message } : {} } });

  it.each([
    [404, undefined, /returned 404.*Restart or redeploy the backend/],
    [403, 'Your account does not have access to Integrations.', /HTTP 403.*does not have access to Integrations/],
    [500, 'Internal server error', /HTTP 500.*Internal server error/],
  ])('HTTP %s', async (status, message, expected) => {
    vi.mocked(metaService.list).mockRejectedValue(httpError(status, message));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent(expected);
  });

  it('a network failure says the backend could not be reached, and Retry reloads', async () => {
    vi.mocked(metaService.list).mockRejectedValueOnce(new axios.AxiosError('Network Error')).mockResolvedValue(overview([card({})]));
    renderWithProviders(<MetaIntegrationsSection canManage />);
    expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent(/Could not reach the backend/);
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('Meta Ads', {}, { timeout: 4000 })).toBeInTheDocument();
  });
});
