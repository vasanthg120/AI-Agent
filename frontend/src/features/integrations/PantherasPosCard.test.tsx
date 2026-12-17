import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/pantherasPosService', () => ({
  pantherasPosService: { getStatus: vi.fn(), testConnection: vi.fn(), connect: vi.fn(), sync: vi.fn(), listPayments: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { pantherasPosService as api } from '@/services/pantherasPosService';
import { PantherasPosCard } from './PantherasPosCard';

const connected = { connected: true, baseUrl: 'https://pos.example/api/v1', businessName: 'Demo Store', currency: 'INR', lastSyncAt: new Date().toISOString(), paymentCount: 2 };

describe('PantherasPosCard', () => {
  beforeEach(() => vi.resetAllMocks());

  it('tests the key, then connects with the address and key typed in', async () => {
    vi.mocked(api.getStatus).mockResolvedValue({ connected: false });
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, message: 'Connected to Demo Store: 120 quotations found.' });
    vi.mocked(api.connect).mockResolvedValue(connected);
    const user = userEvent.setup();
    renderWithProviders(<PantherasPosCard />);

    const open = await screen.findByRole('button', { name: 'Connect' });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    await user.type(screen.getByLabelText('API key'), 'pos_live_example_key');
    await user.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText(/120 quotations found/)).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Connect' }).at(-1)!);
    await waitFor(() => expect(api.connect).toHaveBeenCalledWith('https://pos.pantheras.io/api/v1', 'pos_live_example_key'));
    expect(await screen.findByText('Demo Store · INR')).toBeInTheDocument();
  });

  it('shows why a sync failed and offers to reconnect', async () => {
    vi.mocked(api.getStatus).mockResolvedValue({ ...connected, lastError: 'Pantheras POS rejected this API key.' });
    renderWithProviders(<PantherasPosCard />);
    expect(await screen.findByText('Pantheras POS rejected this API key.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });

  it('lists payments, telling a part payment from a full one', async () => {
    vi.mocked(api.getStatus).mockResolvedValue(connected);
    const base = { currency: 'INR', paymentStatus: 'completed' as const, paymentDate: '2026-12-15T09:52:12.894Z' };
    vi.mocked(api.listPayments).mockResolvedValue([
      { ...base, providerPaymentId: 'a', quotationNumber: '101', amount: 150050, quotationTotal: 150050, paymentMethodType: 'UPI' },
      { ...base, providerPaymentId: 'b', quotationNumber: '102', amount: 5000, quotationTotal: 10000 },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PantherasPosCard />);
    await user.click(await screen.findByRole('button', { name: 'View Payments' }));
    expect(await screen.findByText('UPI')).toBeInTheDocument();
    expect(screen.getByText('Paid')).toBeInTheDocument();
    expect(screen.getByText('Part paid')).toBeInTheDocument();
    expect(screen.getByText(/1,500\.50/)).toBeInTheDocument();
  });
});
