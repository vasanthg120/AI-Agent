import { JwtPayload } from '../auth/jwt-payload.interface';
import { hiddenInsightKinds } from './insight-access';
import { IntelligenceAccessService } from './intelligence-access.service';

// Margins and vendor bills reach only the people Finance and Vendor
// Profitability are open to, even when someone else sees the whole business.

const org = 'org-1';
const as = (roles: string[], permissions?: string[]) => ({ sub: 'u1', organizationId: org, roles, email: 'x@example.com', permissions }) as JwtPayload;

describe('hiddenInsightKinds', () => {
  it('hides nothing from owners and admins', () => {
    expect(hiddenInsightKinds(as(['owner']))).toEqual([]);
    expect(hiddenInsightKinds(as(['admin']))).toEqual([]);
  });

  it('hides finance findings from someone given only Revenue & Analytics', () => {
    expect(hiddenInsightKinds(as(['agent_user'], ['analytics:view']))).toEqual(['low_margin_quotes', 'overdue_bills']);
  });

  it('opens each finding with its own page', () => {
    expect(hiddenInsightKinds(as(['agent_user'], ['analytics:view', 'finance:view']))).toEqual(['low_margin_quotes']);
    expect(hiddenInsightKinds(as(['agent_user'], ['analytics:view', 'vendors:view']))).toEqual(['overdue_bills']);
  });

  it('never lets a permission list on an ordinary account open them (only AI-role accounts have lists that count)', () => {
    expect(hiddenInsightKinds(as(['manager'], ['finance:view', 'vendors:view']))).toEqual(['low_margin_quotes', 'overdue_bills']);
  });
});

describe('IntelligenceAccessService.viewer', () => {
  const business = { id: org, name: 'Spec', isCurrent: true };
  const scopes = (team: boolean, storeId?: string) => ({
    resolve: async () => ({ businesses: [business], team, storeId }),
    people: async () => [{ id: 'u2' }],
  });

  it('gives owners the whole business with no kind left out', async () => {
    const v = await new IntelligenceAccessService(scopes(true) as never).viewer(as(['owner']));
    expect(v.wholeBusiness).toBe(true);
    expect(v.filter).toEqual({ organizationId: { $in: [org] } });
  });

  it('leaves finance findings out of an analytics viewer’s whole-business filter', async () => {
    const v = await new IntelligenceAccessService(scopes(true) as never).viewer(as(['agent_user'], ['analytics:view']));
    expect(v.wholeBusiness).toBe(true);
    expect(v.filter).toEqual({ organizationId: { $in: [org] }, kind: { $nin: ['low_margin_quotes', 'overdue_bills'] } });
  });

  it('keeps store managers and staff to findings about people, which finance findings never are', async () => {
    const manager = await new IntelligenceAccessService(scopes(true, 'store-1') as never).viewer(as(['manager']));
    expect(manager.filter).toEqual({ organizationId: org, subjectUserId: { $in: ['u2', 'u1'] } });
    const staff = await new IntelligenceAccessService(scopes(false) as never).viewer(as(['user']));
    expect(staff.filter).toEqual({ organizationId: org, subjectUserId: 'u1' });
  });
});
