// @Type reads decorator metadata as this file loads, which may be before anything
// from NestJS has been imported.
import 'reflect-metadata';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  APPROVER_LEVELS,
  AUTONOMY_LEVELS,
  BUDGET_PERIODS,
  BUDGET_SCOPES,
  CATALOG,
  GOVERNED_ROLES,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  TOOL_IDS,
} from '../governance.constants';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const USER_ID = /^[0-9a-fA-F]{24}$/;

export class BusinessHoursDto {
  @IsBoolean()
  enabled: boolean;

  @IsIn(['writes', 'all'])
  scope: 'writes' | 'all';

  @IsString()
  @MaxLength(64)
  timezone: string;

  // ISO weekdays, 1 Monday to 7 Sunday.
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  days: number[];

  @Matches(TIME)
  start: string;

  @Matches(TIME)
  end: string;
}

export class DataAccessRuleDto {
  @IsIn(CATALOG.dataCategories)
  category: string;

  @IsArray()
  @ArrayUnique()
  @IsIn(GOVERNED_ROLES as unknown as string[], { each: true })
  allowedRoles: string[];

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @Matches(USER_ID, { each: true })
  allowedUserIds: string[];
}

export class ApprovalRuleDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  id: string;

  @IsIn(['any', ...CATALOG.approvalCategories])
  category: string;

  @IsOptional()
  @IsIn(['', ...TOOL_IDS])
  tool?: string;

  @IsIn(APPROVER_LEVELS as unknown as string[])
  approverLevel: 'manager' | 'admin';

  @IsInt()
  @Min(1)
  @Max(24 * 14)
  expiresInHours: number;

  @IsBoolean()
  allowSelfApproval: boolean;
}

// Every field is optional and saved on its own. `null` clears a limit.
export class UpdatePolicyDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsIn(AUTONOMY_LEVELS as unknown as string[])
  autonomyLevel?: (typeof AUTONOMY_LEVELS)[number];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5)
  maxDelegationDepth?: number | null;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(600)
  maxExecutionSeconds?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10_000_000)
  maxWorkflowCredits?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  budgetTimezone?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BusinessHoursDto)
  businessHours?: BusinessHoursDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => DataAccessRuleDto)
  dataAccessRules?: DataAccessRuleDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => ApprovalRuleDto)
  approvalRules?: ApprovalRuleDto[];

  @IsOptional()
  @IsInt()
  @Min(MIN_RETENTION_DAYS)
  @Max(MAX_RETENTION_DAYS)
  auditRetentionDays?: number;
}

/** In an allow list, leaving a field out (or null) means no restriction; an
 * empty list allows nothing. */
export class ResourceListsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @Matches(/^(specialist:)?[A-Za-z0-9_\-]{1,80}$/, { each: true })
  agents?: string[] | null;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(CATALOG.capabilities.map((c) => c.id), { each: true })
  capabilities?: string[] | null;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(TOOL_IDS, { each: true })
  tools?: string[] | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @Matches(new RegExp(`^(${CATALOG.integrations.join('|')}|custom:[a-z0-9 _.\\-]{1,60})$`), { each: true })
  integrations?: string[] | null;
}

export class PermissionRuleDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ResourceListsDto)
  allow?: ResourceListsDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ResourceListsDto)
  deny?: ResourceListsDto;
}

export class ApprovalDecisionDto {
  @IsIn(['approve', 'reject', 'request_changes'])
  decision: 'approve' | 'reject' | 'request_changes';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ApprovalListQueryDto {
  @IsOptional()
  @IsIn(['mine', 'to_decide', 'all'])
  view?: 'mine' | 'to_decide' | 'all';

  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'changes_requested', 'cancelled', 'expired', 'consumed', 'invalidated'])
  status?: string;
}

export class BudgetDto {
  @IsIn(BUDGET_SCOPES as unknown as string[])
  scope: (typeof BUDGET_SCOPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  scopeId?: string;

  @IsIn(BUDGET_PERIODS as unknown as string[])
  period: (typeof BUDGET_PERIODS)[number];

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(1_000_000_000)
  limitCredits?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(100_000_000_000)
  limitTokens?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  alertThresholdPct?: number;

  @IsOptional()
  @IsBoolean()
  hardLimit?: boolean;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class AuditQueryDto {
  @IsOptional() @IsString() @MaxLength(80) eventType?: string;
  @IsOptional() @IsString() @MaxLength(80) actorUserId?: string;
  @IsOptional() @IsString() @MaxLength(120) correlationId?: string;
  @IsOptional() @IsString() @MaxLength(100) agentId?: string;
  @IsOptional() @IsString() @MaxLength(80) tool?: string;
  @IsOptional() @IsString() @MaxLength(40) outcome?: string;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsIn(['csv', 'json']) format?: 'csv' | 'json';
}
