// The Phase 7 monitoring API. HaiVE platform administrators only (the separate
// AdminAccount login, as for AI usage and provider finance): it shows every
// organization's executions and provider costs, so no customer account, owner
// included, can reach it. All routes are reads.

import {
  BadRequestException,
  CanActivate,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  PipeTransform,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { CostAnalyticsService } from './cost-analytics.service';
import {
  AnalyticsQueryDto,
  CostQueryDto,
  EXECUTION_ID,
  ExecutionDetailQueryDto,
  ExecutionListQueryDto,
  FailureQueryDto,
  TraceListQueryDto,
} from './dto/monitoring-query.dto';
import { ExecutionMonitorService } from './execution-monitor.service';
import { FailureAnalyticsService } from './failure-analytics.service';
import { monitoringEnabled } from './monitoring.constants';
import { ObservabilityService } from './observability.service';
import { PerformanceAnalyticsService } from './performance-analytics.service';

@Injectable()
export class MonitoringEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!monitoringEnabled()) throw new NotFoundException('Agent monitoring isn’t enabled.');
    return true;
  }
}

@Injectable()
export class ExecutionIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!EXECUTION_ID.test(value)) throw new BadRequestException('Invalid execution id');
    return value;
  }
}

@Injectable()
export class ErrorIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^err-[0-9a-f]{32}$/.test(value)) throw new BadRequestException('Invalid error id');
    return value;
  }
}

/** Answers with the feature off too, so the screen can say so. */
@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller('agent-monitoring/admin')
export class AgentMonitoringStatusController {
  @Get('status')
  status() {
    return { enabled: monitoringEnabled() };
  }
}

// The admin login first: someone without it learns nothing from the switch.
@UseGuards(AdminJwtAuthGuard, MonitoringEnabledGuard)
@PermissionExempt('platform')
@Controller('agent-monitoring/admin')
export class AgentMonitoringController {
  constructor(
    private readonly executions: ExecutionMonitorService,
    private readonly performanceAnalytics: PerformanceAnalyticsService,
    private readonly costs: CostAnalyticsService,
    private readonly failures: FailureAnalyticsService,
    private readonly observability: ObservabilityService,
  ) {}

  @Get('executions')
  list(@Query() query: ExecutionListQueryDto) {
    return this.executions.list(query);
  }

  // Before ':executionId'.
  @Get('executions/overview')
  overview(@Query() query: ExecutionListQueryDto) {
    return this.executions.overview(query);
  }

  @Get('executions/:executionId')
  detail(@Param('executionId', ExecutionIdPipe) executionId: string, @Query() query: ExecutionDetailQueryDto) {
    return this.executions.detail(executionId, query);
  }

  @Get('performance')
  performance(@Query() query: AnalyticsQueryDto) {
    return this.performanceAnalytics.summary(query);
  }

  @Get('costs')
  cost(@Query() query: CostQueryDto) {
    return this.costs.summary(query);
  }

  @Get('costs/reconciliation')
  reconciliation(@Query() query: CostQueryDto) {
    return this.costs.reconcile(query);
  }

  @Get('failures/summary')
  failureSummary(@Query() query: FailureQueryDto) {
    return this.failures.summary(query);
  }

  @Get('failures')
  failureList(@Query() query: FailureQueryDto) {
    return this.failures.list(query);
  }

  @Get('failures/:errorId')
  failureDetail(@Param('errorId', ErrorIdPipe) errorId: string) {
    return this.failures.detail(errorId);
  }

  @Get('observability')
  observabilitySummary(@Query() query: TraceListQueryDto) {
    return this.observability.summary(query);
  }

  @Get('observability/traces')
  traces(@Query() query: TraceListQueryDto) {
    return this.observability.traces(query);
  }
}
