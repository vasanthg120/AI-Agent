import { Body, Controller, Get, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Feature } from '../common/app-features';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission } from '../common/permissions/permission.decorator';
import { CustomerGrowthService } from './customer-growth.service';
import { ACTIONS, OpportunityAction } from './opportunities';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class UpdateFollowUpDto {
  @IsIn(ACTIONS as unknown as string[])
  action: OpportunityAction;

  @IsOptional() @IsString() @MaxLength(2000) note?: string;
  @IsOptional() @Matches(DAY, { message: 'nextFollowUpOn must be YYYY-MM-DD' }) nextFollowUpOn?: string;
  @IsOptional() @IsString() @MaxLength(64) assigneeId?: string;
  @IsOptional() @IsString() @MaxLength(500) lostReason?: string;
  @IsOptional() @IsString() @MaxLength(64) quotationId?: string;
  @IsOptional() @Matches(DAY, { message: 'expectedOn must be YYYY-MM-DD' }) expectedOn?: string;
}

export class ExpectedReorderDto {
  /** null clears the date set by hand. */
  @ValidateIf((o: ExpectedReorderDto) => o.expectedOn !== null)
  @Matches(DAY, { message: 'expectedOn must be YYYY-MM-DD' })
  expectedOn: string | null;
}

export class AskDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  question: string;
}

export class GrowthSettingsDto {
  @IsOptional() @IsInt() @Min(7) @Max(730) defaultReorderIntervalDays?: number;
  @IsOptional() @IsInt() @Min(2) @Max(20) minOrdersForPrediction?: number;
  @IsOptional() @IsInt() @Min(1) @Max(90) upcomingWindowDays?: number;
  @IsOptional() @IsInt() @Min(30) @Max(1095) notPurchasedRecentlyDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000_000) highValueOpportunityAmount?: number;
  @IsOptional() @IsInt() @Min(0) @Max(14) followUpApproachingDays?: number;
  @IsOptional() @IsInt() @Min(1) @Max(90) reminderRepeatDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) notContactedAfterDays?: number;
  @IsOptional() @IsInt() @Min(1) @Max(90) quotationAwaitingDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) dailyRunHour?: number;
  @IsOptional() @IsBoolean() notificationsEnabled?: boolean;
  @IsOptional() @IsBoolean() notifyManagers?: boolean;
}

const int = (v?: string) => (v === undefined ? undefined : Number.parseInt(v, 10));

// Customer Growth — purchase history, profit & margin, reorder predictions,
// follow-ups and AI sales recommendations on the Customers page. Same audience
// and permission as the Customers page itself (customers.controller.ts);
// every query is scoped to the caller's own organization.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin', 'manager')
@Feature('inquiries')
@Permission('customers')
@Controller('customer-growth')
export class CustomerGrowthController {
  constructor(private growth: CustomerGrowthService) {}

  @Get('dashboard')
  dashboard(@CurrentUser() user: JwtPayload) {
    return this.growth.dashboard(user);
  }

  @Get('settings')
  getSettings(@CurrentUser() user: JwtPayload) {
    return this.growth.getSettings(user);
  }

  @Put('settings')
  @Permission('customers', 'edit')
  saveSettings(@CurrentUser() user: JwtPayload, @Body() body: GrowthSettingsDto) {
    return this.growth.saveSettings(user, body);
  }

  @Get('follow-ups')
  listFollowUps(
    @CurrentUser() user: JwtPayload,
    @Query('view') view?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('mine') mine?: string,
    @Query('assignee') assignee?: string,
  ) {
    return this.growth.listFollowUps(user, { view, page: int(page), pageSize: int(pageSize), search, mine: mine === 'true', assignee });
  }

  @Patch('follow-ups/:id')
  @Permission('customers', 'edit')
  updateFollowUp(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() body: UpdateFollowUpDto) {
    return this.growth.updateFollowUp(user, id, body);
  }

  // Bring the follow-ups in step with the records now (otherwise the daily run does). Never notifies.
  @Post('sync')
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Permission('customers', 'edit')
  sync(@CurrentUser() user: JwtPayload) {
    return this.growth.syncNow(user);
  }

  @Get('customers/:id')
  customer(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.growth.customerIntelligence(user, id, int(page), int(pageSize));
  }

  @Put('customers/:id/expected-reorder')
  @Permission('customers', 'edit')
  setExpectedReorder(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() body: ExpectedReorderDto) {
    return this.growth.setExpectedReorder(user, id, body.expectedOn ?? null);
  }

  // A real, billed AI call — same per-employee switch as the chat; cached until the facts change.
  @Post('customers/:id/recommendations/insight')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Permission('customers', 'view')
  insight(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('refresh') refresh?: string) {
    return this.growth.recommendationInsight(user, id, refresh === 'true');
  }

  // A real, billed AI call: one question about one customer, answered from their records only.
  @Post('customers/:id/ask')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Permission('customers', 'view')
  ask(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() body: AskDto) {
    return this.growth.ask(user, id, body.question);
  }
}
