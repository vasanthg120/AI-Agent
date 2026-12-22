import { JwtService } from '@nestjs/jwt';

/**
 * Signed OAuth `state` for a sign-in round trip (Google, Microsoft…).
 *
 * The state travels through the provider's URLs (browser history, the
 * provider's logs, proxy logs), so it must never work as a credential. Every
 * state carries a `purpose`:
 *  - JwtStrategy (backend) and python-agent's get_current_user refuse any
 *    token with a `purpose`, so a leaked state is not a bearer token;
 *  - each callback accepts only its own purpose, so one flow's state (or a
 *    user's access token, or an internal service token) can't drive another.
 *
 * The other OAuth flows (Xero, Zoho, Salesforce, Square, MYOB, cloud files)
 * already follow this convention in their own services.
 */
export type OAuthStatePurpose = 'gmail-oauth' | 'outlook-oauth' | 'outlook-admin-consent';

export function signOAuthState<T extends object>(jwt: JwtService, purpose: OAuthStatePurpose, claims: T): string {
  return jwt.sign({ ...claims, purpose }, { expiresIn: '10m' });
}

/** The state's claims when it is a valid, unexpired state of exactly this flow; throws otherwise. */
export function verifyOAuthState<T extends object>(jwt: JwtService, state: string, purpose: OAuthStatePurpose): T & { purpose: OAuthStatePurpose } {
  const payload = jwt.verify<T & { purpose?: string }>(state);
  if (payload?.purpose !== purpose) throw new Error('OAuth state is not for this sign-in');
  return payload as T & { purpose: OAuthStatePurpose };
}
