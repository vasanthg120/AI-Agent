import { BadRequestException, Body, Controller, Get, Optional, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Feature } from '../common/app-features';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Permission } from '../common/permissions/permission.decorator';
import { ACCOUNTING_PROVIDERS, AccountingProvider } from '../customer-intelligence/accounting-payments';
import { AccountingPaymentsService } from './accounting-payments.service';
import { FollowUpAutomationService } from './follow-up-automation.service';
import { GmailCustomerSyncService } from './gmail-customer-sync.service';
import { ZohoCustomerSyncService } from './zoho-customer-sync.service';
import { JobAutomationService } from './job-automation.service';
import { RemittanceService } from './remittance.service';
import { RemittanceAction } from './remittance';
import { SyncStatusService } from './sync-status.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class RemittanceDetailsDto {
  @IsOptional() @IsString() @MaxLength(64) quoteId?: string;
  @IsOptional() @IsString() @MaxLength(80) invoiceNumber?: string;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  @IsOptional() @Matches(/^[A-Za-z]{3}$/, { message: 'currency must be a 3-letter code' }) currency?: string;
  @IsOptional() @Matches(DAY, { message: 'paymentDate must be YYYY-MM-DD' }) paymentDate?: string;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class RemittanceEvidenceDto {
  @IsIn(['customer_file', 'job_file', 'provider_reference']) kind: 'customer_file' | 'job_file' | 'provider_reference';
  @IsOptional() @IsString() @MaxLength(64) fileId?: string;
  @IsOptional() @IsString() @MaxLength(64) jobId?: string;
  @IsOptional() @IsString() @MaxLength(500) reference?: string;
}

export class RemittanceActionDto {
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

export class AutomationSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(23) startHour?: number;
  @IsOptional() @IsInt() @Min(1) @Max(24) endHour?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true }) workDays?: number[];
  @IsOptional() @IsArray() @ArrayMaxSize(366) @Matches(DAY, { each: true }) holidays?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsString({ each: true }) suppressedEmails?: string[];
  @IsOptional() @IsBoolean() assignToRep?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(1000) maxTasksPerRun?: number;
}

export class JobAutomationSettingsDto {
  @IsBoolean() enabled: boolean;
}

export class OptOutDto {
  @IsBoolean() optedOut: boolean;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

const ACTIONS: RemittanceAction[] = ['verify', 'reject', 'confirm_settlement', 'reopen'];

// Customer Intelligence automation: remittance verification, ledger / Gmail sync status and manual runs, and the
// follow-up → Tasks automation. Same audience and permission as the Customers page (customers.controller.ts); every
// query is scoped to the caller's own organization. Changes need customers:edit; verification, settlement, settings
// and runs are further limited to owners / admins / managers inside the services or here.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin', 'manager')
@Feature('inquiries')
@Permission('customers')
@Controller('customer-automation')
export class CustomerAutomationController {
  constructor(
    private remittances: RemittanceService,
    private accounting: AccountingPaymentsService,
    private gmail: GmailCustomerSyncService,
    private automation: FollowUpAutomationService,
    private syncStatus: SyncStatusService,
    private jobAutomation: JobAutomationService,
    @Optional() private zohoMail?: ZohoCustomerSyncService,
  ) {}

  @Get('sync-status')
  status(@CurrentUser() user: JwtPayload) {
    return this.syncStatus.status(user.organizationId);
  }

  // A ledger re-read now (otherwise hourly). Read-only towards the provider.
  @Post('sync/accounting/:provider')
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Permission('customers', 'edit')
  syncAccounting(@CurrentUser() user: JwtPayload, @Param('provider') provider: string) {
    if (!(ACCOUNTING_PROVIDERS as readonly string[]).includes(provider)) throw new BadRequestException('Unknown accounting provider.');
    return this.accounting.syncOrganization(user.organizationId, provider as AccountingProvider);
  }

  // The caller's own Gmail mailboxes, now (otherwise every 15 minutes).
  @Post('sync/gmail')
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Permission('customers', 'edit')
  async syncGmail(@CurrentUser() user: JwtPayload) {
    return this.gmail.syncUser(user.sub);
  }

  // The caller's own Zoho Mail mailboxes, now (otherwise every 15 minutes).
  @Post('sync/zoho')
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Permission('customers', 'edit')
  async syncZohoMail(@CurrentUser() user: JwtPayload) {
    return this.zohoMail ? this.zohoMail.syncUser(user.sub) : [];
  }

  // ---- remittances ----------------------------------------------------------------------------------------------

  @Get('remittances')
  listRemittances(@CurrentUser() user: JwtPayload, @Query('customerId') customerId?: string, @Query('status') status?: string, @Query('unmatched') unmatched?: string) {
    return this.remittances.list(user, { customerId, status, unmatched: unmatched === 'true' });
  }

  @Post('remittances/scan')
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Permission('customers', 'edit')
  scan(@CurrentUser() user: JwtPayload) {
    return this.remittances.detect(user.organizationId);
  }

  @Post('remittances')
  @Permission('customers', 'edit')
  createRemittance(@CurrentUser() user: JwtPayload, @Body() body: RemittanceDetailsDto) {
    return this.remittances.create(user, body);
  }

  @Patch('remittances/:id')
  @Permission('customers', 'edit')
  updateRemittance(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() body: RemittanceDetailsDto) {
    return this.remittances.updateDetails(user, id, body);
  }

  @Post('remittances/:id/evidence')
  @Permission('customers', 'edit')
  addEvidence(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() body: RemittanceEvidenceDto) {
    return this.remittances.addEvidence(user, id, body);
  }

  @Post('remittances/:id/actions/:action')
  @Permission('customers', 'edit')
  act(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('action') action: string, @Body() body: RemittanceActionDto) {
    if (!ACTIONS.includes(action as RemittanceAction)) throw new BadRequestException('Unknown action.');
    return this.remittances.act(user, id, action as RemittanceAction, body);
  }

  // ---- follow-up automation -------------------------------------------------------------------------------------

  @Get('follow-up-automation/settings')
  getAutomationSettings(@CurrentUser() user: JwtPayload) {
    return this.automation.getSettings(user.organizationId);
  }

  @Put('follow-up-automation/settings')
  @Roles('owner', 'admin')
  @Permission('customers', 'edit')
  saveAutomationSettings(@CurrentUser() user: JwtPayload, @Body() body: AutomationSettingsDto) {
    return this.automation.saveSettings(user, body);
  }

  @Post('follow-up-automation/run')
  @Roles('owner', 'admin')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Permission('customers', 'edit')
  runAutomation(@CurrentUser() user: JwtPayload) {
    return this.automation.runOrganization(user.organizationId);
  }

  // ---- Job board automation (Active Clients ← Hoops, Overall Status ← provider payments, Purchasing ← POs) ---------

  @Get('job-automation')
  jobAutomationState(@CurrentUser() user: JwtPayload) {
    return this.jobAutomation.state(user.organizationId);
  }

  @Put('job-automation/settings')
  @Roles('owner', 'admin')
  @Permission('customers', 'edit')
  saveJobAutomation(@CurrentUser() user: JwtPayload, @Body() body: JobAutomationSettingsDto) {
    return this.jobAutomation.setEnabled(user, body.enabled);
  }

  @Post('job-automation/run')
  @Roles('owner', 'admin')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Permission('customers', 'edit')
  runJobAutomation(@CurrentUser() user: JwtPayload) {
    return this.jobAutomation.runOrganization(user.organizationId);
  }

  @Get('customers/:customerId/follow-ups')
  followUpHistory(@CurrentUser() user: JwtPayload, @Param('customerId') customerId: string) {
    return this.automation.history(user.organizationId, customerId);
  }

  @Put('customers/:customerId/follow-up-opt-out')
  @Permission('customers', 'edit')
  optOut(@CurrentUser() user: JwtPayload, @Param('customerId') customerId: string, @Body() body: OptOutDto) {
    return this.automation.setOptOut(user, customerId, body.optedOut, body.reason);
  }
}
