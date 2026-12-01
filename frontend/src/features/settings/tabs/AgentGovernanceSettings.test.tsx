import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalRequest, GovernanceCatalog, GovernancePolicy } from '@/services/agentGovernanceService';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/agentGovernanceService', () => ({
  agentGovernanceService: {
    status: vi.fn(),
    catalog: vi.fn(),
    policy: vi.fn(),
    savePolicy: vi.fn(),
    rules: vi.fn(),
    saveRule: vi.fn(),
    approvals: vi.fn(),
    decide: vi.fn(),
    cancelApproval: vi.fn(),
    budgetUsage: vi.fn(),
    createBudget: vi.fn(),
    updateBudget: vi.fn(),
    removeBudget: vi.fn(),
    audit: vi.fn(),
    verifyAudit: vi.fn(),
    exportAudit: vi.fn(),
  },
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { id: 'u1', roles: ['owner'] } }),
}));

import { agentGovernanceService as api } from '@/services/agentGovernanceService';
import { AgentGovernanceSettings } from './AgentGovernanceSettings';

const catalog: GovernanceCatalog = {
  organizationId: 'org1',
  tools: [{ id: 'send_email', integration: 'email_smtp', dataCategory: 'email' }],
  integrations: ['crm'],
  dataCategories: ['crm'],
  approvalCategories: ['communication'],
  capabilities: [{ id: 'email_reading', name: 'Email reading' }],
  agents: [{ id: 'default', name: 'Default assistant' }],
  roles: ['owner', 'manager'],
  users: [{ id: 'u1', name: 'Owner One', email: 'o@example.test' }],
};
const policy: GovernancePolicy & { version: number } = {
  version: 3,
  enabled: true,
  autonomyLevel: 'standard',
  maxDelegationDepth: null,
  maxExecutionSeconds: null,
  maxWorkflowCredits: null,
  budgetTimezone: 'UTC',
  businessHours: { enabled: false, scope: 'writes', timezone: 'UTC', days: [1], start: '09:00', end: '18:00' },
  dataAccessRules: [],
  approvalRules: [],
  auditRetentionDays: 365,
};
const request: ApprovalRequest = {
  id: 'apr-1', tool: 'send_email', category: 'communication', approverLevel: 'manager',
  payload: { to: 'customer@example.test', subject: 'Hello' }, status: 'pending', createdAt: '2026-12-01T09:00:00Z',
  expiresAt: '2026-12-02T09:00:00Z', comment: '', workflowId: '', requestedByName: 'Sam', decidedByName: null,
  canDecide: true, canCancel: false,
};
const manager = { enabled: true, active: true, canManage: true, canDecide: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.status).mockResolvedValue(manager);
  vi.mocked(api.catalog).mockResolvedValue(catalog);
  vi.mocked(api.policy).mockResolvedValue(policy);
  vi.mocked(api.savePolicy).mockResolvedValue(policy);
  vi.mocked(api.rules).mockResolvedValue([]);
  vi.mocked(api.saveRule).mockResolvedValue({});
  vi.mocked(api.approvals).mockResolvedValue([request]);
  vi.mocked(api.decide).mockResolvedValue(request);
  vi.mocked(api.budgetUsage).mockResolvedValue([]);
});

describe('AgentGovernanceSettings', () => {
  it('offers nothing while governance is switched off', async () => {
    vi.mocked(api.status).mockResolvedValue({ enabled: false, active: false, canManage: false, canDecide: false });
    renderWithProviders(<AgentGovernanceSettings />);
    expect(await screen.findByText('Agent governance isn’t enabled')).toBeInTheDocument();
    expect(api.approvals).not.toHaveBeenCalled();
    expect(api.catalog).not.toHaveBeenCalled();
  });

  it('shows someone who can’t manage only their own approvals', async () => {
    vi.mocked(api.status).mockResolvedValue({ enabled: true, active: true, canManage: false, canDecide: false });
    renderWithProviders(<AgentGovernanceSettings />);
    await screen.findByRole('tab', { name: 'My requests' });
    for (const name of ['Policy', 'Permissions', 'Audit history', 'Waiting for me', 'Everyone']) {
      expect(screen.queryByRole('tab', { name })).not.toBeInTheDocument();
    }
    expect(api.approvals).toHaveBeenCalledWith('mine');
    expect(api.policy).not.toHaveBeenCalled();
  });

  it('shows the exact input and sends only the decision', async () => {
    renderWithProviders(<AgentGovernanceSettings />);
    expect(await screen.findByLabelText('Exact input')).toHaveTextContent('customer@example.test');
    const changes = screen.getByRole('button', { name: 'Request changes' });
    expect(changes).toBeDisabled(); // needs a note
    await userEvent.type(screen.getByLabelText(/Note/), 'Use the work address');
    await userEvent.click(changes);
    await waitFor(() => expect(api.decide).toHaveBeenCalledWith('apr-1', 'request_changes', 'Use the work address'));
  });

  it('offers no decision on a request the server says this person can’t decide', async () => {
    vi.mocked(api.approvals).mockResolvedValue([{ ...request, canDecide: false }]);
    renderWithProviders(<AgentGovernanceSettings />);
    await screen.findByLabelText('Exact input');
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('saves a permission rule for the organization', async () => {
    renderWithProviders(<AgentGovernanceSettings />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Permissions' }));
    await userEvent.click((await screen.findAllByText('Tools'))[0]);
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'send email' })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Save permissions' }));
    await waitFor(() =>
      expect(api.saveRule).toHaveBeenCalledWith({
        subjectType: 'organization', subjectId: 'org1', allow: {}, deny: { tools: ['send_email'] },
      }),
    );
  });

  it('adds an approval rule to the saved policy', async () => {
    renderWithProviders(<AgentGovernanceSettings />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Policy' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add approval rule' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(api.savePolicy).toHaveBeenCalled());
    expect(vi.mocked(api.savePolicy).mock.calls[0][0].approvalRules[0]).toMatchObject({
      category: 'communication', approverLevel: 'manager', allowSelfApproval: false,
    });
  });

  it('won’t add a budget without a limit', async () => {
    renderWithProviders(<AgentGovernanceSettings />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Budgets & usage' }));
    const add = await screen.findByRole('button', { name: 'Add budget' });
    expect(add).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Credit limit'), '500');
    expect(add).toBeEnabled();
  });
});
