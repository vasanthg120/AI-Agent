import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  COMMISSION_BASES,
  COMMISSION_STATUSES,
  COMMISSION_TYPES,
  CommissionBasis,
  CommissionStatus,
  CommissionType,
  PARTNER_BRANDING_MODELS,
  PARTNER_STATUSES,
  PARTNER_TYPES,
  PartnerBrandingModel,
  PartnerStatus,
  PartnerType,
} from '../partner.constants';

const ONE_LINE = /^[^\r\n<>]*$/;
const ONE_LINE_MESSAGE = 'Must be a single line without < or > characters.';

export class PartnerGrantsDto {
  @IsOptional() @IsBoolean() coBranding?: boolean;
  @IsOptional() @IsBoolean() whiteLabel?: boolean;
  @IsOptional() @IsBoolean() removeAttribution?: boolean;
  @IsOptional() @IsBoolean() customTheme?: boolean;
  @IsOptional() @IsBoolean() customEmail?: boolean;
  @IsOptional() @IsBoolean() customOnboarding?: boolean;
  @IsOptional() @IsBoolean() customDomains?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(20) maxCustomDomains?: number;
}

export class PartnerCommercialDto {
  @IsOptional() @IsMongoId() planId?: string;
  @IsOptional() @IsNumber() @Min(0) monthlyFee?: number;
  @IsOptional() @IsNumber() @Min(0) annualFee?: number;
  @IsOptional() @IsString() @Matches(/^[A-Za-z]{3}$/, { message: 'Use a 3-letter currency code.' }) currency?: string;
  @IsOptional() @IsMongoId() defaultCustomerPlanId?: string;
  @IsOptional() @IsInt() @Min(0) maxCustomerOrganizations?: number;
  @IsOptional() @IsNumber() @Min(0) includedAiCredits?: number;
  @IsOptional() @IsInt() @Min(0) maxUsersPerOrganization?: number;
  @IsOptional() @IsInt() @Min(0) maxAgentsPerOrganization?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(80, { each: true }) allowedFeatures?: string[];
}

export class PartnerCommissionDto {
  @IsIn(COMMISSION_TYPES) type: CommissionType;
  @IsNumber() @Min(0) value: number;
  @IsIn(COMMISSION_BASES) basis: CommissionBasis;
  @IsOptional() @IsIn(COMMISSION_STATUSES) status?: CommissionStatus;
  @IsOptional() @IsDateString() startDate?: string;
  @IsOptional() @IsDateString() endDate?: string;
}

export class CreatePartnerDto {
  @IsString() @MinLength(2) @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) companyName: string;
  @IsOptional() @IsString() @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) contactPerson?: string;
  @IsEmail() @MaxLength(254) contactEmail: string;
  @IsOptional() @IsString() @MaxLength(40) @Matches(/^[0-9+()\-.\s]*$/, { message: 'Phone numbers use digits, spaces and + ( ) - . only.' }) contactPhone?: string;
  @IsOptional() @IsString() @MaxLength(300) @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Enter the full website address, including https://' }) website?: string;
  @IsOptional() @IsString() @MaxLength(80) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) country?: string;
  @IsIn(PARTNER_TYPES) type: PartnerType;
  @IsIn(PARTNER_BRANDING_MODELS) brandingModel: PartnerBrandingModel;
  // A partner starts pending or active; suspending and terminating have their own audited endpoints.
  @IsOptional() @IsIn(['pending', 'active']) status?: 'pending' | 'active';
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @ValidateNested() @Type(() => PartnerGrantsDto) grants?: PartnerGrantsDto;
  @IsOptional() @ValidateNested() @Type(() => PartnerCommercialDto) commercial?: PartnerCommercialDto;
  @IsOptional() @ValidateNested() @Type(() => PartnerCommissionDto) commission?: PartnerCommissionDto;
}

// Status changes go through activate / suspend endpoints (which are audited and
// invalidate caches), never through a generic update.
export class UpdatePartnerDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) companyName?: string;
  @IsOptional() @IsString() @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) contactPerson?: string;
  @IsOptional() @IsEmail() @MaxLength(254) contactEmail?: string;
  @IsOptional() @IsString() @MaxLength(40) @Matches(/^[0-9+()\-.\s]*$/, { message: 'Phone numbers use digits, spaces and + ( ) - . only.' }) contactPhone?: string;
  @IsOptional() @IsString() @MaxLength(300) @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Enter the full website address, including https://' }) website?: string;
  @IsOptional() @IsString() @MaxLength(80) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) country?: string;
  @IsOptional() @IsIn(PARTNER_TYPES) type?: PartnerType;
  @IsOptional() @IsIn(PARTNER_BRANDING_MODELS) brandingModel?: PartnerBrandingModel;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @ValidateNested() @Type(() => PartnerGrantsDto) grants?: PartnerGrantsDto;
  @IsOptional() @ValidateNested() @Type(() => PartnerCommercialDto) commercial?: PartnerCommercialDto;
  @IsOptional() @ValidateNested() @Type(() => PartnerCommissionDto) commission?: PartnerCommissionDto;
}

export class SuspendPartnerDto {
  @IsOptional() @IsString() @MaxLength(300) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) reason?: string;
}

export class ListPartnersQueryDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(PARTNER_STATUSES) status?: PartnerStatus;
  @IsOptional() @IsIn(PARTNER_TYPES) type?: PartnerType;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
