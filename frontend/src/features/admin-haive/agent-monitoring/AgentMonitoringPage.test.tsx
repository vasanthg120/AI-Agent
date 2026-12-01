import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/agentMonitoringAdminService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/agentMonitoringAdminService')>()),
  agentMonitoringAdminService: {
    status: vi.fn(), executions: vi.fn(), overview: vi.fn(), execution: vi.fn(), performance: vi.fn(), costs: vi.fn(),
    reconciliation: vi.fn(), failureSummary: vi.fn(), failures: vi.fn(), failure: vi.fn(), observability: vi.fn(), traces: vi.fn(),
  },
}));
vi.mock('@/services/billingAdminService', () => ({ billingAdminService: { getOrganizationsPage: vi.fn() } }));
// jsdom has no layout, so the charts have nothing to measure.
vi.mock('../components/AdminLineChart', () => ({
  AdminLineChart: ({ data }: { data: { value: number }[] }) => <div data-testid="chart">{data.map((d) => d.value).join(',')}</div>,
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { agentMonitoringAdminService as api } from '@/services/agentMonitoringAdminService';
import { billingAdminService } from '@/services/billingAdminService';
import { AgentMonitoringPage } from './AgentMonitoringPage';
import { MAX_CUSTOM_DAYS, rangeParams } from './filters';
import { duration, percentage, usd } from './shared';

const row = {
  executionId: 'req-123', parentExecutionId: null, organizationId: 'org-a', organizationName: 'Acme', userId: 'u1',
  userName: 'Sam', agentId: 'default', agentName: 'General assistant', executionType: 'delegated_chat', status: 'delegating',
  stale: false, statusReason: null, currentTask: 'Analyst: Check the pipeline', progress: null, startedAt: '2026-12-01T10:00:00Z',
  endedAt: null, durationMs: 65_000, provider: 'anthropic', model: 'claude-sonnet-4-6', lastTool: 'crm_deal', retryCount: 1,
  replanCount: 0, delegationDepth: 2, approvalStatus: null, approvalWaitMs: 0,
  budget: { unit: 'providerCostUsd', limit: 2, consumed: 0.0042, remaining: 1.9958 }, error: null,
  langfuseTraceId: 'abc', langfuseTraceUrl: 'javascript:alert(1)',
};

const usage = {
  calls: 3, failedCalls: 1, inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cacheReadInputTokens: 10,
  cacheWriteInputTokens: 5, providerCostUsd: 0.0123, unpricedCalls: 1, callsWithoutUsage: 0,
};

const costs = {
  totals: usage, byProvider: [{ ...usage, provider: 'anthropic' }], byModel: [], byOrganization: [], byUser: [], byAgent: [],
  bySpecialist: [], byWorkflow: [], byExecutionLevel: [], daily: [{ ...usage, date: '2026-12-01' }], monthly: [],
  failedCallUsage: { ...usage, calls: 1 },
  retryUsage: { retriedCalls: 0, retries: 0, costOfRetriedCallsUsd: 0, unconfirmedUpperBoundUsd: 0 },
  billingCoverage: [{ ...usage, bucket: 'released', label: 'Hold released (provider cost, nothing charged)', billed: 'unbilled', requests: 1 }],
  customerCredits: {
    charged: { credits: 42.5, transactions: 2 }, chargedDaily: [], reserved: { openHolds: 1, openHeldCredits: 20 },
    settled: { reservations: 2, settledCredits: 42.5 }, released: { reservations: 1, releasedHeldCredits: 15 },
  },
  providerCostComparison: {
    providers: [{ provider: 'groq', estimatedCostUsd: 1, actualCostUsd: null, actualAsOf: null, differenceUsd: null }],
  },
  notes: ['Provider cost is an estimate from stored per-call rates, not a provider invoice.'],
};

const page = <T,>(items: T[], total = items.length) => ({ page: 1, pageSize: 25, total, totalIsCapped: false, items });
// The tabs appear once the status answer has arrived.
const openTab = async (name: string) => userEvent.click(await screen.findByRole('tab', { name }));

describe('AgentMonitoringPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(billingAdminService.getOrganizationsPage).mockResolvedValue({
      items: [{ organizationId: 'org-a', name: 'Acme' }] as never, total: 1, page: 1, limit: 100,
    });
    vi.mocked(api.status).mockResolvedValue({ enabled: true });
    vi.mocked(api.overview).mockResolvedValue({ byStatus: { completed: 4, failed: 1, timed_out: 2 }, now: { working: 1, waitingForApproval: 0 } });
    vi.mocked(api.executions).mockResolvedValue(page([row], 60));
    vi.mocked(api.execution).mockResolvedValue({
      execution: row, parent: null, children: [], activity: [], failures: [], approvals: [],
      usage: [], credits: { reservationStatus: 'pending', heldCredits: 20, chargedCredits: null },
      agentTree: [{ agentId: 'a', name: 'Analyst', status: 'running', children: [{ agentId: 'b', name: 'Helper', status: 'queued', children: [] }] }],
    });
    vi.mocked(api.costs).mockResolvedValue(costs);
  });

  it('says so, and asks for nothing else, when monitoring is off', async () => {
    vi.mocked(api.status).mockResolvedValue({ enabled: false });
    renderWithProviders(<AgentMonitoringPage />);
    expect(await screen.findByText('Agent monitoring isn’t enabled')).toBeInTheDocument();
    expect(api.executions).not.toHaveBeenCalled();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('lists executions and pages through them', async () => {
    renderWithProviders(<AgentMonitoringPage />);
    const table = await screen.findByRole('table', { name: 'Executions' });
    expect(within(table).getByText('Analyst: Check the pipeline')).toBeInTheDocument();
    expect(within(table).getByText('Delegating')).toBeInTheDocument();
    expect(within(table).getByText('1m 5s')).toBeInTheDocument();
    expect(screen.getByText('Failed or timed out in range')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(() => expect(api.executions).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, pageSize: 25 })));
  });

  it('sends the chosen filters, and returns to the first page when one changes', async () => {
    renderWithProviders(<AgentMonitoringPage />);
    await screen.findByRole('table', { name: 'Executions' });
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await screen.findByRole('option', { name: 'Acme' });
    await userEvent.selectOptions(screen.getByLabelText('Organization'), 'org-a');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'failed');
    await waitFor(() =>
      expect(api.executions).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: 'org-a', status: 'failed', page: 1 })),
    );
    expect(api.overview).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: 'org-a' }));
  });

  it('opens an execution with its agent tree, held credits, no invented progress and no unsafe link', async () => {
    renderWithProviders(<AgentMonitoringPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'req-123' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Helper')).toBeInTheDocument();
    expect(within(dialog).getByText('Not measured')).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: 'Open trace' })).not.toBeInTheDocument();
    expect(within(dialog).getByText('Customer credits charged').nextSibling).toHaveTextContent('—');
    expect(api.execution).toHaveBeenCalledWith('req-123', 'org-a');
  });

  it('keeps provider cost, charged, reserved and released credits apart and flags missing usage', async () => {
    renderWithProviders(<AgentMonitoringPage />);
    await openTab('Token & Cost Analytics');
    expect(await screen.findByText('A. Provider AI cost (estimate, USD)')).toBeInTheDocument();
    for (const title of ['B. Customer credits charged', 'C. Reserved credits (held, not charged)', 'D. Released holds (not charged)']) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    expect(screen.getByRole('note')).toHaveTextContent('Totals are incomplete');
    expect(screen.getByText('Not available')).toBeInTheDocument();
    expect(api.reconciliation).not.toHaveBeenCalled();
    vi.mocked(api.reconciliation).mockResolvedValue({
      requestsCompared: 3, truncated: false, issuesPerTypeLimit: 100, counts: { released_with_usage: 1 },
      issues: [{ type: 'released_with_usage', requestId: 'r9', organizationId: 'org-a', detail: { calls: 2 } }],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
    expect(await screen.findByText('r9')).toBeInTheDocument();
  });

  it('shows an error with a retry, never placeholder figures', async () => {
    vi.mocked(api.performance).mockRejectedValue(new Error('server down'));
    renderWithProviders(<AgentMonitoringPage />);
    await openTab('Agent Performance');
    expect(await screen.findByText("Couldn't load this")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('Total executions')).not.toBeInTheDocument();
  });

  it('shows empty failure analytics and an investigation view', async () => {
    const failure = {
      errorId: 'err-1', executionId: 'req-123', organizationId: 'org-a', organizationName: 'Acme', agentId: 'default',
      agentName: '', specialist: '', provider: 'anthropic', model: 'm', tool: '', category: 'rate_limit', errorType: 'RateLimitError',
      errorCode: 'rate_limit', statusCode: 429, message: 'slow down', occurrences: 2, retryCount: 0, recoveryStatus: 'unresolved',
      taskCompleted: false, createdAt: '2026-12-01T10:00:00Z', lastSeenAt: '2026-12-01T10:00:01Z', langfuseTraceId: null,
    };
    vi.mocked(api.failureSummary).mockResolvedValue({
      totals: null, affectedExecutions: 0, byCategory: [], byProvider: [], byAgent: [], byTool: [], repeated: [], daily: [], monthly: [], notes: [],
    });
    vi.mocked(api.failures).mockResolvedValue(page([failure]));
    vi.mocked(api.failure).mockResolvedValue({ failure, execution: null, related: [] });
    renderWithProviders(<AgentMonitoringPage />);
    await openTab('Failures & Errors');
    expect(await screen.findByText('No failure repeated three times.')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Rate limit' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('RateLimitError')).toBeInTheDocument();
    expect(within(dialog).getByText('No execution record')).toBeInTheDocument();
  });

  it('shows Langfuse settings without any key field, and only safe trace links', async () => {
    vi.mocked(api.observability).mockResolvedValue({
      configuration: {
        enabled: false, configured: false, baseUrl: 'https://cloud.langfuse.com', environment: 'production', samplingRate: 100,
        captureInputOutput: true, connectionStatus: 'untested', lastTestedAt: null, lastError: null,
      },
      availability: { modelCalls: 0, tracedCalls: 0, tracedShare: null, daily: [] },
    });
    vi.mocked(api.traces).mockResolvedValue(page([
      { executionId: 'req-ok', organizationId: 'org-a', organizationName: 'Acme', executionType: 'chat', status: 'completed', createdAt: '2026-12-01T10:00:00Z', langfuseTraceId: 't1', langfuseTraceUrl: 'https://lf.example/t1' },
    ]));
    renderWithProviders(<AgentMonitoringPage />);
    await openTab('Langfuse Observability');
    expect(await screen.findByText('Not configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings → Langfuse' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open trace' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByLabelText(/secret|public key/i)).not.toBeInTheDocument();
  });
});

describe('date ranges and number formats', () => {
  const now = new Date(2026, 11, 15, 13, 30);

  it('builds each range in the viewer’s own days', () => {
    expect(rangeParams({ preset: 'today', start: '', end: '' }, now)).toEqual({ from: new Date(2026, 11, 15).toISOString() });
    expect(rangeParams({ preset: 'yesterday', start: '', end: '' }, now)).toEqual({
      from: new Date(2026, 11, 14).toISOString(), to: new Date(2026, 11, 15).toISOString(),
    });
    expect(rangeParams({ preset: '30d', start: '', end: '' }, now).from).toBe(new Date(now.getTime() - 30 * 86_400_000).toISOString());
    expect(rangeParams({ preset: 'custom', start: '2026-12-01', end: '2026-12-01' }, now)).toEqual({
      from: new Date(2026, 11, 1).toISOString(), to: new Date(2026, 11, 2).toISOString(),
    });
  });

  it('refuses an incomplete, reversed or too long custom range', () => {
    expect(rangeParams({ preset: 'custom', start: '2026-12-01', end: '' }, now).error).toBeTruthy();
    expect(rangeParams({ preset: 'custom', start: '2026-12-02', end: '2026-12-01' }, now).error).toBeTruthy();
    expect(rangeParams({ preset: 'custom', start: '2026-01-01', end: '2026-12-01' }, now).error).toContain(String(MAX_CUSTOM_DAYS));
  });

  it('never shows an unknown figure as zero, and keeps fractions of a cent', () => {
    expect([usd(null), usd(0), usd(0.0042), usd(1234.5)]).toEqual(['—', '$0.00', '$0.0042', '$1,234.50']);
    expect([percentage(null), percentage(0)]).toEqual(['—', '0%']);
    expect([duration(null), duration(950), duration(3_725_000)]).toEqual(['—', '950 ms', '1h 2m']);
  });
});
