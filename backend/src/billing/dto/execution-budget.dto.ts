import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsNumber, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

// Sent by python-agent before a delegated execution (see
// guards/internal-execution.guard.ts). The wallet comes from the service JWT and
// the prices from execution-model-rates.ts: the body carries neither, and the
// global ValidationPipe refuses any other field.
export class ExecutionBudgetDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  requestId: string;

  // The execution's own cost limit. 100 matches the largest limit an
  // organization can configure (UpdateDynamicAgentsSettingsDto);
  // ReservationService lowers it to the organization's and platform's limits.
  @IsNumber()
  @Min(0)
  @Max(100)
  maxProviderCostUsd: number;

  // The Anthropic models the execution may call.
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @Matches(/^claude-[a-z0-9.-]{1,80}$/i, { each: true })
  models: string[];
}
