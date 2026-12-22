import { adminAxiosClient } from '@/api/adminAxiosClient';
import type { BrandingEditorApi } from '@/features/branding/BrandingApiContext';
import type { AuditEntry, BrandingAsset, BrandingConfig, BrandingState, BrandingVersion, CustomDomain, EffectiveBranding, EmailPreview } from '@/features/branding/types';

// HaiVE Super Admin's partner & white-label management (backend/src/partner-admin and
// backend/src/partners, under /v1/admin). A separate credential from the customer app
// (adminAxiosClient), so a customer session can never reach any of it.

export type PartnerType = 'reseller' | 'agency' | 'technology_partner' | 'enterprise_partner';
export type PartnerStatus = 'pending' | 'active' | 'suspended' | 'terminated';
export type PartnerBrandingModel = 'haive' | 'co_branded' | 'white_label';
export type CommissionType = 'none' | 'fixed' | 'percentage';
export type CommissionBasis = 'gross' | 'net_of_refunds' | 'net_of_refunds_and_tax';

export interface PartnerGrants {
  coBranding: boolean;
  whiteLabel: boolean;
  removeAttribution: boolean;
  customTheme: boolean;
  customEmail: boolean;
  customOnboarding: boolean;
  customDomains: boolean;
  maxCustomDomains: number;
}

export interface PartnerCommercial {
  planId?: string;
  monthlyFee?: number;
  annualFee?: number;
  currency?: string;
  defaultCustomerPlanId?: string;
  maxCustomerOrganizations?: number;
  includedAiCredits?: number;
  maxUsersPerOrganization?: number;
  maxAgentsPerOrganization?: number;
  allowedFeatures: string[];
}

export interface PartnerCommission {
  type: CommissionType;
  value: number;
  basis: CommissionBasis;
  status: 'active' | 'paused' | 'ended';
  startDate?: string;
  endDate?: string;
}

export interface Partner {
  id: string;
  companyName: string;
  slug: string;
  contactPerson?: string;
  contactEmail: string;
  contactPhone?: string;
  website?: string;
  country?: string;
  type: PartnerType;
  brandingModel: PartnerBrandingModel;
  status: PartnerStatus;
  grants: PartnerGrants;
  commercial: PartnerCommercial;
  commission: PartnerCommission;
  notes: string;
  suspendedAt?: string;
  suspendedReason?: string;
  createdAt?: string;
  updatedAt?: string;
  customerCount?: number;
}

export interface PartnerInput {
  companyName: string;
  contactPerson?: string;
  contactEmail: string;
  contactPhone?: string;
  website?: string;
  country?: string;
  type: PartnerType;
  brandingModel: PartnerBrandingModel;
  status?: 'pending' | 'active';
  notes?: string;
  grants?: Partial<PartnerGrants>;
  commercial?: Partial<PartnerCommercial>;
  commission?: PartnerCommission;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export interface PartnerCustomer {
  id: string;
  name: string;
  status: 'active' | 'suspended' | 'archived';
  accountType: 'main' | 'sub';
  parentOrganizationId: string | null;
  createdAt?: string;
  userCount: number;
  walletBalanceCredits: number | null;
  subscription: { status: string; planName: string | null; amount: number | null; currency: string | null; cycle: string | null; renewsAt: string | null } | null;
  brandingSource: 'organization' | 'partner';
}

export interface AnalyticsQuery {
  from?: string;
  to?: string;
  organizationId?: string;
  planId?: string;
  paymentStatus?: string;
  partnerId?: string;
}

export interface UsageReport {
  range: { from: string; to: string };
  totals: { creditsConsumed: number; providerCostUsd: number; requests: number };
  byOrganization: { organizationId: string; name: string; creditsConsumed: number; providerCostUsd: number; requests: number }[];
}

export interface RevenueReport {
  range: { from: string; to: string };
  commission: PartnerCommission;
  revenueByCurrency: Record<string, { gross: number; refunded: number; tax: number; net: number; payments: number; simulatedExcluded: number }>;
  payments: { id: string; organizationId: string; organizationName?: string | null; amount: number; currency: string; status: string; refundedAmount: number; simulated: boolean; createdAt: string }[];
  commissionByCurrency: Record<string, number>;
  outstanding: { pendingPayments: number; pastDueSubscriptions: number };
  notes: string[];
}

export interface PartnerSubscription {
  id: string;
  organizationId: string;
  organizationName: string;
  planId: string;
  planName: string | null;
  status: string;
  amount: number | null;
  currency: string | null;
  cycle: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  failedRenewals: number;
}

export interface PartnerSummary {
  range: { from: string; to: string };
  partners: { total: number; active: number; pending: number; suspended: number; terminated: number };
  customers: number;
  subscriptions: { live: number; mrrByCurrency: Record<string, number> };
  usage: { creditsConsumed: number; providerCostUsd: number; requests: number };
  revenueByCurrency: Record<string, number>;
  commissionAccruedByCurrency: Record<string, number>;
  outstanding: { pendingPayments: number; pastDueSubscriptions: number };
}

export type AdminBrandingState = BrandingState & { scope: 'partner' | 'organization'; adminManaged: boolean };
export type BrandingScope = 'partner' | 'organization';

export interface AdminDomain extends CustomDomain {
  suspended: boolean;
  partnerId?: string;
  organizationId?: string;
}

const base = (scope: BrandingScope, id: string) => `/v1/admin/${scope === 'partner' ? 'partners' : 'organizations'}/${encodeURIComponent(id)}`;

export const partnerAdminService = {
  // ---- partners --------------------------------------------------------------------
  async list(params: { search?: string; status?: PartnerStatus; type?: PartnerType; page?: number; limit?: number } = {}): Promise<Page<Partner>> {
    const { data } = await adminAxiosClient.get<Page<Partner>>('/v1/admin/partners', { params });
    return data;
  },
  async get(id: string): Promise<Partner> {
    const { data } = await adminAxiosClient.get<Partner>(`/v1/admin/partners/${encodeURIComponent(id)}`);
    return data;
  },
  async create(input: PartnerInput): Promise<Partner> {
    const { data } = await adminAxiosClient.post<Partner>('/v1/admin/partners', input);
    return data;
  },
  async update(id: string, input: Partial<PartnerInput>): Promise<Partner> {
    const { data } = await adminAxiosClient.patch<Partner>(`/v1/admin/partners/${encodeURIComponent(id)}`, input);
    return data;
  },
  async activate(id: string): Promise<Partner> {
    const { data } = await adminAxiosClient.post<Partner>(`/v1/admin/partners/${encodeURIComponent(id)}/activate`);
    return data;
  },
  async suspend(id: string, reason?: string): Promise<Partner> {
    const { data } = await adminAxiosClient.post<Partner>(`/v1/admin/partners/${encodeURIComponent(id)}/suspend`, { reason });
    return data;
  },
  async terminate(id: string, reason?: string): Promise<Partner> {
    const { data } = await adminAxiosClient.post<Partner>(`/v1/admin/partners/${encodeURIComponent(id)}/terminate`, { reason });
    return data;
  },
  async summary(query: AnalyticsQuery = {}): Promise<PartnerSummary> {
    const { data } = await adminAxiosClient.get<PartnerSummary>('/v1/admin/partners/summary', { params: query });
    return data;
  },

  // ---- customers -------------------------------------------------------------------
  async customers(id: string, params: { search?: string; status?: string; page?: number; limit?: number } = {}): Promise<Page<PartnerCustomer>> {
    const { data } = await adminAxiosClient.get<Page<PartnerCustomer>>(`/v1/admin/partners/${encodeURIComponent(id)}/customers`, { params });
    return data;
  },
  async createCustomer(id: string, input: { name: string; ownerEmail: string; ownerName?: string; sendInvite?: boolean }) {
    const { data } = await adminAxiosClient.post<{ id: string; name: string; ownerEmail: string; invited: boolean; activationLink?: string; emailSent?: boolean; emailProblem?: string }>(
      `/v1/admin/partners/${encodeURIComponent(id)}/customers`,
      input,
    );
    return data;
  },
  async assignCustomer(id: string, organizationId: string, confirmReassign = false) {
    const { data } = await adminAxiosClient.post(`/v1/admin/partners/${encodeURIComponent(id)}/customers/assign`, { organizationId, confirmReassign });
    return data;
  },
  async unassignCustomer(id: string, organizationId: string) {
    const { data } = await adminAxiosClient.post(`/v1/admin/partners/${encodeURIComponent(id)}/customers/${encodeURIComponent(organizationId)}/unassign`);
    return data;
  },

  // ---- analytics -------------------------------------------------------------------
  async usage(id: string, query: AnalyticsQuery = {}): Promise<UsageReport> {
    const { data } = await adminAxiosClient.get<UsageReport>(`/v1/admin/partners/${encodeURIComponent(id)}/usage`, { params: query });
    return data;
  },
  async revenue(id: string, query: AnalyticsQuery = {}): Promise<RevenueReport> {
    const { data } = await adminAxiosClient.get<RevenueReport>(`/v1/admin/partners/${encodeURIComponent(id)}/revenue`, { params: query });
    return data;
  },
  async subscriptions(id: string, query: AnalyticsQuery = {}): Promise<{ items: PartnerSubscription[]; mrr: Record<string, number>; total: number }> {
    const { data } = await adminAxiosClient.get(`/v1/admin/partners/${encodeURIComponent(id)}/subscriptions`, { params: query });
    return data;
  },

  // ---- domains ---------------------------------------------------------------------
  async domains(scope: BrandingScope, id: string): Promise<AdminDomain[]> {
    const { data } = await adminAxiosClient.get<AdminDomain[]>(`${base(scope, id)}/domains`);
    return data;
  },
  async allDomains(params: { domain?: string; status?: string } = {}): Promise<(AdminDomain & { organizationId?: string })[]> {
    const { data } = await adminAxiosClient.get('/v1/admin/custom-domains', { params });
    return data;
  },
  async addDomain(scope: BrandingScope, id: string, domain: string): Promise<AdminDomain> {
    const { data } = await adminAxiosClient.post<AdminDomain>(`${base(scope, id)}/domains`, { domain });
    return data;
  },
  async domainAction(scope: BrandingScope, id: string, domainId: string, action: 'verify' | 'check-ssl' | 'retry-ssl' | 'primary' | 'suspend' | 'resume') {
    const { data } = await adminAxiosClient.post(`${base(scope, id)}/domains/${encodeURIComponent(domainId)}/${action}`);
    return data;
  },
  async assignDomain(scope: BrandingScope, id: string, domainId: string, target: 'partner' | 'organization', organizationId?: string): Promise<AdminDomain> {
    const { data } = await adminAxiosClient.post<AdminDomain>(`${base(scope, id)}/domains/${encodeURIComponent(domainId)}/assign`, { target, organizationId });
    return data;
  },
  async removeDomain(scope: BrandingScope, id: string, domainId: string): Promise<void> {
    await adminAxiosClient.delete(`${base(scope, id)}/domains/${encodeURIComponent(domainId)}`);
  },
  async releaseDomain(domainId: string): Promise<void> {
    await adminAxiosClient.delete(`/v1/admin/custom-domains/${encodeURIComponent(domainId)}`);
  },

  // ---- branding --------------------------------------------------------------------
  async brandingState(scope: BrandingScope, id: string): Promise<AdminBrandingState> {
    const { data } = await adminAxiosClient.get<AdminBrandingState>(`${base(scope, id)}/branding`);
    return data;
  },
};

/** The existing branding editor panels, pointed at a partner's or an organization's admin endpoints. */
export function adminBrandingApi(scope: BrandingScope, id: string): BrandingEditorApi {
  const url = `${base(scope, id)}/branding`;
  return {
    queryRoot: `admin-branding:${scope}:${id}`,
    canPreviewInApp: false,
    state: async () => (await adminAxiosClient.get<BrandingState>(url)).data,
    saveDraft: async (config: BrandingConfig, expectedRevision: number) => (await adminAxiosClient.put<BrandingState>(`${url}/draft`, { config, expectedRevision })).data,
    discardDraft: async () => (await adminAxiosClient.post<BrandingState>(`${url}/draft/discard`)).data,
    publish: async (expectedRevision: number) => (await adminAxiosClient.post<BrandingState>(`${url}/publish`, { expectedRevision })).data,
    versions: async () => (await adminAxiosClient.get<BrandingVersion[]>(`${url}/versions`)).data,
    rollback: async (version: number) => (await adminAxiosClient.post<BrandingState>(`${url}/rollback`, { version })).data,
    preview: async () => (await adminAxiosClient.get<EffectiveBranding>(`${url}/preview`)).data,
    emailPreview: async (template: EmailPreview['template'], draft?: BrandingConfig) =>
      draft
        ? (await adminAxiosClient.post<EmailPreview>(`${url}/email-preview`, { template, config: draft })).data
        : (await adminAxiosClient.get<EmailPreview>(`${url}/email-preview`, { params: { template } })).data,
    audit: async (before?: string) => (await adminAxiosClient.get<AuditEntry[]>(`${url}/audit`, { params: { before, limit: 50 } })).data,
    uploadAsset: async (kind, file) => {
      const form = new FormData();
      form.append('file', file);
      return (await adminAxiosClient.post<BrandingAsset>(`${url}/assets`, form, { params: { kind } })).data;
    },
    assetObjectUrl: async (assetId: string) => {
      const { data } = await adminAxiosClient.get<Blob>(`${url}/assets/${encodeURIComponent(assetId)}/preview`, { responseType: 'blob' });
      return URL.createObjectURL(data);
    },
  };
}
