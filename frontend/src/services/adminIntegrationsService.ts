import { adminAxiosClient } from '@/api/adminAxiosClient';
import type { CredentialStatus } from './integrationsService';

// Platform-level AI provider credentials (Anthropic, Sarvam) — same request/
// response shapes as integrationsService.ts's connectWithApiKey/
// getCredentialStatus/disconnectCredential (reusing the exact same backend
// IntegrationsService methods, see
// backend/src/integrations/admin-integrations.controller.ts), just routed
// through the admin session's own auth (adminAxiosClient) instead of the
// customer session's, since a platform admin has no organizationId to
// authenticate the customer-facing routes with. The backend always resolves
// these to organizationId="platform" server-side — the frontend never sends
// or controls that scope.
export type AiProvider = 'anthropic' | 'sarvam' | 'elevenlabs' | 'groq';

export interface OutlookAppCredentialsStatus {
  configured: boolean;
  clientId?: string;
  clientSecretMasked?: string;
  /** False when the saved Client ID is not a GUID (e.g. a secret Value saved there). */
  clientIdValid?: boolean;
  /** Return addresses in effect — saved ones, else the backend's defaults. */
  redirectUri?: string;
  adminConsentRedirectUri?: string;
  defaults?: { redirectUri: string; adminConsentRedirectUri: string };
}

export interface ZohoMailAppCredentialsStatus {
  configured: boolean;
  clientId?: string;
  /** Always a fixed mask — the saved secret is never returned. */
  clientSecretMasked?: string;
  /** Where the authorize redirect starts; each mailbox's real data centre is learned at sign-in. */
  region: string;
  redirectUri: string;
  enabled: boolean;
  regions: { key: string; label: string }[];
}

export const adminIntegrationsService = {
  async connect(provider: AiProvider, apiKey: string): Promise<CredentialStatus> {
    const { data } = await adminAxiosClient.post<CredentialStatus>(`/integrations/admin/${provider}/connect`, { apiKey });
    return data;
  },

  async getStatus(provider: AiProvider): Promise<CredentialStatus> {
    const { data } = await adminAxiosClient.get<CredentialStatus>(`/integrations/admin/${provider}/status`);
    return data;
  },

  async disconnect(provider: AiProvider): Promise<void> {
    await adminAxiosClient.delete(`/integrations/admin/${provider}`);
  },

  // Distinct from getStatus() above — that's a DB-existence check
  // ("Configured"); this makes one real, minimal call through python-agent
  // using the already-connected key ("Verified").
  async verify(provider: AiProvider): Promise<{ ok: boolean; message: string }> {
    const { data } = await adminAxiosClient.post<{ ok: boolean; message: string }>(`/integrations/admin/${provider}/verify`);
    return data;
  },

  // Gmail's own Google OAuth app (Client ID/Secret) — a different shape
  // from the AI providers above (no apiKey, no /verify ping; see
  // backend/src/integrations/admin-integrations.controller.ts's own comment
  // on why). One platform-wide app for every organization's Gmail
  // mailboxes — ordinary customer users never see this, only reach the
  // read-only integrationsService.getGmailAppStatus() boolean check.
  async getGmailAppCredentialsStatus(): Promise<{ configured: boolean; clientId?: string; clientSecretMasked?: string }> {
    const { data } = await adminAxiosClient.get('/integrations/admin/gmail/app-credentials');
    return data;
  },

  async saveGmailAppCredentials(payload: { clientId: string; clientSecret: string }): Promise<void> {
    await adminAxiosClient.post('/integrations/admin/gmail/app-credentials', payload);
  },

  // Xero's own developer-portal app — same shape as Gmail's pair above, for
  // the same reason (one platform-wide app, not a per-organization one).
  async getXeroAppCredentialsStatus(): Promise<{ configured: boolean; clientId?: string; clientSecretMasked?: string }> {
    const { data } = await adminAxiosClient.get('/integrations/admin/xero/app-credentials');
    return data;
  },

  async saveXeroAppCredentials(payload: { clientId: string; clientSecret: string }): Promise<void> {
    await adminAxiosClient.post('/integrations/admin/xero/app-credentials', payload);
  },

  // MYOB's own developer-portal app — same platform-wide shape as Xero's
  // pair above. Separate from the per-connection company-file credential
  // pair every organization enters for itself (see myobService.ts) — this
  // is only the OAuth client Haive registers once with MYOB.
  async getMyobAppCredentialsStatus(): Promise<{ configured: boolean; clientId?: string; clientSecretMasked?: string }> {
    const { data } = await adminAxiosClient.get('/integrations/admin/myob/app-credentials');
    return data;
  },

  async saveMyobAppCredentials(payload: { clientId: string; clientSecret: string }): Promise<void> {
    await adminAxiosClient.post('/integrations/admin/myob/app-credentials', payload);
  },

  // Zoho Mail's own Zoho API Console app (platform-wide; super admin only). The secret may be omitted on later saves.
  async getZohoMailAppCredentialsStatus(): Promise<ZohoMailAppCredentialsStatus> {
    const { data } = await adminAxiosClient.get<ZohoMailAppCredentialsStatus>('/integrations/admin/zoho/app-credentials');
    return data;
  },

  async saveZohoMailAppCredentials(payload: {
    clientId: string;
    clientSecret?: string;
    region?: string;
    redirectUri?: string;
    enabled?: boolean;
  }): Promise<ZohoMailAppCredentialsStatus> {
    const { data } = await adminAxiosClient.post<ZohoMailAppCredentialsStatus>('/integrations/admin/zoho/app-credentials', payload);
    return data;
  },

  async setZohoMailEnabled(enabled: boolean): Promise<ZohoMailAppCredentialsStatus> {
    const { data } = await adminAxiosClient.post<ZohoMailAppCredentialsStatus>('/integrations/admin/zoho/enabled', { enabled });
    return data;
  },

  // Outlook / OneDrive's Azure App Registration — the only place it is set
  // (the backend and AI service read it from the database, never from .env).
  async getOutlookAppCredentialsStatus(): Promise<OutlookAppCredentialsStatus> {
    const { data } = await adminAxiosClient.get('/integrations/admin/outlook/app-credentials');
    return data;
  },

  async saveOutlookAppCredentials(payload: {
    clientId: string;
    clientSecret: string;
    redirectUri?: string;
    adminConsentRedirectUri?: string;
  }): Promise<void> {
    await adminAxiosClient.post('/integrations/admin/outlook/app-credentials', payload);
  },
};
