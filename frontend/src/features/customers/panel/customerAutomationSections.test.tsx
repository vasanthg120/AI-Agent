import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { Remittance } from '@/services/customerAutomationService';

const role = { value: 'manager' };
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({ accessToken: 'token', user: { role: role.value, roles: [role.value] } }) } }));
vi.mock('@/utils/roles', () => ({ hasRole: (user: { role?: string } | null, r: string) => user?.role === r }));
vi.mock('@/services/customerAutomationService', () => ({
  customerAutomationService: {
    remittances: vi.fn(),
    act: vi.fn(),
    createRemittance: vi.fn(),
    updateRemittance: vi.fn(),
    addEvidence: vi.fn(),
    downloadEvidence: vi.fn(),
    syncStatus: vi.fn(),
    syncAccounting: vi.fn(),
    syncGmail: vi.fn(),
    followUpHistory: vi.fn(),
    automationSettings: vi.fn(),
    saveAutomationSettings: vi.fn(),
    setOptOut: vi.fn(),
  },
}));
vi.mock('@/services/customersService', () => ({ customersService: { uploadFile: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { customerAutomationService as api } from '@/services/customerAutomationService';
import { ConnectedSourcesSection, FollowUpAutomationSection, RemittancesSection } from './CustomerAutomationSections';

const remittance = (over: Partial<Remittance> = {}): Remittance => ({
  id: 'r1',
  customerId: 'c1',
  quoteId: 'q1',
  quoteNumber: '1001',
  status: 'awaiting_verification',
  statusLabel: 'Awaiting verification',
  amount: 250,
  currency: 'AUD',
  paymentDate: '2026-12-01T00:00:00Z',
  reference: 'REM-77',
  source: 'job_board',
  sourceLabel: 'Job Board',
  signals: [{ source: 'job_board', signal: 'Job Board payment status: TBC remittance received' }],
  evidence: [{ kind: 'job_file', jobId: 'j1', fileId: 'f1', name: 'remittance.pdf', addedAt: '2026-12-01T00:00:00Z' }],
  countedInPayments: false,
  gaps: [],
  history: [],
  canVerify: true,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  role.value = 'manager';
});

describe('Remittances section', () => {
  it('shows a remittance as a claim that is not counted until it is verified', async () => {
    vi.mocked(api.remittances).mockResolvedValue([remittance()]);
    renderWithProviders(<RemittancesSection customerId="c1" />);
    const item = await screen.findByTestId('remittance-r1');
    expect(within(item).getByText('Awaiting verification')).toBeInTheDocument();
    expect(within(item).getByText('Not counted')).toBeInTheDocument();
    expect(within(item).getByText('remittance.pdf')).toBeInTheDocument();
    expect(api.remittances).toHaveBeenCalledWith({ customerId: 'c1' });
  });

  it('cannot be verified while details are missing', async () => {
    vi.mocked(api.remittances).mockResolvedValue([remittance({ gaps: ['Enter the amount on the remittance.'] })]);
    renderWithProviders(<RemittancesSection customerId="c1" />);
    const item = await screen.findByTestId('remittance-r1');
    expect(within(item).getByText('Enter the amount on the remittance.')).toBeInTheDocument();
    expect(within(item).getByRole('button', { name: 'Verify' })).toBeDisabled();
  });

  it('verifies through the API and refreshes', async () => {
    vi.mocked(api.remittances).mockResolvedValueOnce([remittance()]).mockResolvedValue([remittance({ status: 'verified', statusLabel: 'Verified', countedInPayments: true })]);
    vi.mocked(api.act).mockResolvedValue(remittance({ status: 'verified' }));
    renderWithProviders(<RemittancesSection customerId="c1" />);
    const item = await screen.findByTestId('remittance-r1');
    await userEvent.click(within(item).getByRole('button', { name: 'Verify' }));
    expect(api.act).toHaveBeenCalledWith('r1', 'verify');
    await waitFor(() => expect(screen.getByText('Counted')).toBeInTheDocument());
  });

  it('a paid remittance shows how settlement was confirmed and offers no verification', async () => {
    vi.mocked(api.remittances).mockResolvedValue([
      remittance({ status: 'paid', statusLabel: 'Paid', countedInPayments: true, settlement: { by: 'provider', provider: 'xero', paymentId: 'P-1', at: '2026-12-02T00:00:00Z' } }),
    ]);
    renderWithProviders(<RemittancesSection customerId="c1" />);
    const item = await screen.findByTestId('remittance-r1');
    expect(within(item).getByText(/Settlement confirmed by xero payment P-1/)).toBeInTheDocument();
    expect(within(item).queryByRole('button', { name: 'Verify' })).toBeNull();
  });
});

describe('Connected sources section', () => {
  it('says how each source syncs, and never calls a polled source real time', async () => {
    vi.mocked(api.syncStatus).mockResolvedValue({
      sources: [
        { key: 'hoops', label: 'Hoops', kind: 'crm', connected: true, mechanism: 'nightly_polling', mechanismNote: 'Hoops has no webhooks.', status: 'ok', lastSyncAt: '2026-12-06T14:00:00Z' },
        { key: 'xero', label: 'Xero', kind: 'accounting', connected: true, mechanism: 'polling', mechanismNote: 'Hourly.', status: 'needs_reauth', message: 'Reconnect Xero.' },
      ],
      remittances: {},
      automation: { enabled: false },
    });
    renderWithProviders(<ConnectedSourcesSection />);
    const hoops = await screen.findByTestId('source-hoops');
    expect(within(hoops).getByText('Nightly sync')).toBeInTheDocument();
    const xero = screen.getByTestId('source-xero');
    expect(within(xero).getByText('Reconnect needed')).toBeInTheDocument();
    expect(within(xero).getByText('Reconnect Xero.')).toBeInTheDocument();
    expect(screen.queryByText(/Real time/)).toBeNull();
  });
});

describe('Follow-up automation section', () => {
  beforeEach(() => {
    vi.mocked(api.followUpHistory).mockResolvedValue({ optedOut: false, log: [{ id: 'l1', action: 'task_created', at: '2026-12-05T00:00:00Z', note: 'Quotation 1001 follow-up' }] });
    vi.mocked(api.automationSettings).mockResolvedValue({ enabled: false, startHour: 9, endHour: 17, workDays: [1, 2, 3, 4, 5], holidays: [], suppressedEmails: [], assignToRep: true, maxTasksPerRun: 100 });
  });

  it('says it never sends anything and shows the history', async () => {
    renderWithProviders(<FollowUpAutomationSection customerId="c1" />);
    expect(await screen.findByText(/task created — Quotation 1001 follow-up/)).toBeInTheDocument();
    expect(screen.getByText(/never sends emails or messages/)).toBeInTheDocument();
  });

  it('only an owner or admin can switch the automation on', async () => {
    renderWithProviders(<FollowUpAutomationSection customerId="c1" />);
    await screen.findByText(/task created/);
    expect(screen.queryByRole('button', { name: 'Turn automation on' })).toBeNull();
  });

  it('an owner switches it on', async () => {
    role.value = 'owner';
    vi.mocked(api.saveAutomationSettings).mockResolvedValue({ enabled: true } as never);
    renderWithProviders(<FollowUpAutomationSection customerId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Turn automation on' }));
    expect(api.saveAutomationSettings).toHaveBeenCalledWith({ enabled: true });
  });
});
