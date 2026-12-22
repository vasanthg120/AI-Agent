import type { JwtPayload } from '../auth/jwt-payload.interface';
import { holdsPermission, isPermissionManaged } from '../common/permissions/permission.decorator';
import type { InsightKind } from './insight.types';

/**
 * Findings built from figures of a page fewer people may open than see the
 * whole business, and that page's module. Revenue & Analytics gives a person
 * every other finding of a business, but margins and vendor bills stay with
 * the people Finance and Vendor Profitability are open to: owners, admins and
 * anyone given that page (the same rule as their routes). python-agent
 * app/tools/insights_tool.py keeps the same list.
 */
export const RESTRICTED_INSIGHT_KINDS: Partial<Record<InsightKind, 'finance' | 'vendors'>> = {
  low_margin_quotes: 'vendors',
  overdue_bills: 'finance',
};

/** The kinds of findings the caller may not see, whatever else they see. */
export function hiddenInsightKinds(caller: Pick<JwtPayload, 'roles' | 'permissions'>): InsightKind[] {
  const roles = caller.roles ?? [];
  if (roles.includes('owner') || roles.includes('admin')) return [];
  return (Object.entries(RESTRICTED_INSIGHT_KINDS) as [InsightKind, string][])
    .filter(([, module]) => !(isPermissionManaged(caller) && holdsPermission(caller, module, 'view')))
    .map(([kind]) => kind);
}
