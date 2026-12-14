import { axiosClient } from '@/api/axiosClient';
import type {
  AiConfiguration,
  AiConfigurationState,
  AuditEntry,
  BrandingAsset,
  BrandingCapabilities,
  BrandingConfig,
  BrandingState,
  BrandingVersion,
  CustomDomain,
  EffectiveBranding,
  EmailPreview,
  IndustryConfiguration,
  IndustryTemplate,
  IndustryTemplateSummary,
  OnboardingStep,
  PublicBranding,
  AssetKind,
} from '@/features/branding/types';

// Branding & White Label, Industry, AI configuration and custom domains
// (backend/src/branding, all under /v1). Every call is scoped by the signed-in
// organization on the server; nothing here passes an organization id.

export const BRANDING_QUERY = 'branding';

export interface BrandingAssignment {
  origin: 'organization' | 'partner' | 'haive';
  managedBy: 'haive';
  partner: { companyName: string } | null;
  branding: EffectiveBranding;
  published: boolean;
  /** True only when the rollback switch restores self-service editing. */
  customerEditing: boolean;
  domains: { domain: string; isPrimary: boolean; sslStatus: string }[];
}

export const brandingService = {
  // ---- what the app shows ----------------------------------------------------------
  async publicBranding(host: string): Promise<PublicBranding> {
    const { data } = await axiosClient.get<PublicBranding>('/v1/branding/public', { params: { host } });
    return data;
  },
  /** Read-only: who manages this organization's branding, and what it currently looks like. */
  async assignment(): Promise<BrandingAssignment> {
    const { data } = await axiosClient.get<BrandingAssignment>('/v1/branding/assignment');
    return data;
  },
  async effective(): Promise<EffectiveBranding> {
    const { data } = await axiosClient.get<EffectiveBranding>('/v1/branding/effective');
    return data;
  },

  // ---- administration --------------------------------------------------------------
  async state(): Promise<BrandingState> {
    const { data } = await axiosClient.get<BrandingState>('/v1/branding');
    return data;
  },
  async saveDraft(config: BrandingConfig, expectedRevision: number): Promise<BrandingState> {
    const { data } = await axiosClient.put<BrandingState>('/v1/branding/draft', { config, expectedRevision });
    return data;
  },
  async discardDraft(): Promise<BrandingState> {
    const { data } = await axiosClient.post<BrandingState>('/v1/branding/draft/discard');
    return data;
  },
  async publish(expectedRevision: number): Promise<BrandingState> {
    const { data } = await axiosClient.post<BrandingState>('/v1/branding/publish', { expectedRevision });
    return data;
  },
  async versions(): Promise<BrandingVersion[]> {
    const { data } = await axiosClient.get<BrandingVersion[]>('/v1/branding/versions');
    return data;
  },
  async rollback(version: number): Promise<BrandingState> {
    const { data } = await axiosClient.post<BrandingState>('/v1/branding/rollback', { version });
    return data;
  },
  async preview(): Promise<EffectiveBranding> {
    const { data } = await axiosClient.get<EffectiveBranding>('/v1/branding/preview');
    return data;
  },
  /** With `draft`, an unsaved draft is rendered as typed; nothing is saved or sent. */
  async emailPreview(template: EmailPreview['template'], draft?: BrandingConfig): Promise<EmailPreview> {
    const { data } = draft
      ? await axiosClient.post<EmailPreview>('/v1/branding/email-preview', { template, config: draft })
      : await axiosClient.get<EmailPreview>('/v1/branding/email-preview', { params: { template } });
    return data;
  },
  async capabilities(): Promise<BrandingCapabilities> {
    const { data } = await axiosClient.get<BrandingCapabilities>('/v1/branding/capabilities');
    return data;
  },
  async onboarding(): Promise<OnboardingStep[]> {
    const { data } = await axiosClient.get<OnboardingStep[]>('/v1/branding/onboarding');
    return data;
  },
  async audit(before?: string): Promise<AuditEntry[]> {
    const { data } = await axiosClient.get<AuditEntry[]>('/v1/branding/audit', { params: { before, limit: 50 } });
    return data;
  },

  // ---- images ----------------------------------------------------------------------
  async assets(): Promise<BrandingAsset[]> {
    const { data } = await axiosClient.get<BrandingAsset[]>('/v1/branding/assets');
    return data;
  },
  async uploadAsset(kind: AssetKind, file: File): Promise<BrandingAsset> {
    const form = new FormData();
    form.append('file', file);
    const { data } = await axiosClient.post<BrandingAsset>('/v1/branding/assets', form, { params: { kind } });
    return data;
  },
  async deleteAsset(id: string): Promise<void> {
    await axiosClient.delete(`/v1/branding/assets/${encodeURIComponent(id)}`);
  },
  /** An unpublished image needs the session, so it is fetched (not linked) and shown as an object URL. */
  async assetObjectUrl(id: string): Promise<string> {
    const { data } = await axiosClient.get<Blob>(`/v1/branding/assets/${encodeURIComponent(id)}/preview`, { responseType: 'blob' });
    return URL.createObjectURL(data);
  },

  // ---- custom domains --------------------------------------------------------------
  async domains(): Promise<CustomDomain[]> {
    const { data } = await axiosClient.get<CustomDomain[]>('/v1/branding/domains');
    return data;
  },
  async addDomain(domain: string): Promise<CustomDomain> {
    const { data } = await axiosClient.post<CustomDomain>('/v1/branding/domains', { domain });
    return data;
  },
  async verifyDomain(id: string): Promise<CustomDomain> {
    const { data } = await axiosClient.post<CustomDomain>(`/v1/branding/domains/${encodeURIComponent(id)}/verify`);
    return data;
  },
  async checkDomainSsl(id: string): Promise<CustomDomain> {
    const { data } = await axiosClient.post<CustomDomain>(`/v1/branding/domains/${encodeURIComponent(id)}/check-ssl`);
    return data;
  },
  async retryDomainSsl(id: string): Promise<CustomDomain> {
    const { data } = await axiosClient.post<CustomDomain>(`/v1/branding/domains/${encodeURIComponent(id)}/retry-ssl`);
    return data;
  },
  async setPrimaryDomain(id: string): Promise<CustomDomain[]> {
    const { data } = await axiosClient.post<CustomDomain[]>(`/v1/branding/domains/${encodeURIComponent(id)}/primary`);
    return data;
  },
  async removeDomain(id: string): Promise<void> {
    await axiosClient.delete(`/v1/branding/domains/${encodeURIComponent(id)}`);
  },

  // ---- industry --------------------------------------------------------------------
  async industries(): Promise<IndustryTemplateSummary[]> {
    const { data } = await axiosClient.get<IndustryTemplateSummary[]>('/v1/industry/templates');
    return data;
  },
  async industry(id: string): Promise<IndustryTemplate> {
    const { data } = await axiosClient.get<IndustryTemplate>(`/v1/industry/templates/${encodeURIComponent(id)}`);
    return data;
  },
  async industryConfiguration(): Promise<{ configuration: IndustryConfiguration | null; template: IndustryTemplate | null }> {
    const { data } = await axiosClient.get('/v1/industry/configuration');
    return data;
  },
  async saveIndustryConfiguration(input: Omit<IndustryConfiguration, 'appliedAgentRoles' | 'updatedAt'>) {
    const { data } = await axiosClient.put<{ configuration: IndustryConfiguration; template: IndustryTemplate }>('/v1/industry/configuration', input);
    return data;
  },
  async applyIndustry(industryId: string, createAgents: boolean) {
    const { data } = await axiosClient.post<{ configuration: IndustryConfiguration; template: IndustryTemplate; createdAgents: string[]; planReviewEnabled: boolean }>(
      '/v1/industry/apply',
      { industryId, createAgents },
    );
    return data;
  },

  // ---- AI configuration ------------------------------------------------------------
  async aiConfiguration(): Promise<AiConfigurationState> {
    const { data } = await axiosClient.get<AiConfigurationState>('/v1/ai-configuration');
    return data;
  },
  async saveAiConfiguration(input: Omit<AiConfiguration, 'version' | 'updatedAt'> & { expectedVersion: number }): Promise<AiConfigurationState> {
    const { data } = await axiosClient.put<AiConfigurationState>('/v1/ai-configuration', input);
    return data;
  },
};

/** The server's words for a failed request, else a fallback. */
export function brandingError(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { message?: unknown } } })?.response?.data;
  const message = data?.message;
  if (Array.isArray(message)) return message.join(' ');
  if (typeof message === 'string' && message) return message;
  if (message && typeof message === 'object' && 'message' in message) return String((message as { message: unknown }).message);
  return fallback;
}
