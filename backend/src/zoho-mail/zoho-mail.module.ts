import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import {
  ZohoMailConnection,
  ZohoMailConnectionSchema,
  ZohoMailOAuthState,
  ZohoMailOAuthStateSchema,
} from './schemas/zoho-mail-connection.schema';
import { ZohoMailController } from './zoho-mail.controller';
import { ZohoMailService } from './zoho-mail.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ZohoMailConnection.name, schema: ZohoMailConnectionSchema },
      { name: ZohoMailOAuthState.name, schema: ZohoMailOAuthStateSchema },
    ]),
    HttpModule.register({ timeout: 15_000 }),
    AuthModule,
    AuditModule,
    IntegrationsModule,
  ],
  controllers: [ZohoMailController],
  providers: [ZohoMailService],
  // Read by customer-automation/ (Customer Intelligence mail metadata sync) for a live token only.
  exports: [ZohoMailService],
})
export class ZohoMailModule {}
