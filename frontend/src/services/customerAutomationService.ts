import { axiosClient } from '@/api/axiosClient';

// Customer Intelligence automation — backend customer-automation/ (GET/POST /customer-automation/…): remittance
// verification, where each data source stands (webhook vs polling, last sync, errors), manual "sync now" runs, and the
// follow-up → Tasks automation. Nothing here sends anything to a customer.

export type RemittanceStatus = 'received' | 'awaiting_verification' | 'verified' | 'rejected' | 'paid';

export interface RemittanceEvidence {
  kind: 'customer_file' | 'job_file' | 'provider_reference';
  fileId?: string;
  jobId?: string;
  name?: string;
  reference?: string;
  addedAt: string;
}

export interface Remittance {
  id: string;
  customerId?: string;
  quoteId?: string;
  quoteNumber?: string;
  invoiceNumber?: string;
  status: RemittanceStatus;
  statusLabel: string;
  amount?: number;
  currency?: string;
  paymentDate?: string;
  reference?: string;
  source: string;
  sourceLabel: string;
  signals: { source: string; signal: string }[];
  evidence: RemittanceEvidence[];
  verifiedBy?: string;
  verifiedAt?: string;
  rejectionReason?: string;
  settlement?: { by: 'provider' | 'manual'; provider?: string; paymentId?: string; confirmedByName?: string; note?: string; at: string };
  countedInPayments: boolean;
  gaps: string[];
  history: { at: string; byName?: string; action: string; from?: string; to?: string; note?: string }[];
  canVerify: boolean;
}

export interface RemittanceDetails {
  quoteId?: string;
  invoiceNumber?: string;
  amount?: number;
  currency?: string;
  paymentDate?: string;
  reference?: string;
  note?: string;
}

export interface SourceStatus {
  key: string;
  label: string;
  kind: 'crm' | 'payments' | 'accounting' | 'mail' | 'automation';
  connected: boolean;
  mechanism: 'webhook' | 'webhook_and_polling' | 'polling' | 'nightly_polling' | 'manual';
  mechanismNote: string;
  lastSyncAt?: string;
  status: 'ok' | 'error' | 'needs_reauth' | 'incomplete_setup' | 'not_connected' | 'never_run' | 'disabled';
  message?: string;
  records?: number;
}

export interface SyncStatus {
  sources: SourceStatus[];
  remittances: Record<string, number>;
  automation: { enabled: boolean; lastRunAt?: string };
}

export interface FollowUpHistory {
  optedOut: boolean;
  optOutReason?: string;
  log: { id: string; action: string; at: string; key?: string; taskId?: string; note?: string }[];
}

export interface AutomationSettings {
  enabled: boolean;
  startHour: number;
  endHour: number;
  workDays: number[];
  holidays: string[];
  suppressedEmails: string[];
  assignToRep: boolean;
  maxTasksPerRun: number;
}

const base = '/customer-automation';

export const customerAutomationService = {
  async syncStatus(): Promise<SyncStatus> {
    return (await axiosClient.get<SyncStatus>(`${base}/sync-status`)).data;
  },
  async syncAccounting(provider: 'xero' | 'zohobooks' | 'myob'): Promise<{ status: string; message?: string; payments: number; invoices: number }> {
    return (await axiosClient.post(`${base}/sync/accounting/${provider}`, {}, { timeout: 180_000 })).data;
  },
  async syncGmail(): Promise<{ mailbox: string; status: string; stored: number; message?: string }[]> {
    return (await axiosClient.post(`${base}/sync/gmail`, {}, { timeout: 180_000 })).data;
  },

  async remittances(params: { customerId?: string; status?: string; unmatched?: boolean } = {}): Promise<Remittance[]> {
    return (await axiosClient.get<Remittance[]>(`${base}/remittances`, { params: { ...params, unmatched: params.unmatched ? 'true' : undefined } })).data;
  },
  async scanRemittances(): Promise<{ created: number; confirmed: number }> {
    return (await axiosClient.post(`${base}/remittances/scan`, {})).data;
  },
  async createRemittance(body: RemittanceDetails): Promise<Remittance> {
    return (await axiosClient.post<Remittance>(`${base}/remittances`, body)).data;
  },
  async updateRemittance(id: string, body: RemittanceDetails): Promise<Remittance> {
    return (await axiosClient.patch<Remittance>(`${base}/remittances/${encodeURIComponent(id)}`, body)).data;
  },
  async addEvidence(id: string, body: { kind: RemittanceEvidence['kind']; fileId?: string; jobId?: string; reference?: string }): Promise<Remittance> {
    return (await axiosClient.post<Remittance>(`${base}/remittances/${encodeURIComponent(id)}/evidence`, body)).data;
  },
  async act(id: string, action: 'verify' | 'reject' | 'confirm_settlement' | 'reopen', body: { note?: string; reason?: string } = {}): Promise<Remittance> {
    return (await axiosClient.post<Remittance>(`${base}/remittances/${encodeURIComponent(id)}/actions/${action}`, body)).data;
  },
  async downloadEvidence(customerId: string, e: RemittanceEvidence): Promise<Blob> {
    const url = e.kind === 'job_file' ? `/customer-jobs/${encodeURIComponent(e.jobId ?? '')}/files/${encodeURIComponent(e.fileId ?? '')}` : `/customers/${encodeURIComponent(customerId)}/files/${encodeURIComponent(e.fileId ?? '')}`;
    return (await axiosClient.get<Blob>(url, { responseType: 'blob', timeout: 180_000 })).data;
  },

  async followUpHistory(customerId: string): Promise<FollowUpHistory> {
    return (await axiosClient.get<FollowUpHistory>(`${base}/customers/${encodeURIComponent(customerId)}/follow-ups`)).data;
  },
  async setOptOut(customerId: string, optedOut: boolean, reason?: string): Promise<void> {
    await axiosClient.put(`${base}/customers/${encodeURIComponent(customerId)}/follow-up-opt-out`, { optedOut, reason });
  },
  async automationSettings(): Promise<AutomationSettings> {
    return (await axiosClient.get<AutomationSettings>(`${base}/follow-up-automation/settings`)).data;
  },
  async saveAutomationSettings(patch: Partial<AutomationSettings>): Promise<AutomationSettings> {
    return (await axiosClient.put<AutomationSettings>(`${base}/follow-up-automation/settings`, patch)).data;
  },
  async runAutomation(): Promise<{ created: number; closed: number; customers: number }> {
    return (await axiosClient.post(`${base}/follow-up-automation/run`, {})).data;
  },
};
