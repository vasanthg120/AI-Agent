import { Injectable } from '@nestjs/common';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { TeamScopeService } from '../team-activity/team-scope.service';
import { hiddenInsightKinds } from './insight-access';

// Who sees which of Haive's findings. The same rule as every team view
// (TeamScopeService, decided 2026-11-12):
//  - a business's owner and admins (and anyone given Revenue & Analytics): all
//    of it, and the Main Account owner every business;
//  - a store manager: what is about the people of their store;
//  - everyone else: only what is about them (their own calls, their own tasks).
// Margins and vendor bills are left out for anyone Finance / Vendor
// Profitability isn't open to (insight-access.ts), even with whole-business access.
// The filter is applied in the query itself, so nothing outside it is ever read.

export interface Viewer {
  filter: Record<string, unknown>;
  // Sees whole businesses (their figures, every person).
  wholeBusiness: boolean;
  organizationIds: string[];
  businessNames: Map<string, string>;
}

@Injectable()
export class IntelligenceAccessService {
  constructor(private scopes: TeamScopeService) {}

  async viewer(caller: JwtPayload): Promise<Viewer> {
    const scope = await this.scopes.resolve(caller);
    const businessNames = new Map(scope.businesses.map((b) => [b.id, b.name]));
    const organizationIds = scope.businesses.map((b) => b.id);
    if (scope.team && !scope.storeId) {
      const hidden = hiddenInsightKinds(caller);
      return {
        filter: { organizationId: { $in: organizationIds }, ...(hidden.length ? { kind: { $nin: hidden } } : {}) },
        wholeBusiness: true,
        organizationIds,
        businessNames,
      };
    }
    if (scope.team && scope.storeId) {
      const current = scope.businesses.find((b) => b.isCurrent) ?? scope.businesses[0];
      const people = await this.scopes.people(scope, current);
      return {
        filter: { organizationId: current.id, subjectUserId: { $in: [...new Set([...people.map((p) => p.id), caller.sub])] } },
        wholeBusiness: false,
        organizationIds: [current.id],
        businessNames,
      };
    }
    return { filter: { organizationId: caller.organizationId, subjectUserId: caller.sub }, wholeBusiness: false, organizationIds: [caller.organizationId], businessNames };
  }
}
