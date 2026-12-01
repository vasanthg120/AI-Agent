import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/providerBudgetAdminService', () => ({
  providerBudgetAdminService: { status: vi.fn(), usage: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
}));
vi.mock('@/services/billingAdminService', () => ({ billingAdminService: { getOrganizationsPage: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { billingAdminService } from '@/services/billingAdminService';
import { providerBudgetAdminService as api } from '@/services/providerBudgetAdminService';
import { ProviderBudgetsTab } from './ProviderBudgetsTab';

const budget = {
  id: 'b1', scope: 'provider' as const, scopeId: 'anthropic', period: 'daily' as const, limitCredits: 100,
  limitTokens: null, alertThresholdPct: 80, hardLimit: true, enabled: true, enforcedAtStart: true,
  periods: [{
    scopeId: 'anthropic', periodKey: '2026-12-01', spentCredits: 30, reservedCredits: 25, spentTokens: 1200,
    usedPct: 30, alerts: [], remainingCredits: 45, remainingTokens: null,
  }],
};

async function choose() {
  renderWithProviders(<ProviderBudgetsTab />);
  await screen.findByRole('option', { name: 'Acme' });
  await userEvent.selectOptions(screen.getByLabelText('Organization'), 'org-a');
}

describe('ProviderBudgetsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(billingAdminService.getOrganizationsPage).mockResolvedValue({
      items: [{ organizationId: 'org-a', name: 'Acme' }] as never, total: 1, page: 1, limit: 50,
    });
    vi.mocked(api.status).mockResolvedValue({ policyEnabled: true });
    vi.mocked(api.usage).mockResolvedValue([budget]);
  });

  it('asks for nothing until an organization is chosen', async () => {
    renderWithProviders(<ProviderBudgetsTab />);
    await screen.findByRole('option', { name: 'Acme' });
    expect(api.usage).not.toHaveBeenCalled();
  });

  it('shows usage and what remains for the chosen organization', async () => {
    await choose();
    expect(await screen.findByText(/30 credits spent, 25 reserved/)).toBeTruthy();
    expect(screen.getByText(/Remaining:\s*45 credits/)).toBeTruthy();
    expect(api.usage).toHaveBeenCalledWith('org-a');
  });

  it('warns when usage is missing, unenforced, or the organization is not governed', async () => {
    vi.mocked(api.status).mockResolvedValue({ policyEnabled: false });
    vi.mocked(api.usage).mockResolvedValue([{ ...budget, scopeId: 'sarvam', enforcedAtStart: false, periods: [] }]);
    await choose();
    expect(await screen.findByText(/No usage data for this period/)).toBeTruthy();
    expect(screen.getByText(/this limit isn’t enforced/)).toBeTruthy();
    expect(screen.getByText(/hasn’t turned agent governance on/)).toBeTruthy();
  });

  it('says so when the data cannot be loaded, and offers nothing to change', async () => {
    vi.mocked(api.usage).mockRejectedValue(new Error('Not found'));
    await choose();
    expect((await screen.findByRole('alert')).textContent).toContain('unavailable');
    expect(screen.queryByRole('button', { name: 'Add budget' })).toBeNull();
  });

  it('creates a budget only once a limit is given', async () => {
    await choose();
    const add = await screen.findByRole('button', { name: 'Add budget' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Credit limit'), '500');
    await userEvent.click(add);
    await waitFor(() =>
      expect(api.create).toHaveBeenCalledWith('org-a', expect.objectContaining({ scope: 'provider', scopeId: 'anthropic', limitCredits: 500 })),
    );
  });
});
