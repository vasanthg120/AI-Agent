import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsMongoId,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ATTRIBUTION_PLACEMENTS,
  AttributionPlacement,
  BRANDING_MODES,
  BUTTON_STYLES,
  BrandingMode,
  ButtonStyle,
  FONT_FAMILIES,
  FontFamilyId,
  RADIUS_SCALES,
  RadiusScale,
  SHADOW_STYLES,
  SIDEBAR_STYLES,
  ShadowStyle,
  SidebarStyle,
} from '../branding.constants';

// Every string a tenant types ends up in HTML (the app, emails), in a <title>
// or in an email header. Validation here is the first line; rendering always
// escapes as well. Line breaks and angle brackets are refused in one-line
// fields outright — they have no legitimate use there.
const ONE_LINE = /^[^\r\n<>]*$/;
const ONE_LINE_MESSAGE = 'Must be a single line without < or > characters.';
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const HEX_MESSAGE = 'Colours must be 6-digit hex values like #1a2b3c.';

export class BrandPaletteDto {
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) primary: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) secondary: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) accent: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) background: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) surface: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) text: string;
  @Matches(HEX_COLOR, { message: HEX_MESSAGE }) border: string;
  /** Sidebar background; unset means the sidebar style's default. */
  @IsOptional() @Matches(HEX_COLOR, { message: HEX_MESSAGE }) sidebar?: string;
  @IsOptional() @Matches(HEX_COLOR, { message: HEX_MESSAGE }) success?: string;
  @IsOptional() @Matches(HEX_COLOR, { message: HEX_MESSAGE }) warning?: string;
  @IsOptional() @Matches(HEX_COLOR, { message: HEX_MESSAGE }) danger?: string;
  @IsOptional() @Matches(HEX_COLOR, { message: HEX_MESSAGE }) info?: string;
}

export class BrandTypographyDto {
  @IsIn(FONT_FAMILIES) fontFamily: FontFamilyId;
  @IsIn(FONT_FAMILIES) headingFontFamily: FontFamilyId;
  @IsInt() @Min(13) @Max(16) baseFontSize: number;
}

export class BrandThemeDto {
  @ValidateNested() @Type(() => BrandPaletteDto) palette: BrandPaletteDto;
  @ValidateNested() @Type(() => BrandTypographyDto) typography: BrandTypographyDto;
  @IsIn(BUTTON_STYLES) buttonStyle: ButtonStyle;
  @IsIn(RADIUS_SCALES) radius: RadiusScale;
  @IsIn(SIDEBAR_STYLES) sidebarStyle: SidebarStyle;
  @IsOptional() @IsIn(SHADOW_STYLES) shadow?: ShadowStyle;
}

export class BrandAssetsDto {
  @IsOptional() @IsMongoId() logo?: string;
  @IsOptional() @IsMongoId() logoDark?: string;
  @IsOptional() @IsMongoId() favicon?: string;
  @IsOptional() @IsMongoId() loginImage?: string;
}

export class BrandAttributionDto {
  @IsBoolean() showPoweredBy: boolean;
  @IsIn(ATTRIBUTION_PLACEMENTS) placement: AttributionPlacement;
}

export class BrandNavigationDto {
  // Keys and values are checked in BrandingService (a nested map can't be
  // described with decorators): known shape, one-line labels, bounded size.
  @IsObject() labels: Record<string, string>;
  @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) hidden: string[];
}

export class BrandWelcomeDto {
  @IsOptional() @IsString() @MaxLength(80) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) title?: string;
  @IsOptional() @IsString() @MaxLength(400) message?: string;
}

export class BrandEmailDto {
  // Goes into the From header's display name: no quotes, commas or brackets either.
  @IsOptional() @IsString() @MaxLength(60) @Matches(/^[^\r\n<>"',;:@\\]*$/, { message: 'The sender name can’t contain line breaks or < > " \' , ; : @ characters.' })
  senderName?: string;
  @IsOptional() @IsEmail({}, { message: 'The reply-to address must be a valid email address.' }) @MaxLength(254) replyTo?: string;
  @IsOptional() @IsString() @MaxLength(300) footerText?: string;
  @IsBoolean() showLogo: boolean;
}

const HTTPS_URL = /^https:\/\/[^\s<>"']+$/i;

export class BrandSupportDto {
  @IsOptional() @IsEmail({}, { message: 'The support email must be a valid email address.' }) @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(300) @Matches(HTTPS_URL, { message: 'The website must be a full https:// address.' }) website?: string;
  @IsOptional() @IsString() @MaxLength(300) @Matches(HTTPS_URL, { message: 'The privacy policy link must be a full https:// address.' }) privacyUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) @Matches(HTTPS_URL, { message: 'The terms link must be a full https:// address.' }) termsUrl?: string;
}

export class BrandingConfigDto {
  @IsIn(BRANDING_MODES) mode: BrandingMode;
  @IsOptional() @IsString() @MaxLength(80) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) companyName?: string;
  @IsOptional() @IsString() @MaxLength(60) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) applicationName?: string;
  @IsOptional() @IsString() @MaxLength(120) @Matches(ONE_LINE, { message: ONE_LINE_MESSAGE }) tagline?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @ValidateNested() @Type(() => BrandThemeDto) theme: BrandThemeDto;
  @ValidateNested() @Type(() => BrandAssetsDto) assets: BrandAssetsDto;
  @ValidateNested() @Type(() => BrandAttributionDto) attribution: BrandAttributionDto;
  @ValidateNested() @Type(() => BrandNavigationDto) navigation: BrandNavigationDto;
  @ValidateNested() @Type(() => BrandWelcomeDto) welcome: BrandWelcomeDto;
  @ValidateNested() @Type(() => BrandEmailDto) email: BrandEmailDto;
  @IsOptional() @ValidateNested() @Type(() => BrandSupportDto) support?: BrandSupportDto;
}

export class SaveBrandingDraftDto {
  @ValidateNested() @Type(() => BrandingConfigDto) config: BrandingConfigDto;
  // The draftRevision the editor started from (see OrganizationBranding.draftRevision).
  @IsInt() @Min(0) expectedRevision: number;
}

export class PublishBrandingDto {
  // Publishing exactly what the administrator reviewed: refused if the draft moved since.
  @IsInt() @Min(0) expectedRevision: number;
}

export class RollbackBrandingDto {
  @IsInt() @Min(1) version: number;
}

/** The email preview of an unsaved draft: nothing is saved or sent. */
export class EmailPreviewDto {
  @IsIn(['invitation', 'notification', 'password_reset']) template: 'invitation' | 'notification' | 'password_reset';
  @ValidateNested() @Type(() => BrandingConfigDto) config: BrandingConfigDto;
}
