import { IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { SaveOAuthAppCredentialsDto } from './save-oauth-app-credentials.dto';

// Outlook / OneDrive's Azure App Registration. The return addresses are optional:
// when left out, the backend's own /outlook/callback and
// /outlook/admin-consent-callback routes are used. Whatever is used must also be
// listed under the app's Redirect URIs in Azure.
export class SaveMicrosoftAppCredentialsDto extends SaveOAuthAppCredentialsDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  redirectUri?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  adminConsentRedirectUri?: string;
}
