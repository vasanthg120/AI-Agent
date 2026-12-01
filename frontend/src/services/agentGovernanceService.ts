import { axiosClient } from '@/api/axiosClient';
import { readBlobErrorBody } from '@/utils/errors';

// Agent governance. The server decides everything; these screens only show it
// and ask. In particular, an approval shown here runs nothing: the agent
// service reads the stored decision again at the moment it acts.

const BASE = '/agent-governance';

export interface GovernanceStatus {
  enabled: boolean;
  active: boolean;
  canManage: boolean;
  canDecide: boolean;
}

export type ResourceType = 'agents' | 'capabilities' | 'tools' | 'integrations';
export type SubjectType = 'organization' | 'role' | 'user' | 'agent';
export type ResourceLists = Partial<Record<ResourceType, string[]>>;

export interface PermissionRule {
  subjectType: SubjectType;
  subjectId: string;
  allow: ResourceLists;
  deny: ResourceLists;
}

export interface ApprovalRule {
  id: string;
  category: string;
  tool?: string;
  approverLevel: 'manager' | 'admin';
  expiresInHours: number;
  allowSelfApproval: boolean;
}

export interface DataAccessRule {
  category: string;
  allowedRoles: string[];
  allowedUserIds: string[];
}

export interface GovernancePolicy {
  enabled: boolean;
  autonomyLevel: 'disabled' | 'assist' | 'supervised' | 'standard';
  maxDelegationDepth: number | null;
  maxExecutionSeconds: number | null;
  maxWorkflowCredits: number | null;
  budgetTimezone: string;
  businessHours: { enabled: boolean; scope: 'writes' | 'all'; timezone: string; days: number[]; start: string; end: string };
  dataAccessRules: DataAccessRule[];
  approvalRules: ApprovalRule[];
  auditRetentionDays: number;
}

// Only these are accepted back: the server refuses unknown fields.
const POLICY_FIELDS: (keyof GovernancePolicy)[] = [
  'enabled', 'autonomyLevel', 'maxDelegationDepth', 'maxExecutionSeconds', 'maxWorkflowCredits', 'budgetTimezone',
  'businessHours', 'dataAccessRules', 'approvalRules', 'auditRetentionDays',
];

export interface Named {
  id: string;
  name: string;
}

export interface GovernanceCatalog {
  organizationId: string;
  tools: { id: string; integration: string; dataCategory: string }[];
  integrations: string[];
  dataCategories: string[];
  approvalCategories: string[];
  capabilities: Named[];
  agents: Named[];
  roles: string[];
  users: (Named & { email: string })[];
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  category: string;
  approverLevel: 'manager' | 'admin';
  payload: Record<string, unknown>;
  status: string;
  createdAt: string;
  expiresAt: string;
  comment: string;
  workflowId: string;
  requestedByName: string;
  decidedByName: string | null;
  canDecide: boolean;
  canCancel: boolean;
}

export type BudgetScope = 'organization' | 'user' | 'agent' | 'workflow';

export interface BudgetInput {
  scope: BudgetScope;
  scopeId?: string;
  period: 'daily' | 'monthly' | 'total';
  limitCredits: number | null;
  limitTokens: number | null;
  alertThresholdPct: number;
  hardLimit: boolean;
  enabled: boolean;
}

export interface BudgetUsage extends BudgetInput {
  id: string;
  periodKey: string;
  periods: {
    scopeId: string;
    periodKey: string;
    spentCredits: number;
    reservedCredits: number;
    spentTokens: number;
    usedPct: number;
    alerts: number[];
  }[];
}

export interface AuditEvent {
  seq: number;
  eventType: string;
  occurredAt: string;
  actorUserId: string;
  correlationId: string;
  executionId: string;
  parentExecutionId: string;
  agentId: string;
  specialistId: string;
  tool: string;
  category: string;
  outcome: string;
  reason: string;
  details: Record<string, string>;
}

export interface AuditFilters {
  search?: string;
  eventType?: string;
  actorUserId?: string;
  outcome?: string;
  correlationId?: string;
  from?: string;
  to?: string;
}

const data = <T>(request: Promise<{ data: T }>): Promise<T> => request.then((response) => response.data);
const filled = (filters: object) => Object.fromEntries(Object.entries(filters).filter(([, value]) => value));

export const agentGovernanceService = {
  /** Off whenever the server doesn't clearly say otherwise, an older server included. */
  async status(): Promise<GovernanceStatus> {
    try {
      const body = await data<Partial<GovernanceStatus>>(axiosClient.get(`${BASE}/status`));
      return {
        enabled: body?.enabled === true,
        active: body?.active === true,
        canManage: body?.canManage === true,
        canDecide: body?.canDecide === true,
      };
    } catch {
      return { enabled: false, active: false, canManage: false, canDecide: false };
    }
  },

  catalog: () => data<GovernanceCatalog>(axiosClient.get(`${BASE}/catalog`)),
  policy: () => data<GovernancePolicy>(axiosClient.get(`${BASE}/policy`)),
  savePolicy: (policy: GovernancePolicy) =>
    data<GovernancePolicy>(
      axiosClient.put(`${BASE}/policy`, Object.fromEntries(POLICY_FIELDS.map((key) => [key, policy[key]]))),
    ),

  rules: () => data<PermissionRule[]>(axiosClient.get(`${BASE}/permissions`)),
  saveRule: ({ subjectType, subjectId, allow, deny }: PermissionRule) =>
    data(axiosClient.put(`${BASE}/permissions/${subjectType}/${encodeURIComponent(subjectId)}`, { allow, deny })),

  approvals: (view: 'mine' | 'to_decide' | 'all') =>
    data<ApprovalRequest[]>(axiosClient.get(`${BASE}/approvals`, { params: { view } })),
  decide: (id: string, decision: 'approve' | 'reject' | 'request_changes', comment: string) =>
    data<ApprovalRequest>(axiosClient.post(`${BASE}/approvals/${id}/decision`, { decision, comment })),
  cancelApproval: (id: string) => data<ApprovalRequest>(axiosClient.post(`${BASE}/approvals/${id}/cancel`)),

  budgetUsage: () => data<BudgetUsage[]>(axiosClient.get(`${BASE}/budgets/usage`)),
  createBudget: (budget: BudgetInput) => data(axiosClient.post(`${BASE}/budgets`, budget)),
  updateBudget: (id: string, budget: BudgetInput) => data(axiosClient.put(`${BASE}/budgets/${id}`, budget)),
  removeBudget: (id: string) => data(axiosClient.delete(`${BASE}/budgets/${id}`)),

  audit: (filters: AuditFilters, page: number) =>
    data<{ items: AuditEvent[]; total: number; limit: number }>(
      axiosClient.get(`${BASE}/audit`, { params: { ...filled(filters), page, limit: 50 } }),
    ),
  verifyAudit: () => data<{ ok: boolean; checked: number; problems: string[] }>(axiosClient.get(`${BASE}/audit/verify`)),
  async exportAudit(filters: AuditFilters, format: 'csv' | 'json'): Promise<void> {
    try {
      const response = await axiosClient.get<Blob>(`${BASE}/audit/export`, {
        params: { ...filled(filters), format },
        responseType: 'blob',
      });
      const url = URL.createObjectURL(response.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agent-audit.${format}`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      throw await readBlobErrorBody(error);
    }
  },
};
