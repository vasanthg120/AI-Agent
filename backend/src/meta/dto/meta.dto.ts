import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';

/** Every field optional: an admin can change one setting without re-sending the saved secret. */
export class SaveMetaConfigDto {
  @IsOptional() @IsString() @MaxLength(120) appName?: string;
  @IsOptional() @IsString() @MaxLength(40) appId?: string;
  @IsOptional() @IsString() @MaxLength(200) appSecret?: string;
  @IsOptional() @IsString() @MaxLength(40) businessPortfolioId?: string;
  @IsOptional() @IsString() @MaxLength(500) redirectUri?: string;
  @IsOptional() @IsString() @MaxLength(500) webhookCallbackUrl?: string;
  @IsOptional() @IsString() @MaxLength(200) webhookVerifyToken?: string;
  @IsOptional() @IsBoolean() generateVerifyToken?: boolean;
  @IsOptional() @IsString() @MaxLength(12) graphApiVersion?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(60) @IsString({ each: true }) @MaxLength(80, { each: true }) scopes?: string[];
  @IsOptional() @IsString() @MaxLength(60) loginConfigId?: string;
  @IsOptional() @IsIn(['development', 'production']) environment?: string;
  @IsOptional() @IsObject() permissionReview?: Record<string, string>;
}

export class SetMetaEnabledDto {
  @IsBoolean() enabled: boolean;
}

export class SelectMetaAssetsDto {
  @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) @MaxLength(80, { each: true }) assetIds: string[];
}

class WhatsappTemplateDto {
  @IsString() @MaxLength(512) @Matches(/^[a-z0-9_]+$/) name: string;
  @IsString() @MaxLength(12) languageCode: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) components?: unknown[];
}

export class SendWhatsappDto {
  @IsString() @MaxLength(40) @Matches(/^\d+$/, { message: 'phoneNumberId must be the numeric WhatsApp phone number id' }) phoneNumberId: string;
  @IsString() @MaxLength(32) to: string;
  @IsOptional() @IsString() @MaxLength(4096) text?: string;
  @IsOptional() @ValidateNested() @Type(() => WhatsappTemplateDto) template?: WhatsappTemplateDto;
}

/** Body of Meta's deauthorize / data-deletion callbacks (form-encoded or JSON). Nothing else is accepted or trusted. */
export class MetaSignedRequestDto {
  @IsString() @MaxLength(4096) signed_request: string;
}
