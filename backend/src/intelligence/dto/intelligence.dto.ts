import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class ListInsightsQueryDto {
  @IsOptional()
  @IsIn(['open', 'resolved', 'dismissed', 'all'])
  status?: 'open' | 'resolved' | 'dismissed' | 'all';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  organizationId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(300)
  limit?: number;
}

export class ListActionsQueryDto {
  @IsOptional()
  @IsIn(['proposed', 'executing', 'done', 'failed', 'rejected', 'expired', 'history', 'all'])
  status?: 'proposed' | 'executing' | 'done' | 'failed' | 'rejected' | 'expired' | 'history' | 'all';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class InsightFeedbackDto {
  @IsBoolean()
  useful: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ApproveActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  title?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'The day must look like 2026-11-28.' })
  dueDate?: string;
}

export class RejectActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
