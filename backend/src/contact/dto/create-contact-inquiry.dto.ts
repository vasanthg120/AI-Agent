import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, IsUrl, Length, Matches, MaxLength, Min } from 'class-validator';
import { CONTACT_EMPLOYEE_RANGES, CONTACT_INDUSTRIES } from '../contact.constants';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const emptyToUndefined = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const v = value.trim();
  return v === '' ? undefined : v;
};

// Public, unauthenticated input: every field is length-bounded and typed, and
// the global ValidationPipe (whitelist + forbidNonWhitelisted) refuses anything
// not declared here.
export class CreateContactInquiryDto {
  @Transform(trim)
  @IsString()
  @Length(2, 100)
  fullName!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Enter a valid business email address.' })
  @MaxLength(254)
  email!: string;

  @Transform(trim)
  @IsString()
  @Length(2, 120)
  companyName!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^\+?[0-9][0-9\s().-]{5,22}$/, { message: 'Enter a valid phone number.' })
  phone!: string;

  @Transform(emptyToUndefined)
  @IsOptional()
  @IsUrl({ require_protocol: false, protocols: ['http', 'https'] }, { message: 'Enter a valid website address.' })
  @MaxLength(200)
  companyWebsite?: string;

  @IsIn(CONTACT_INDUSTRIES as unknown as string[])
  industry!: string;

  @Transform(emptyToUndefined)
  @IsOptional()
  @IsIn(CONTACT_EMPLOYEE_RANGES as unknown as string[])
  employees?: string;

  @Transform(trim)
  @IsString()
  @Length(3, 150)
  subject!: string;

  @Transform(trim)
  @IsString()
  @Length(10, 5000)
  message!: string;

  /** Honeypot: hidden from people, filled in by bots. Must be empty. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  nickname?: string;

  /** How long the form was open before it was sent, in milliseconds. */
  @IsOptional()
  @IsInt()
  @Min(0)
  elapsedMs?: number;
}
