import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import configuration from './config/configuration';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { SubAccountsModule } from './sub-accounts/sub-accounts.module';
import { TeamActivityModule } from './team-activity/team-activity.module';
import { DealInsightModule } from './deal-insight/deal-insight.module';
import { UsersModule } from './users/users.module';
import { ChatModule } from './chat/chat.module';
import { DocumentsModule } from './documents/documents.module';
import { CrmModule } from './crm/crm.module';
import { OutlookModule } from './outlook/outlook.module';
import { GmailModule } from './gmail/gmail.module';
import { MetaModule } from './meta/meta.module';
import { ZohoMailModule } from './zoho-mail/zoho-mail.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { StoreSettingsModule } from './store-settings/store-settings.module';
import { AgentRolesModule } from './agent-roles/agent-roles.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { GamificationModule } from './gamification/gamification.module';
import { NotificationsModule } from './notifications/notifications.module';
import { TimelineModule } from './timeline/timeline.module';
import { CommandCenterModule } from './command-center/command-center.module';
import { FinanceModule } from './finance/finance.module';
import { VoiceModule } from './voice/voice.module';
import { PlivoModule } from './plivo/plivo.module';
import { TwilioModule } from './twilio/twilio.module';
import { CallingModule } from './calling/calling.module';
import { DataSourcesModule } from './data-sources/data-sources.module';
import { GorillaDashModule } from './gorilladash/gorilladash.module';
import { ZapierModule } from './zapier/zapier.module';
import { CrmIntegrationsModule } from './crm-integrations/crm-integrations.module';
import { ZohoModule } from './zoho/zoho.module';
import { ZohoBooksModule } from './zohobooks/zohobooks.module';
import { XeroModule } from './xero/xero.module';
import { SquareModule } from './square/square.module';
import { HubspotModule } from './hubspot/hubspot.module';
import { PantherasPosModule } from './pantheras-pos/pantheras-pos.module';
import { LangfuseModule } from './langfuse/langfuse.module';
import { ZohoPayrollModule } from './zohopayroll/zohopayroll.module';
import { MyobModule } from './myob/myob.module';
import { SalesforceModule } from './salesforce/salesforce.module';
import { CustomerIntelligenceModule } from './customer-intelligence/customer-intelligence.module';
import { CustomerGrowthModule } from './customer-growth/customer-growth.module';
import { CustomerAutomationModule } from './customer-automation/customer-automation.module';
import { CloudFilesModule } from './cloud-files/cloud-files.module';
import { CallCopilotModule } from './call-copilot/call-copilot.module';
import { BusinessKnowledgeModule } from './business-knowledge/business-knowledge.module';
import { EmailIntelligenceModule } from './email-intelligence/email-intelligence.module';
import { EmailSlaModule } from './email-sla/email-sla.module';
import { EmailFollowUpModule } from './email-follow-up/email-follow-up.module';
import { HomeDashboardModule } from './home-dashboard/home-dashboard.module';
import { AnalyticsDashboardModule } from './analytics-dashboard/analytics-dashboard.module';
import { AssistantModule } from './assistant/assistant.module';
import { IntelligenceEventsModule } from './intelligence/events/intelligence-events.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { RoyaltyModule } from './royalty/royalty.module';
import { ReportingModule } from './reporting/reporting.module';
import { VendorsModule } from './vendors/vendors.module';
import { StatusDefinitionsModule } from './status-definitions/status-definitions.module';
import { BusinessIntelligenceModule } from './business-intelligence/business-intelligence.module';
import { MailModule } from './mail/mail.module';
import { WorkAutomationModule } from './work-automation/work-automation.module';
import { AgentWorkflowsModule } from './agent-workflows/agent-workflows.module';
import { AgentGovernanceModule } from './agent-governance/agent-governance.module';
import { AgentMonitoringModule } from './agent-monitoring/agent-monitoring.module';
import { FailureIngestModule } from './agent-monitoring/ingest/failure-ingest.module';
import { EncryptionModule } from './common/encryption/encryption.module';
import { PaymentEventsModule } from './common/payments/payment-events';
import { SessionsModule } from './sessions/sessions.module';
import { ApiTokensModule } from './api-tokens/api-tokens.module';
import { BillingModule } from './billing/billing.module';
import { AiUsageModule } from './ai-usage/ai-usage.module';
import { ProviderFinanceModule } from './provider-finance/provider-finance.module';
import { LiveDataModule } from './live-data/live-data.module';
import { BrandingModule } from './branding/branding.module';
import { PartnersModule } from './partners/partners.module';
import { PartnerAdminModule } from './partner-admin/partner-admin.module';
import { ContactModule } from './contact/contact.module';
import { HealthController } from './health/health.controller';
import { ModulePermissionInterceptor } from './common/permissions/module-permission.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>('mongoUri'),
      }),
    }),
    ScheduleModule.forRoot(),
    // App-wide default: 60 requests/minute per IP. Per-route overrides via
    // @Throttle() (see AuthController's tighter login/register limit) or
    // @SkipThrottle() (see HealthController).
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]),
    EncryptionModule,
    PaymentEventsModule,
    MailModule,
    AuthModule,
    OrganizationsModule,
    SubAccountsModule,
    TeamActivityModule,
    DealInsightModule,
    UsersModule,
    ChatModule,
    DocumentsModule,
    CrmModule,
    OutlookModule,
    GmailModule,
    ZohoMailModule,
    MetaModule,
    IntegrationsModule,
    StoreSettingsModule,
    AgentRolesModule,
    DashboardModule,
    NotificationsModule,
    GamificationModule,
    TimelineModule,
    CommandCenterModule,
    FinanceModule,
    VoiceModule,
    PlivoModule,
    TwilioModule,
    CallingModule,
    DataSourcesModule,
    GorillaDashModule,
    ZapierModule,
    CrmIntegrationsModule,
    ZohoModule,
    ZohoBooksModule,
    ZohoPayrollModule,
    XeroModule,
    SquareModule,
    HubspotModule,
    PantherasPosModule,
    MyobModule,
    SalesforceModule,
    LangfuseModule,
    CustomerIntelligenceModule,
    CustomerGrowthModule,
    CustomerAutomationModule,
    CloudFilesModule,
    CallCopilotModule,
    BusinessKnowledgeModule,
    EmailIntelligenceModule,
    EmailSlaModule,
    EmailFollowUpModule,
    HomeDashboardModule,
    AnalyticsDashboardModule,
    AssistantModule,
    // Haive's background agents, findings and the Action Center (events arrive through the global events module).
    IntelligenceEventsModule,
    IntelligenceModule,
    RoyaltyModule,
    ReportingModule,
    VendorsModule,
    StatusDefinitionsModule,
    BusinessIntelligenceModule,
    BillingModule,
    AiUsageModule,
    ProviderFinanceModule,
    LiveDataModule,
    // Registers a global audit-logging interceptor (see AuditModule) in
    // addition to its own admin-only GET /audit-logs viewer.
    AuditModule,
    SessionsModule,
    ApiTokensModule,
    WorkAutomationModule,
    AgentWorkflowsModule,
    AgentGovernanceModule,
    AgentMonitoringModule,
    FailureIngestModule,
    // White-label & co-branding, industry templates, organization AI configuration, custom domains.
    BrandingModule,
    PartnersModule,
    PartnerAdminModule,
    // The public website's Contact Us form (no sign-in).
    ContactModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Holds people with their own page & action permissions to them on every route (common/permissions).
    { provide: APP_INTERCEPTOR, useClass: ModulePermissionInterceptor },
  ],
})
export class AppModule {}
