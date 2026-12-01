import { Module } from '@nestjs/common';
import { LangfuseModule } from '../langfuse/langfuse.module';
import { AgentMonitoringController, AgentMonitoringStatusController } from './agent-monitoring.controller';
import { CostAnalyticsService } from './cost-analytics.service';
import { ExecutionMonitorService } from './execution-monitor.service';
import { FailureAnalyticsService } from './failure-analytics.service';
import { MonitoringData } from './monitoring.data';
import { ObservabilityService } from './observability.service';
import { PerformanceAnalyticsService } from './performance-analytics.service';
import { StreamTelemetryController, StreamTelemetryService } from './telemetry/stream-telemetry.controller';

// The admin API is read-only. It registers no model; python-agent, which writes
// the monitoring collections, creates their indexes. The one write route here is
// the browser's disconnect report. Backend failures are written by ./ingest, its
// own module.
@Module({
  imports: [LangfuseModule],
  controllers: [AgentMonitoringStatusController, AgentMonitoringController, StreamTelemetryController],
  providers: [
    MonitoringData,
    ExecutionMonitorService,
    PerformanceAnalyticsService,
    CostAnalyticsService,
    FailureAnalyticsService,
    ObservabilityService,
    StreamTelemetryService,
  ],
})
export class AgentMonitoringModule {}
