import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { MetaAdminProduct, MetaDashboard } from '@/services/metaService';

vi.mock('@/services/metaService', () => ({
  metaAdminService: { list: vi.fn(), dashboard: vi.fn(), save: vi.fn(), setEnabled: vi.fn(), verify: vi.fn() },
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

import { metaAdminService as api } from '@/services/metaService';
import { MetaBusinessTab } from './MetaBusinessTab';

const product = (over: Partial<MetaAdminProduct> = {}): MetaAdminProduct => ({
  productKey: 'ads',
  label: 'Meta Ads',
  description: '',
  flow: 'facebook',
  appGroup: 'facebook',
  sharedAppFields: [],
  sharesAppWith: [],
  requiresWebhook: false,
  requiresLoginConfig: false,
  appName: '',
  appId: '',
  appSecretConfigured: false,
  appSecretMasked: '',
  businessPortfolioId: '',
  redirectUri: '',
  effectiveRedirectUri: 'https://api.test/meta/callback',
  webhookCallbackUrl: '',
  effectiveWebhookCallbackUrl: '',
  effectiveDeauthorizeUrl: 'https://api.test/meta/deauthorize',
  effectiveDataDeletionUrl: 'https://api.test/meta/data-deletion',
  publicApiBaseConfigured: true,
  webhookVerifyTokenConfigured: false,
  webhookVerifyTokenMasked: '',
  graphApiVersion: 'v21.0',
  scopes: ['ads_read'],
  defaultScopes: ['ads_read'],
  loginConfigId: '',
  enabled: false,
  environment: 'development',
  permissions: [{ scope: 'ads_read', status: 'requires_review' }],
  configStatus: 'not_configured',
  missing: ['App ID', 'App Secret'],
  ...over,
});
const dashboard: MetaDashboard = {
  featureEnabled: true,
  totals: { productsEnabled: 0, productsConfigured: 0, connectedOrganizations: 3, connectedAccounts: 5, failedConnections: 1, tokenExpiryWarnings: 2, lastSuccessfulSync: null, lastWebhookProcessed: null, webhookEventsFailing: 2, webhookEventsDead: 0 },
  products: [{ productKey: 'ads', label: 'Meta Ads', configStatus: 'not_configured', enabled: false, oauthConfigured: false, webhookConfigured: null, permissionsNeedingReview: 1, permissionsApproved: 0, connectedOrganizations: 3 }],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.dashboard).mockResolvedValue(dashboard);
});

describe('Admin → Settings → Meta Business Integrations', () => {
  it('shows real backend figures and each product\'s status', async () => {
    vi.mocked(api.list).mockResolvedValue([product()]);
    renderWithProviders(<MetaBusinessTab />);
    expect(await screen.findByText('Meta Ads')).toBeInTheDocument();
    expect(screen.getByText('Not configured')).toBeInTheDocument();
    expect(await screen.findByText('Connected organizations')).toBeInTheDocument();
    expect(screen.getByText('3 organizations connected')).toBeInTheDocument();
  });

  it('still opens the settings modal when the backend is an older build that does not send the shared-app fields', async () => {
    const old = product({ productKey: 'whatsapp', label: 'WhatsApp Business', requiresWebhook: true, requiresLoginConfig: true }) as Partial<MetaAdminProduct>;
    delete old.sharedAppFields;
    delete old.sharesAppWith;
    vi.mocked(api.list).mockResolvedValue([old as MetaAdminProduct]);
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    expect(await screen.findByLabelText('Meta App ID')).toBeInTheDocument();
  });

  it('saves the App Secret write-only and never pre-fills a saved one', async () => {
    vi.mocked(api.list).mockResolvedValue([product({ appId: '1234567890', appSecretConfigured: true, appSecretMasked: '••••••••••••' })]);
    vi.mocked(api.save).mockResolvedValue(product());
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    const secret = screen.getByLabelText('Meta App Secret') as HTMLInputElement;
    expect(secret.value).toBe('');
    expect(secret.placeholder).toContain('leave blank to keep');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.save).toHaveBeenCalled());
    expect(vi.mocked(api.save).mock.calls[0][1]).not.toHaveProperty('appSecret');
  });

  it('sends a newly typed secret and shows a generated verify token once', async () => {
    vi.mocked(api.list).mockResolvedValue([product({ productKey: 'whatsapp', label: 'WhatsApp Business', requiresWebhook: true, requiresLoginConfig: true })]);
    vi.mocked(api.save).mockResolvedValue(product({ productKey: 'whatsapp', generatedVerifyToken: 'tok-once-abc' }));
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    await userEvent.type(screen.getByLabelText('Meta App Secret'), 'new-secret');
    await userEvent.click(screen.getByRole('button', { name: /generate a new verify token/i }));
    expect(await screen.findByText('tok-once-abc')).toBeInTheDocument();
    expect(vi.mocked(api.save).mock.calls[0][1]).toMatchObject({ appSecret: 'new-secret', generateVerifyToken: true });
  });

  it('shows the effective Meta dashboard URLs as visible, copyable text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.mocked(api.list).mockResolvedValue([
      product({ productKey: 'whatsapp', label: 'WhatsApp Business', requiresWebhook: true, effectiveWebhookCallbackUrl: 'https://api.test/meta/webhooks' }),
    ]);
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    expect(screen.getByTestId('url-OAuth Redirect URI')).toHaveTextContent('https://api.test/meta/callback');
    expect(screen.getByTestId('url-Webhook Callback URL')).toHaveTextContent('https://api.test/meta/webhooks');
    expect(screen.getByTestId('url-Deauthorize Callback URL')).toHaveTextContent('https://api.test/meta/deauthorize');
    expect(screen.getByTestId('url-Data Deletion Request URL')).toHaveTextContent('https://api.test/meta/data-deletion');
    await userEvent.click(screen.getByRole('button', { name: 'Copy OAuth Redirect URI' }));
    expect(writeText).toHaveBeenCalledWith('https://api.test/meta/callback');
  });

  it('shows an override as the effective redirect URI and says clearly what is missing', async () => {
    vi.mocked(api.list).mockResolvedValue([product({ redirectUri: 'https://custom.test/meta/callback' })]);
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    expect(screen.getByTestId('url-OAuth Redirect URI')).toHaveTextContent('https://custom.test/meta/callback');
    expect(screen.getByRole('alert')).toHaveTextContent('Missing: App ID, App Secret');
  });

  it('explains when the backend has no PUBLIC_API_BASE_URL and disables copying empty values', async () => {
    vi.mocked(api.list).mockResolvedValue([
      product({ effectiveRedirectUri: '', effectiveDeauthorizeUrl: '', effectiveDataDeletionUrl: '', publicApiBaseConfigured: false }),
    ]);
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('PUBLIC_API_BASE_URL');
    expect(screen.getByRole('button', { name: 'Copy OAuth Redirect URI' })).toBeDisabled();
  });

  it('never shows a saved App Secret or verify token anywhere in the modal', async () => {
    vi.mocked(api.list).mockResolvedValue([
      product({ productKey: 'whatsapp', label: 'WhatsApp Business', requiresWebhook: true, appSecretConfigured: true, appSecretMasked: '••••••••••••', webhookVerifyTokenConfigured: true, webhookVerifyTokenMasked: '••••••••••••' }),
    ]);
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('button', { name: /configure/i }));
    expect((screen.getByLabelText('Meta App Secret') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Webhook Verify Token') as HTMLInputElement).value).toBe('');
  });

  it('surfaces the backend\'s refusal to enable an incomplete product', async () => {
    vi.mocked(api.list).mockResolvedValue([product()]);
    vi.mocked(api.setEnabled).mockRejectedValue({ response: { data: { message: 'Cannot enable Meta Ads yet. Missing: App ID.' } } });
    renderWithProviders(<MetaBusinessTab />);
    await userEvent.click(await screen.findByRole('switch', { name: /enable meta ads/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
  });
});
