import { BadRequestException } from '@nestjs/common';
import { IntegrationsService } from './integrations.service';

/** Where the platform's one Azure App Registration is stored (integration_credentials,
 * organizationId "platform", provider "outlook"). Outlook mail and OneDrive both use it;
 * it is entered by a HaiVE admin in Admin → Settings → Outlook OAuth and is never read
 * from environment variables. */
export const MICROSOFT_APP_SCOPE = 'platform';
export const MICROSOFT_APP_PROVIDER = 'outlook';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Azure's Application (client) ID is always a GUID. A secret Value (e.g. "ygy8Q~…")
 * saved in its place makes every sign-in fail with AADSTS700016. */
export function isAzureClientId(value: string | undefined | null): boolean {
  return !!value && GUID.test(value.trim());
}

export interface MicrosoftAppCredentials {
  clientId: string;
  clientSecret: string;
  /** Optional override saved with the credentials; callers fall back to their own default. */
  redirectUri?: string;
  adminConsentRedirectUri?: string;
}

/** The saved Microsoft app, or null when none is saved or the saved Client ID is not a GUID. */
export async function findMicrosoftAppCredentials(integrations: IntegrationsService): Promise<MicrosoftAppCredentials | null> {
  const saved = await integrations.resolveOAuthAppCredentials(MICROSOFT_APP_SCOPE, MICROSOFT_APP_PROVIDER);
  if (!saved || !isAzureClientId(saved.clientId) || !saved.clientSecret) return null;
  return {
    clientId: saved.clientId.trim(),
    clientSecret: saved.clientSecret,
    redirectUri: saved.meta?.redirectUri || undefined,
    adminConsentRedirectUri: saved.meta?.adminConsentRedirectUri || undefined,
  };
}

/** Same as findMicrosoftAppCredentials, but throws a user-facing error explaining what is wrong. */
export async function requireMicrosoftAppCredentials(integrations: IntegrationsService): Promise<MicrosoftAppCredentials> {
  const saved = await integrations.resolveOAuthAppCredentials(MICROSOFT_APP_SCOPE, MICROSOFT_APP_PROVIDER);
  if (!saved?.clientId || !saved.clientSecret) {
    throw new BadRequestException({
      code: 'OUTLOOK_APP_CREDENTIALS_REQUIRED',
      message: 'Microsoft (Outlook / OneDrive) is not set up yet — ask your HaiVE administrator to add the Azure app in Admin → Settings → Outlook OAuth.',
    });
  }
  if (!isAzureClientId(saved.clientId)) {
    throw new BadRequestException({
      code: 'OUTLOOK_APP_CLIENT_ID_INVALID',
      message:
        'The saved Microsoft Application (Client) ID is not valid — it looks like a client secret was entered in its place. Ask your HaiVE administrator to re-enter the Azure app in Admin → Settings → Outlook OAuth.',
    });
  }
  return (await findMicrosoftAppCredentials(integrations))!;
}
