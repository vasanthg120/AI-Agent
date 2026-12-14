import { Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsEmail, IsIn, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const ONE_LINE = /^[^\r\n<>]*$/;
const ONE_LINE_MESSAGE = 'Must be a single line without < or > characters.';

export class CreatePartnerCustomerDto {
  @IsString() @MinLength(2) @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) name: string;
  @IsEmail() @MaxLength(254) ownerEmail: string;
  @IsOptional() @IsString() @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) ownerName?: string;
  @IsOptional() @IsString() @MaxLength(60) timezone?: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z]{3}$/, { message: 'Use a 3-letter currency code.' }) currency?: string;
  @IsOptional() @IsBoolean() sendInvite?: boolean;
}

export class AssignCustomerDto {
  @IsMongoId() organizationId: string;
  // Moving an organization from one partner to another must be asked for explicitly.
  @IsOptional() @IsBoolean() confirmReassign?: boolean;
}

export class CustomersQueryDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(['active', 'suspended', 'archived']) status?: 'active' | 'suspended' | 'archived';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class AnalyticsQueryDto {
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @IsMongoId() organizationId?: string;
  @IsOptional() @IsMongoId() planId?: string;
  @IsOptional() @IsIn(['created', 'authorized', 'captured', 'failed', 'refunded', 'partially_refunded']) paymentStatus?: string;
  @IsOptional() @IsMongoId() partnerId?: string;
}

export class AddPartnerDomainDto {
  @IsString() @MaxLength(300) domain: string;
}

export class AssignDomainDto {
  @IsIn(['partner', 'organization']) target: 'partner' | 'organization';
  @IsOptional() @IsMongoId() organizationId?: string;
}
