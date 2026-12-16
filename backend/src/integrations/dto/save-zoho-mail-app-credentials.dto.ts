import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ZOHO_MAIL_REGION_KEYS } from '../../zoho-mail/zoho-mail-regions';

/**
 * The platform's Zoho API Console app for Zoho Mail mailboxes. `region` is only where the authorize redirect STARTS;
 * the mailbox's real data centre is learned (and allowlist-validated) from the OAuth callback and saved per mailbox.
 * clientSecret may be omitted to change region / redirect URI / enabled without re-entering the saved secret.
 */
export class SaveZohoMailAppCredentialsDto {
  @IsString()
  @MinLength(10)
  clientId: string;

  @IsOptional()
  @IsString()
  @MinLength(10)
  clientSecret?: string;

  @IsOptional()
  @IsIn(ZOHO_MAIL_REGION_KEYS)
  region?: string;

  @IsOptional()
  @MaxLength(500)
  @Matches(/^https?:\/\/[^\s/$.?#][^\s]*$/i, { message: 'redirectUri must be an http(s) URL' })
  redirectUri?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class SetZohoMailEnabledDto {
  @IsBoolean()
  enabled: boolean;
}
