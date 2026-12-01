import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

// The same bounds as python-agent's app/routes/agent_workflows.py, which
// enforces them again.
export class CreateWorkflowDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  goal: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  conversationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  agentId?: string;
}

export class WorkflowAnswerDto {
  @IsInt()
  @Min(0)
  @Max(200)
  index: number;

  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  answer: string;
}

export class AnswerWorkflowDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => WorkflowAnswerDto)
  answers: WorkflowAnswerDto[];
}

export class WorkflowDecisionDto {
  @IsIn(['approve', 'reject'])
  decision: 'approve' | 'reject';

  // The exact input the person was shown. A changed one can't be approved.
  @Matches(/^[0-9a-f]{64}$/)
  payloadHash: string;

  @IsOptional()
  @IsBoolean()
  allowRepeat?: boolean;
}

export class RetryWorkflowDto {
  @IsOptional()
  @Matches(/^s[0-9]{1,3}$/)
  stepId?: string;

  @IsOptional()
  @IsBoolean()
  confirmNotPerformed?: boolean;
}

export class WorkflowFeedbackDto {
  @IsBoolean()
  accepted: boolean;
}
