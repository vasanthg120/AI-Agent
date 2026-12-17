import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { CrmIntegrationsModule } from '../crm-integrations/crm-integrations.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { HubspotCallbackController, HubspotController } from './hubspot.controller';
import { HubspotSyncService } from './hubspot-sync.service';
import { HubspotService } from './hubspot.service';

@Module({
  imports: [HttpModule.register({ timeout: 30_000 }), AuthModule, AuditModule, IntegrationsModule, CrmIntegrationsModule],
  controllers: [HubspotController, HubspotCallbackController],
  providers: [HubspotService, HubspotSyncService],
  exports: [HubspotService, HubspotSyncService],
})
export class HubspotModule {}
