import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { PantherasPosSyncService } from './pantheras-pos-sync.service';
import { PantherasPosController } from './pantheras-pos.controller';
import { PantherasPosService } from './pantheras-pos.service';
import { PantherasPosPayment, PantherasPosPaymentSchema } from './schemas/pantheras-pos-payment.schema';
import { PantherasPosSyncState, PantherasPosSyncStateSchema } from './schemas/pantheras-pos-sync-state.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: PantherasPosPayment.name, schema: PantherasPosPaymentSchema },
      { name: PantherasPosSyncState.name, schema: PantherasPosSyncStateSchema },
    ]),
    HttpModule.register({ timeout: 20_000 }),
    AuthModule,
    IntegrationsModule,
    ChatModule,
  ],
  controllers: [PantherasPosController],
  providers: [PantherasPosService, PantherasPosSyncService],
  // The Customers page's "Sync now" (customer-directory.service.ts).
  exports: [PantherasPosSyncService],
})
export class PantherasPosModule {}
