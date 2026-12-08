import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { BillingModule } from '../billing/billing.module';
import { GmailConnection, GmailConnectionSchema } from '../gmail/schemas/gmail-connection.schema';
import { MailModule } from '../mail/mail.module';
import { OutlookConnection, OutlookConnectionSchema } from '../outlook/schemas/outlook-connection.schema';
import { Organization, OrganizationSchema } from '../organizations/schemas/organization.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { UsersModule } from '../users/users.module';
import { CalendarTaskAdapter } from './adapters/calendar-task.adapter';
import { CrmTaskAdapter } from './adapters/crm-task.adapter';
import { EmailTaskAdapter } from './adapters/email-task.adapter';
import { GmailActionsSource, GmailTaskAdapter, HttpGmailActionsSource } from './adapters/gmail-task.adapter';
import { HaiveTaskAdapter } from './adapters/haive-task.adapter';
import { MongoRecordReader, RecordReader, SOURCE_ADAPTERS } from './adapters/task-source-adapter';
import { AutomationConfigService } from './automation-config.service';
import { EodAiClient } from './eod-ai.client';
import { EodDeliveryService } from './eod-delivery.service';
import { EodRecipientResolver } from './eod-recipient.resolver';
import { EodReportService } from './eod-report.service';
import { IdentityService } from './identity.service';
import { IntegrationStatusService } from './integration-status.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { AutomationConfig, AutomationConfigSchema } from './schemas/automation-config.schema';
import { EodDelivery, EodDeliverySchema } from './schemas/eod-delivery.schema';
import { EodReport, EodReportSchema } from './schemas/eod-report.schema';
import { ExternalIdentity, ExternalIdentitySchema } from './schemas/external-identity.schema';
import { WorkSyncRun, WorkSyncRunSchema, WorkSyncState, WorkSyncStateSchema } from './schemas/work-sync.schema';
import { WorkTaskEvent, WorkTaskEventSchema } from './schemas/work-task-event.schema';
import { WorkTaskReason, WorkTaskReasonSchema } from './schemas/work-task-reason.schema';
import { WorkTask, WorkTaskSchema } from './schemas/work-task.schema';
import { TaskQueryService } from './task-query.service';
import { TaskReasonService } from './task-reason.service';
import { TaskSyncService } from './task-sync.service';
import { TeamDashboardService } from './team-dashboard.service';
import { WorkAccessService } from './work-access.service';
import { WorkAutomationController } from './work-automation.controller';
import { WorkSchedulerService } from './work-scheduler.service';
import { VerifiedRewardsService } from './verified-rewards.service';
import { GamificationModule } from '../gamification/gamification.module';
import { WorkController } from './work.controller';

// Automatic To-Do & EOD. Additive module: it reads existing CRM / email data
// through RecordReader (no imports of those modules) and never writes to the
// existing DailyReport / /tasks collections.
//
// The source registry: SOURCE_ADAPTERS lists every platform that can feed the
// To-Do (CRM data sources, Outlook mail, Gmail, Microsoft calendar, Haive tasks).
// Sync, To-Do, EOD and dashboards discover sources from it. To add a platform:
// implement TaskSourceAdapter and add it to the factory below. Nothing else changes.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ExternalIdentity.name, schema: ExternalIdentitySchema },
      { name: WorkTask.name, schema: WorkTaskSchema },
      { name: WorkTaskEvent.name, schema: WorkTaskEventSchema },
      { name: WorkTaskReason.name, schema: WorkTaskReasonSchema },
      { name: WorkSyncRun.name, schema: WorkSyncRunSchema },
      { name: WorkSyncState.name, schema: WorkSyncStateSchema },
      { name: AutomationConfig.name, schema: AutomationConfigSchema },
      { name: EodReport.name, schema: EodReportSchema },
      { name: EodDelivery.name, schema: EodDeliverySchema },
      { name: User.name, schema: UserSchema },
      { name: Organization.name, schema: OrganizationSchema },
      { name: GmailConnection.name, schema: GmailConnectionSchema },
      { name: OutlookConnection.name, schema: OutlookConnectionSchema },
    ]),
    HttpModule.register({ timeout: 60_000 }),
    AuthModule,
    UsersModule,
    BillingModule,
    MailModule,
    NotificationsModule,
    GamificationModule,
  ],
  controllers: [WorkController, WorkAutomationController],
  providers: [
    { provide: RecordReader, useClass: MongoRecordReader },
    CrmTaskAdapter,
    EmailTaskAdapter,
    { provide: GmailActionsSource, useClass: HttpGmailActionsSource },
    GmailTaskAdapter,
    HaiveTaskAdapter,
    CalendarTaskAdapter,
    {
      provide: SOURCE_ADAPTERS,
      useFactory: (crm: CrmTaskAdapter, haive: HaiveTaskAdapter, email: EmailTaskAdapter, gmail: GmailTaskAdapter, calendar: CalendarTaskAdapter) => [crm, haive, email, gmail, calendar],
      inject: [CrmTaskAdapter, HaiveTaskAdapter, EmailTaskAdapter, GmailTaskAdapter, CalendarTaskAdapter],
    },
    IdentityService,
    AutomationConfigService,
    TaskSyncService,
    TaskQueryService,
    TaskReasonService,
    IntegrationStatusService,
    WorkAccessService,
    TeamDashboardService,
    EodAiClient,
    EodReportService,
    EodRecipientResolver,
    EodDeliveryService,
    WorkSchedulerService,
    VerifiedRewardsService,
  ],
  exports: [IdentityService, TaskSyncService, EodReportService, AutomationConfigService],
})
export class WorkAutomationModule {}
