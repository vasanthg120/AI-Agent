import { ArrayMaxSize, IsArray, IsBoolean, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';

export class SaveIndustryConfigurationDto {
  @IsString() @MaxLength(40) industryId: string;
  @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) enabledWorkflows: string[];
  @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) enabledAgents: string[];
  // Keys and values are checked against the template's term list in IndustryTemplateService.
  @IsObject() terminology: Record<string, string>;
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) kpis: string[];
  @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) reportingTemplates: string[];
  @IsOptional() @IsBoolean() humanReviewRequired?: boolean;
}

export class ApplyIndustryTemplateDto {
  @IsString() @MaxLength(40) industryId: string;
  // Create the template's AI roles (as drafts) in AI Roles.
  @IsBoolean() createAgents: boolean;
}
