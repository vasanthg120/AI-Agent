import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AnalyticsDashboardModule } from '../analytics-dashboard/analytics-dashboard.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { BusinessIntelligenceModule } from '../business-intelligence/business-intelligence.module';
import { ChatModule } from '../chat/chat.module';
import { CrmModule } from '../crm/crm.module';
import { Deal, DealSchema } from '../crm/schemas/deal.schema';
import { Quote, QuoteSchema } from '../crm/schemas/quote.schema';
import { DealInsightModule } from '../deal-insight/deal-insight.module';
import { EmailIntelligenceModule } from '../email-intelligence/email-intelligence.module';
import { FinanceDocument, FinanceDocumentSchema } from '../finance/schemas/finance-document.schema';
import { TeamActivityModule } from '../team-activity/team-activity.module';
import { TeamScopeModule } from '../team-activity/team-scope.module';
import { ActionsService } from './actions.service';
import { AgentRunsService } from './agent-runs.service';
import { IntelligenceAccessService } from './intelligence-access.service';
import { IntelligenceController } from './intelligence.controller';
import { IntelligenceNotifierService } from './intelligence-notifier.service';
import { InsightsService } from './insights.service';
import { IntelligenceOrchestratorService } from './orchestrator.service';
import { SignalsService } from './signals.service';

// Haive's background intelligence: agents that watch each business, findings
// kept and resolved on their own, and the Action Center. Reads from the CRM,
// the inbox, calls and tasks; nothing it imports imports it back (events come
// in through the global IntelligenceEventsModule).
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Deal.name, schema: DealSchema },
      { name: Quote.name, schema: QuoteSchema },
      // Read only: overdue vendor bills for the finance agent.
      { name: FinanceDocument.name, schema: FinanceDocumentSchema },
    ]),
    AuthModule,
    AuditModule,
    ChatModule,
    CrmModule,
    AnalyticsDashboardModule,
    EmailIntelligenceModule,
    TeamActivityModule,
    TeamScopeModule,
    DealInsightModule,
    // Vendor Profitability's margin calculation, for the finance agent (BusinessIntelligenceModule never imports this module).
    BusinessIntelligenceModule,
  ],
  controllers: [IntelligenceController],
  providers: [SignalsService, InsightsService, ActionsService, AgentRunsService, IntelligenceAccessService, IntelligenceNotifierService, IntelligenceOrchestratorService],
  exports: [InsightsService, IntelligenceAccessService],
})
export class IntelligenceModule {}
