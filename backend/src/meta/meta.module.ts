import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { MetaGraphClient } from './meta-graph.client';
import { MetaPlatformCallbacksService } from './meta-platform-callbacks.service';
import { MetaWebhookService } from './meta-webhook.service';
import { MetaWhatsappService } from './meta-whatsapp.service';
import { MetaAdminController, MetaController, MetaPlatformCallbacksController, MetaWebhookController } from './meta.controller';
import {
  MetaAppConfig,
  MetaAppConfigSchema,
  MetaBusinessAsset,
  MetaBusinessAssetSchema,
  MetaDeletionRequest,
  MetaDeletionRequestSchema,
  MetaOAuthState,
  MetaOAuthStateSchema,
  MetaOrganizationConnection,
  MetaOrganizationConnectionSchema,
  MetaWebhookEvent,
  MetaWebhookEventSchema,
  MetaWebhookSubscription,
  MetaWebhookSubscriptionSchema,
} from './schemas/meta.schemas';

/**
 * Meta Business integrations (WhatsApp, Pages, Messenger, Instagram, Threads, Ads, Lead Ads, Catalog). Additive: it
 * reads nothing from, and changes nothing in, the existing integrations module. EncryptionService is provided globally.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: MetaAppConfig.name, schema: MetaAppConfigSchema },
      { name: MetaOrganizationConnection.name, schema: MetaOrganizationConnectionSchema },
      { name: MetaBusinessAsset.name, schema: MetaBusinessAssetSchema },
      { name: MetaWebhookSubscription.name, schema: MetaWebhookSubscriptionSchema },
      { name: MetaWebhookEvent.name, schema: MetaWebhookEventSchema },
      { name: MetaOAuthState.name, schema: MetaOAuthStateSchema },
      { name: MetaDeletionRequest.name, schema: MetaDeletionRequestSchema },
    ]),
    HttpModule.register({ timeout: 15_000 }),
    AuthModule,
    AuditModule,
  ],
  controllers: [MetaAdminController, MetaController, MetaWebhookController, MetaPlatformCallbacksController],
  providers: [MetaGraphClient, MetaConfigService, MetaConnectionsService, MetaWebhookService, MetaWhatsappService, MetaPlatformCallbacksService],
  exports: [MetaConnectionsService, MetaWhatsappService],
})
export class MetaModule {}
