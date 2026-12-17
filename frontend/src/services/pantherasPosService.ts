import { axiosClient } from '@/api/axiosClient';

export interface PantherasPosStatus {
  connected: boolean;
  baseUrl?: string;
  businessName?: string;
  currency?: string;
  /** The last successful sync. Undefined until the first one finishes. */
  lastSyncAt?: string;
  lastError?: string;
  paymentCount?: number;
}

/** The money received on one POS quotation. Amounts are in minor units. */
export interface PantherasPosPayment {
  providerPaymentId: string;
  quotationNumber: string;
  customerName?: string;
  amount: number;
  quotationTotal?: number;
  currency: string;
  paymentStatus: 'completed' | 'refunded' | 'cancelled';
  paymentMethodType?: string;
  paymentDate: string;
}

export interface PantherasPosSyncResult {
  read: number;
  payments: number;
  changed: number;
  failed: number;
}

export const pantherasPosService = {
  async getStatus(): Promise<PantherasPosStatus> {
    const { data } = await axiosClient.get<PantherasPosStatus>('/pantheras-pos/status');
    return data;
  },

  async testConnection(baseUrl: string, apiKey: string): Promise<{ ok: boolean; message: string }> {
    const { data } = await axiosClient.post('/pantheras-pos/test-connection', { baseUrl, apiKey });
    return data;
  },

  async connect(baseUrl: string, apiKey: string): Promise<PantherasPosStatus> {
    const { data } = await axiosClient.post<PantherasPosStatus>('/pantheras-pos/connect', { baseUrl, apiKey });
    return data;
  },

  async sync(): Promise<PantherasPosSyncResult> {
    const { data } = await axiosClient.post<PantherasPosSyncResult>('/pantheras-pos/sync');
    return data;
  },

  async listPayments(): Promise<PantherasPosPayment[]> {
    const { data } = await axiosClient.get<PantherasPosPayment[]>('/pantheras-pos/payments');
    return data;
  },

  async disconnect(): Promise<void> {
    await axiosClient.delete('/pantheras-pos/disconnect');
  },
};
