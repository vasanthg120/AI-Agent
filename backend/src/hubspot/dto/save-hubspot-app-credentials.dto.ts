import { IsString, MaxLength, MinLength } from 'class-validator';

// The only two things a customer enters. Redirect URL, scopes and every
// endpoint are generated server-side (see hubspot.constants.ts).
export class SaveHubspotAppCredentialsDto {
  @IsString()
  @MinLength(8)
  @MaxLength(200)
  clientId: string;

  @IsString()
  @MinLength(8)
  @MaxLength(200)
  clientSecret: string;
}
