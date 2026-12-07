import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { Customer360 } from '@/services/customer360Service';

const handlers = new Map<string, () => void>();
const socket = {
  connected: true,
  connect: vi.fn(),
  on: vi.fn((event: string, fn: () => void) => handlers.set(event, fn)),
  off: vi.fn((event: string) => handlers.delete(event)),
};
vi.mock('@/api/socketClient', () => ({ getSocket: () => socket }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({ accessToken: 'token' }) } }));
vi.mock('@/services/customer360Service', () => ({ customer360Service: { get: vi.fn(), decide: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { customer360Service as api } from '@/services/customer360Service';
import { Customer360Tab } from './Customer360Tab';

const progress = (total: number, paid: number) => ({
  total,
  paid,
  outstanding: Math.max(total - paid, 0),
  overpaidBy: Math.max(paid - total, 0),
  paidPct: total ? Math.round((paid / total) * 1000) / 10 : null,
  outstandingPct: total ? Math.round((Math.max(total - paid, 0) / total) * 1000) / 10 : null,
  status: (paid <= 0 ? 'unpaid' : paid > total ? 'overpaid' : paid >= total ? 'paid' : 'partially_paid') as 'unpaid' | 'partially_paid' | 'paid' | 'overpaid',
});

const profile = (paid = 30): Customer360 => ({
  business: { id: 'o1', name: 'Acme', currency: 'USD' },
  customer: { id: 'c1', name: 'Ravi', sources: ['Hoops'] },
  relationship: { stage: 'existing', badges: [{ key: 'existing', label: 'Existing customer', tone: 'info', reasons: ['1 order'] }] },
  health: {
    score: 72,
    band: 'needs_attention',
    bandLabel: 'Needs attention',
    explanation: 'Weighted average.',
    parts: [{ key: 'payment', label: 'Payment reliability', score: 30, weight: 15, reason: '70 of 100 billed is overdue.' }],
    trend: [],
  },
  healthChange: { sinceDay: '2026-12-06', from: 85, to: 72, changes: [{ key: 'payment', label: 'Payment reliability', from: 100, to: 30, reason: '70 of 100 billed is overdue.' }] },
  revenue: { lifetimeRevenue: 100, completedOrders: 1, openQuotes: 0, openQuoteValue: 0 },
  quotations: [{ id: 'q1', number: '1001', date: '2026-11-01T00:00:00Z', amount: 100, state: 'accepted', stateLabel: 'Accepted' }],
  paymentIntelligence: {
    currency: 'USD',
    tracked: true,
    totals: { ...progress(100, paid), overdue: 100 - paid, label: 'Partially paid' },
    quotations: [
      {
        kind: 'quotation',
        id: 'q1',
        number: '1001',
        currency: 'USD',
        progress: progress(100, paid),
        basis: 'verified',
        overdueDays: 10,
        refunded: 0,
        transactions: [
          { id: 'p1', source: 'Square', amount: paid, refunded: 0, net: paid, date: '2026-12-01T00:00:00Z', counted: true },
          { id: 'r1', source: 'Recorded', amount: paid, refunded: 0, net: paid, date: '2026-12-01T00:00:00Z', counted: false, duplicateOf: 'p1' },
        ],
        unverified: false,
      },
    ],
    invoices: [],
    maxOverdueDays: 10,
  },
  communication: {
    received: 1,
    sent: 3,
    analysedEmails: 4,
    threads: 1,
    followUpsSent: 2,
    customerReplies: 1,
    pendingOurReplies: 0,
    awaitingCustomer: 0,
    unansweredFollowUps: 0,
    avgCustomerResponseHours: 168,
    daysSinceLastResponse: 3,
    followUpConversionPct: 100,
    delivery: { tracked: false, note: 'Sent means the email is in the mailbox’s Sent Items.' },
    quotations: [
      { quotationId: 'q1', number: '1001', link: 'quotation number in subject', initialEmails: 1, followUpsSent: 2, customerReplies: 1, repliedAfterFollowUps: 2, status: 'customer_responded', history: [] },
    ],
  },
  calls: { stats: { total: 2, incoming: 1, outgoing: 1, missed: 1 } },
  followUpPlan: [{ key: 'payment:i1', kind: 'payment', refId: 'i1', label: 'Invoice INV-1', status: 'due', dueAt: '2026-11-27T00:00:00Z', attempts: 0, maxAttempts: 3, reason: '30% paid, 70 (70%) still owed.', provenance: 'calculated' }],
  lifecycle: {
    stage: 'Partially paid',
    steps: [
      { key: 'discovered', label: 'Customer discovered', state: 'done', detail: 'From Hoops.', provenance: 'source' },
      { key: 'payment', label: 'Partially paid', state: 'current', detail: '30% of 100 paid.', provenance: 'calculated' },
    ],
  },
  timeline: [
    { at: '2026-12-01T00:00:00Z', kind: 'payment', group: 'payments', title: 'Payment received', amount: 30 },
    { at: '2026-11-01T00:00:00Z', kind: 'quotation', group: 'quotations', title: 'Quotation 1001 accepted' },
  ],
  actions: [{ key: 'payment:i1', action: 'Send a payment reminder', reason: '1 invoice overdue.', priority: 'high', deadline: '2026-12-09', outcome: 'Collected.', source: 'rules', evidence: [{ kind: 'invoice', id: 'i1', label: 'Invoice INV-1' }], status: 'open' }],
  report: null,
  gaps: [],
  generatedAt: '2026-12-07T10:00:00Z',
});

describe('Customer 360° tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
  });

  it('shows the correct paid percentage and outstanding amount, with a progress bar', async () => {
    vi.mocked(api.get).mockResolvedValue(profile(30));
    renderWithProviders(<Customer360Tab customerId="c1" />);
    const payments = await screen.findByRole('region', { name: 'Payments' });
    expect(within(payments).getAllByRole('progressbar')[0]).toHaveAttribute('aria-valuenow', '30');
    expect(within(payments).getAllByText(/30% paid|· 30%/).length).toBeGreaterThan(0);
    expect(within(payments).getAllByText(/\$70 outstanding · 70%/).length).toBeGreaterThan(0);
    expect(within(payments).getAllByText('Partially Paid').length).toBeGreaterThan(0);
    expect(within(payments).getByText('10 days overdue')).toBeInTheDocument();
  });

  it('a duplicate record of the same payment is listed but marked counted once — never added twice', async () => {
    vi.mocked(api.get).mockResolvedValue(profile(30));
    renderWithProviders(<Customer360Tab customerId="c1" />);
    expect(await screen.findByText(/same money as another record — counted once/)).toBeInTheDocument();
  });

  it('updates by itself when a payment lands — no Sync or Refresh button', async () => {
    vi.mocked(api.get).mockResolvedValueOnce(profile(30)).mockResolvedValue(profile(50));
    renderWithProviders(<Customer360Tab customerId="c1" />);
    await screen.findByRole('region', { name: 'Payments' });
    expect(screen.queryByRole('button', { name: /sync|refresh/i })).toBeNull();
    handlers.get('gateway-payment-updated')!();
    await waitFor(() => expect(screen.getAllByRole('progressbar')[0]).toHaveAttribute('aria-valuenow', '50'));
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('shows the timeline, the lifecycle, follow-up history and where each figure comes from', async () => {
    vi.mocked(api.get).mockResolvedValue(profile(30));
    renderWithProviders(<Customer360Tab customerId="c1" />);
    const timeline = await screen.findByRole('region', { name: 'Activity timeline' });
    expect(within(timeline).getByText('Payment received')).toBeInTheDocument();
    expect(within(timeline).getByText('Quotation 1001 accepted')).toBeInTheDocument();
    const quotes = screen.getByRole('region', { name: 'Quotations' });
    expect(within(quotes).getByText('1 sent · 2 follow-ups')).toBeInTheDocument();
    expect(within(quotes).getByText('Customer responded')).toBeInTheDocument();
    expect(screen.getByTestId('health-change')).toHaveTextContent('Payment reliability: 100 → 30');
    expect(screen.getAllByText('Inferred').length).toBeGreaterThan(0);
    expect(screen.getByText(/Nothing is sent automatically/)).toBeInTheDocument();
  });

  it('accepting an action records the decision only', async () => {
    vi.mocked(api.get).mockResolvedValue(profile(30));
    vi.mocked(api.decide).mockResolvedValue();
    renderWithProviders(<Customer360Tab customerId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(api.decide).toHaveBeenCalledWith('c1', 'payment:i1', 'accepted');
  });

  it('payments not recorded: nothing is called unpaid', async () => {
    const p = profile(0);
    p.paymentIntelligence = { ...p.paymentIntelligence, tracked: false, quotations: [], maxOverdueDays: null };
    vi.mocked(api.get).mockResolvedValue(p);
    renderWithProviders(<Customer360Tab customerId="c1" />);
    expect(await screen.findByText(/nothing is shown as unpaid/)).toBeInTheDocument();
  });
});
