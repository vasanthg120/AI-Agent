// Provider spending limits for one organization. HaiVE platform admins only
// (adminAxiosClient): customers are never shown provider names.

import { adminAxiosClient } from '@/api/adminAxiosClient';

export interface ProviderBudgetInput {
  scope: 'provider';
  scopeId: string;
  period: 'daily' | 'monthly';
  limitCredits: number | null;
  limitTokens: number | null;
  alertThresholdPct: number;
  hardLimit: boolean;
  enabled: boolean;
}

export interface ProviderBudgetPeriodUsage {
  scopeId: string;
  periodKey: string;
  spentCredits: number;
  reservedCredits: number;
  spentTokens: number;
  usedPct: number;
  alerts: number[];
  remainingCredits: number | null;
  remainingTokens: number | null;
}

export interface ProviderBudget extends ProviderBudgetInput {
  id: string;
  /** Whether requests are checked against it as they start. */
  enforcedAtStart: boolean;
  periods: ProviderBudgetPeriodUsage[];
}

const base = (organizationId: string) =>
  `/agent-governance-admin/organizations/${encodeURIComponent(organizationId)}/provider-budgets`;

export const providerBudgetAdminService = {
  async status(organizationId: string): Promise<{ policyEnabled: boolean }> {
    return (await adminAxiosClient.get<{ policyEnabled: boolean }>(`${base(organizationId)}/status`)).data;
  },
  async usage(organizationId: string): Promise<ProviderBudget[]> {
    return (await adminAxiosClient.get<ProviderBudget[]>(base(organizationId))).data;
  },
  async create(organizationId: string, budget: ProviderBudgetInput): Promise<void> {
    await adminAxiosClient.post(base(organizationId), budget);
  },
  async update(organizationId: string, id: string, budget: ProviderBudgetInput): Promise<void> {
    await adminAxiosClient.put(`${base(organizationId)}/${id}`, budget);
  },
  async remove(organizationId: string, id: string): Promise<void> {
    await adminAxiosClient.delete(`${base(organizationId)}/${id}`);
  },
};
