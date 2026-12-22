import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { BUSINESS_BRIEF_MAX_CHARS } from '../schemas/business-brief.schema';
import { ASSET_TYPES, AUDIENCES } from '../schemas/business-knowledge-document.schema';

export class UpdateBusinessBriefDto {
  @IsOptional() @IsString() @MaxLength(BUSINESS_BRIEF_MAX_CHARS) text?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

/** Details given when adding a document (multipart fields on upload, JSON otherwise). All optional. */
export class BusinessKnowledgeDocumentMetaDto {
  @IsOptional() @IsIn(ASSET_TYPES) assetType?: (typeof ASSET_TYPES)[number];
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsString() @MaxLength(100) department?: string;
  @IsOptional() @IsIn(AUDIENCES) audience?: (typeof AUDIENCES)[number];
}

const URL_RULES = { require_protocol: false, protocols: ['http', 'https'] };
const URL_MESSAGE = { message: 'Enter a website address, like https://example.com' };

export class AddBusinessKnowledgeLinkDto extends BusinessKnowledgeDocumentMetaDto {
  // The scheme is optional ("voltech.com.au" is fine); python-agent normalizes it and refuses non-public addresses.
  @IsString() @MaxLength(2048) @IsUrl(URL_RULES, URL_MESSAGE) url: string;
}

export class AddBusinessKnowledgeTextDto extends BusinessKnowledgeDocumentMetaDto {
  @IsString() @IsNotEmpty() @MaxLength(200_000) text: string;
}

/** A new version: a file (multipart), or a link, or text. */
export class ReplaceBusinessKnowledgeDocumentDto {
  @IsOptional() @IsString() @MaxLength(2048) @IsUrl(URL_RULES, URL_MESSAGE) url?: string;
  @IsOptional() @IsString() @MaxLength(200_000) text?: string;
  @IsOptional() @IsString() @MaxLength(200) title?: string;
}
