import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { AI_MODEL_TIERS, AI_TONES, AiModelTier, AiTone } from '../schemas/tenant-ai-configuration.schema';

export class GlossaryEntryDto {
  @IsString() @MinLength(1) @MaxLength(60) @Matches(/^[^\r\n<>]*$/, { message: 'Glossary terms are one line without < or >.' }) term: string;
  @IsString() @MinLength(1) @MaxLength(240) meaning: string;
}

export class SaveAiConfigurationDto {
  @IsIn(AI_TONES) tone: AiTone;
  @IsOptional() @IsString() @MaxLength(40) @Matches(/^[^\r\n<>]*$/, { message: 'The assistant name is one line without < or >.' }) assistantName?: string;
  @IsString() @MaxLength(4000) instructions: string;
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => GlossaryEntryDto) glossary: GlossaryEntryDto[];
  @IsBoolean() useIndustryContext: boolean;
  @IsOptional() @IsIn([...AI_MODEL_TIERS, null]) defaultModelTier: AiModelTier | null;
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) disabledAgents: string[];
  // The version the editor loaded; a save from an older one is refused.
  @IsInt() @Min(0) expectedVersion: number;
}
