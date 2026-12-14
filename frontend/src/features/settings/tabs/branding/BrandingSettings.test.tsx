import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { id: 'u1', roles: ['owner'] } }),
}));
vi.mock('./IndustryPanel', () => ({ IndustryPanel: () => <div>industry-panel</div> }));
vi.mock('./AiConfigPanel', () => ({ AiConfigPanel: () => <div>ai-panel</div> }));
vi.mock('./LegacyBrandingSettings', () => ({ LegacyBrandingSettings: () => <div>legacy-editor</div> }));
vi.mock('@/services/brandingService', async (orig) => {
  const actual = await orig<typeof import('@/services/brandingService')>();
  return { ...actual, brandingService: { assignment: vi.fn() } };
});

import { brandingService } from '@/services/brandingService';
import { BrandingSettings } from './BrandingSettings';

const assignment = (over: Record<string, unknown> = {}) =>
  ({
    origin: 'partner',
    managedBy: 'haive',
    partner: { companyName: 'Acme Partners' },
    published: true,
    customerEditing: false,
    domains: [{ domain: 'app.acme.com', isPrimary: true, sslStatus: 'active' }],
    branding: {
      mode: 'white_label',
      applicationName: 'AcmeAI',
      theme: { palette: { primary: '#112233', secondary: '#223344', accent: '#334455' } },
      assets: {},
      version: 4,
    },
    ...over,
  }) as never;

describe('BrandingSettings (customer, read-only)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the managed brand with no editing controls', async () => {
    vi.mocked(brandingService.assignment).mockResolvedValue(assignment());
    renderWithProviders(<BrandingSettings />);
    expect(await screen.findByText(/managed by your platform administrator/i)).toBeInTheDocument();
    expect(screen.getByText('AcmeAI')).toBeInTheDocument();
    expect(screen.getByText('app.acme.com')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save|publish/i })).toBeNull();
    expect(screen.getByRole('tab', { name: /industry setup/i })).toBeInTheDocument();
  });

  it('brings back the old editor only when the rollback switch is on', async () => {
    vi.mocked(brandingService.assignment).mockResolvedValue(assignment({ customerEditing: true }));
    renderWithProviders(<BrandingSettings />);
    expect(await screen.findByText('legacy-editor')).toBeInTheDocument();
  });
});
