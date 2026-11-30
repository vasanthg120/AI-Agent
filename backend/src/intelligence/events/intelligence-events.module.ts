import { Global, Module } from '@nestjs/common';
import { IntelligenceEventsService } from './intelligence-events.service';

// Global so any module (Call Copilot, the inbox, tasks) can publish an event
// without importing the intelligence layer itself, which reads from all of them.
@Global()
@Module({
  providers: [IntelligenceEventsService],
  exports: [IntelligenceEventsService],
})
export class IntelligenceEventsModule {}
