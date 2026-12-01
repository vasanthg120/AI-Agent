import { Module } from '@nestjs/common';
import { AuditTrailService } from './audit-trail.service';
import { BudgetGovernanceService } from './budget-governance.service';

// The parts other modules use (billing, for spending limits). They need only the
// database connection, so importing this can't make a cycle.
@Module({
  providers: [AuditTrailService, BudgetGovernanceService],
  exports: [AuditTrailService, BudgetGovernanceService],
})
export class GovernanceCoreModule {}
