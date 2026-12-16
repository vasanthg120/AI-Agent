import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { CrmModule } from '../crm/crm.module';
import { CustomerIntelligenceModule } from '../customer-intelligence/customer-intelligence.module';
import { GmailModule } from '../gmail/gmail.module';
import { ZohoMailModule } from '../zoho-mail/zoho-mail.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AccountingPaymentsService } from './accounting-payments.service';
import { CustomerAutomationController } from './customer-automation.controller';
import { FollowUpAutomationService } from './follow-up-automation.service';
import { GmailCustomerSyncService } from './gmail-customer-sync.service';
import { ZohoCustomerSyncService } from './zoho-customer-sync.service';
import { JobAutomationService } from './job-automation.service';
import { RemittanceService } from './remittance.service';
import { SyncStatusService } from './sync-status.service';

// Customer Intelligence automation (additive, isolated): accounting-ledger payment sync (Xero / Zoho Books / MYOB),
// Gmail metadata sync, remittance verification, and the follow-up → Tasks automation. Everything it writes is either
// its own collections or goes through existing services (QuotePaymentsService for a verified remittance, the customer
// tasks collection in the same shape the Tasks tab uses). It reads customers only through CustomerDirectoryService.
// One-directional: it imports CrmModule and CustomerIntelligenceModule, and nothing imports it back (CrmModule already
// imports CustomerIntelligenceModule, so this could not live inside either without a cycle).
@Module({
  imports: [HttpModule.register({ timeout: 30_000 }), AuthModule, AuditModule, IntegrationsModule, CrmModule, CustomerIntelligenceModule, GmailModule, ZohoMailModule],
  controllers: [CustomerAutomationController],
  providers: [AccountingPaymentsService, GmailCustomerSyncService, ZohoCustomerSyncService, RemittanceService, FollowUpAutomationService, SyncStatusService, JobAutomationService],
})
export class CustomerAutomationModule {}
