import { IsArray, IsDateString, IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { ASSET_TYPES, AUDIENCES } from '../schemas/business-knowledge-document.schema';

// Hand-written, all fields optional — a human reviewing/correcting an
// AI-classified document, same convention as update-finance-document.dto.ts.
export class UpdateBusinessKnowledgeDocumentDto {
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsIn(ASSET_TYPES) assetType?: (typeof ASSET_TYPES)[number];
  @IsOptional() @IsString({ each: true }) @IsArray() keyTopics?: string[];
  @IsOptional() @IsObject() extractedEntities?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsString() @MaxLength(100) department?: string;
  @IsOptional() @IsIn(AUDIENCES) audience?: (typeof AUDIENCES)[number];
  // null clears the review date.
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() reviewDueAt?: string | null;
}
