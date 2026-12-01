// Every parameter of the monitoring routes. The global ValidationPipe refuses
// anything not listed. Strings are pattern-checked, so none can carry a query
// operator or a regular expression of the caller's choosing.

import { Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, Matches, Max, MaxLength, Min } from 'class-validator';
import {
  EXECUTION_STATUSES,
  EXECUTION_TYPES,
  FAILURE_CATEGORIES,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  RECOVERY_STATUSES,
} from '../monitoring.constants';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const NAME = /^[A-Za-z0-9_\-.:/ ]{1,100}$/;
export const EXECUTION_ID = /^[A-Za-z0-9_\-.:]{1,100}$/;

export class RangeQueryDto {
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
  @IsOptional() @Matches(OBJECT_ID) organizationId?: string;
}

export class AnalyticsQueryDto extends RangeQueryDto {
  @IsOptional() @Matches(NAME) agentId?: string;
  @IsOptional() @Matches(NAME) specialist?: string;
  @IsOptional() @Matches(NAME) provider?: string;
  @IsOptional() @IsIn(EXECUTION_STATUSES as unknown as string[]) status?: string;
}

export class ExecutionListQueryDto extends AnalyticsQueryDto {
  @IsOptional() @IsIn(EXECUTION_TYPES as unknown as string[]) executionType?: string;
  @IsOptional() @Matches(OBJECT_ID) userId?: string;
  /** The start of an execution id. */
  @IsOptional() @Matches(EXECUTION_ID) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE_SIZE) pageSize?: number;
}

export class ExecutionDetailQueryDto {
  @IsOptional() @Matches(OBJECT_ID) organizationId?: string;
}

export class CostQueryDto extends RangeQueryDto {
  @IsOptional() @Matches(NAME) provider?: string;
  @IsOptional() @MaxLength(100) @Matches(NAME) model?: string;
  @IsOptional() @Matches(OBJECT_ID) userId?: string;
}

export class FailureQueryDto extends RangeQueryDto {
  @IsOptional() @Matches(NAME) agentId?: string;
  @IsOptional() @Matches(NAME) specialist?: string;
  @IsOptional() @Matches(NAME) provider?: string;
  @IsOptional() @Matches(NAME) model?: string;
  @IsOptional() @Matches(NAME) tool?: string;
  @IsOptional() @IsIn(FAILURE_CATEGORIES as unknown as string[]) category?: string;
  @IsOptional() @IsIn(RECOVERY_STATUSES as unknown as string[]) recoveryStatus?: string;
  @IsOptional() @Matches(EXECUTION_ID) executionId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE_SIZE) pageSize?: number;
}

export class TraceListQueryDto extends RangeQueryDto {
  @IsOptional() @Matches(EXECUTION_ID) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_PAGE_SIZE) pageSize?: number;
}
