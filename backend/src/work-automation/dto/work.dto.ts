import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class DateQueryDto {
  @IsOptional()
  @Matches(YMD, { message: 'date must be YYYY-MM-DD' })
  date?: string;
}

/** The only thing an employee writes: why a task is not finished or is blocked. Never changes the task. */
export class TaskReasonDto {
  @IsString()
  @MinLength(3, { message: 'Write a short reason (at least 3 characters).' })
  @MaxLength(1000)
  reason: string;
}

export class HistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

// Every setting is optional; validation of the values lives in validateConfigPatch.
export class UpdateAutomationConfigDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(5) eodTime?: string;
  @IsOptional() @IsString() @MaxLength(5) workdayStart?: string;
  @IsOptional() @IsString() @MaxLength(64) timezone?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) enabledSources?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) crmProviders?: string[];
  @IsOptional() @IsInt() staleDealDays?: number;
  @IsOptional() @IsInt() dealCloseWindowDays?: number;
  @IsOptional() @IsInt() quoteDueWindowDays?: number;
  @IsOptional() @IsInt() emailLookbackDays?: number;
  @IsOptional() @IsInt() syncOnLoginMinIntervalMin?: number;
  @IsOptional() @IsBoolean() sendToManager?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) deliveryChannels?: ('gmail' | 'outlook' | 'smtp')[];
  @IsOptional() @IsInt() maxDeliveryAttempts?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) workingDays?: number[];
}
