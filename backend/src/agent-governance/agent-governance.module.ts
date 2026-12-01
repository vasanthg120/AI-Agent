import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { UsersModule } from '../users/users.module';
import { AgentGovernanceAdminController } from './agent-governance-admin.controller';
import { AgentApprovalsController, AgentGovernanceController, AgentGovernanceStatusController } from './agent-governance.controller';
import { ApprovalsService } from './approvals.service';
import { BudgetsAdminService } from './budgets-admin.service';
import { GovernanceCoreModule } from './governance-core.module';
import { GovernanceNotificationsService } from './governance-notifications.service';
import { GovernancePolicyService } from './governance-policy.service';

@Module({
  imports: [GovernanceCoreModule, AuthModule, UsersModule, NotificationsModule],
  controllers: [
    AgentGovernanceStatusController,
    // Before the controller below: "approvals" must not be taken for one of its paths.
    AgentApprovalsController,
    AgentGovernanceController,
    AgentGovernanceAdminController,
  ],
  providers: [GovernancePolicyService, ApprovalsService, BudgetsAdminService, GovernanceNotificationsService],
})
export class AgentGovernanceModule {}
