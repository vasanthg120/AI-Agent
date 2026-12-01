// Phase 6: enterprise agent governance. python-agent (app/agent/governance)
// enforces permissions, policy and approvals at execution time and reads the
// same collections. This side manages them and enforces budgets in billing.
//
// The collections are shared with Python, so they are used through the driver:
// a Mongoose schema would silently drop a field only the other side knows.

import { GOVERNANCE_CATALOG } from './governance-catalog';

export const POLICIES = 'agent_governance_policies';
export const RULES = 'agent_permission_rules';
export const APPROVALS = 'agent_approvals';
export const AUDIT_EVENTS = 'agent_audit_events';
export const AUDIT_HEADS = 'agent_audit_heads';
export const AUDIT_CHECKPOINTS = 'agent_audit_checkpoints';
export const BUDGETS = 'governance_budgets';
export const BUDGET_COUNTERS = 'governance_budget_counters';

export const CATALOG = GOVERNANCE_CATALOG;
export const TOOL_IDS = Object.keys(GOVERNANCE_CATALOG.tools);

export const AUTONOMY_LEVELS = ['disabled', 'assist', 'supervised', 'standard'] as const;
export const APPROVER_LEVELS = ['manager', 'admin'] as const;
export type ApproverLevel = (typeof APPROVER_LEVELS)[number];

export const SUBJECT_TYPES = ['organization', 'role', 'user', 'agent'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];
export const RESOURCE_TYPES = ['agents', 'capabilities', 'tools', 'integrations'] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];
export const GOVERNED_ROLES = ['owner', 'admin', 'manager', 'consultant', 'user', 'agent_user'] as const;
export const BUILT_IN_AGENTS = ['default', 'store_manager', 'sales_consultant'] as const;

export const BUDGET_SCOPES = ['organization', 'user', 'agent', 'workflow', 'provider'] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];
export const BUDGET_PERIODS = ['daily', 'monthly', 'total'] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];
// Provider names are shown to platform administrators only (see
// billing.controller.ts), so an organization can't manage provider budgets.
export const ORGANIZATION_BUDGET_SCOPES: BudgetScope[] = ['organization', 'user', 'agent', 'workflow'];

export const DEFAULT_RETENTION_DAYS = 365;
export const MIN_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 2555;

/** The platform switch. Read each time so a test can set it. */
export function governanceEnabled(): boolean {
  return ['1', 'true', 'yes'].includes((process.env.AGENT_GOVERNANCE_ENABLED ?? '').trim().toLowerCase());
}
