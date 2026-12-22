import { axiosClient } from '@/api/axiosClient';
import type { FinanceDocument, FinanceFilters } from './financeDocumentsService';
import { toFinanceFilterParams } from './financeDocumentsService';

export interface CurrencyAmount {
  currency: string;
  count: number;
  value: number;
}

/** `value` is in `currency` alone; byCurrency has every currency. Different currencies are never added together. */
export interface AmountSummary {
  count: number;
  value: number;
  currency: string;
  byCurrency: CurrencyAmount[];
}

/** Everything in the reporting currency, at the business's own exchange rates. */
export interface ConvertedSummary {
  currency: string;
  totalVendorPayments: number;
  totalExpenses: number;
  pendingPayments: number;
  overduePayments: number;
  rates: { fromCurrency: string; toCurrency: string; rate: number; asOf: string; source: string }[];
  // Currencies with no rate: their documents are not in the figures above.
  missingRates: string[];
}

export interface ExchangeRate {
  _id: string;
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  asOf: string;
  source: string;
}

export interface MonthlyExpensePoint {
  period: string;
  currency: string;
  amount: number;
  byCurrency: CurrencyAmount[];
}

export interface BreakdownEntry {
  key: string;
  currency: string;
  count: number;
  value: number;
}

export interface Breakdown {
  totalCount: number;
  taggedCount: number;
  coveragePct: number;
  breakdown: BreakdownEntry[];
}

export interface SubscriptionCosts {
  currency: string;
  totalCount: number;
  totalAmount: number;
  totalByCurrency: CurrencyAmount[];
  microsoftCount: number;
  microsoftAmount: number;
  microsoftByCurrency: CurrencyAmount[];
  breakdown: BreakdownEntry[];
}

export interface FinanceSummaryResult {
  prioritizedPayments: { vendorName: string; documentId: string; amount?: number; currency?: string; rationale: string }[];
  flaggedAnomalies: { documentId?: string; vendorName: string; anomalyType: string; note: string }[];
  aiSummary: string;
  generatedAt: string;
}

export interface FinanceDashboardOverview {
  period: string;
  // "Today" in the business's own time zone, which decides what is overdue.
  asOf: string;
  timeZone: string;
  currency: string;
  reportingCurrency: string;
  currencies: string[];
  // Documents in view that no total includes.
  excluded: { cancelled: number; duplicate: number; processing: number; extractionFailed: number };
  partPaymentsWithoutAmount: number;
  converted: ConvertedSummary | null;
  filtersApplied: FinanceFilters;
  summary: {
    totalVendorPayments: AmountSummary;
    totalExpenses: AmountSummary;
    paymentsMade: AmountSummary;
    // What is still owed, overdue included.
    pendingPayments: AmountSummary;
    overduePayments: AmountSummary;
    upcomingDuePayments: AmountSummary;
  };
  monthlyExpenseTrend: MonthlyExpensePoint[];
  vendorSpending: Breakdown;
  categorySpending: Breakdown;
  microsoftSubscriptionCosts: SubscriptionCosts;
  deliveryShippingCosts: AmountSummary;
  taxBreakdown: Breakdown;
  paymentMethodBreakdown: Breakdown;
  recentDocuments: FinanceDocument[];
  reviewQueueCount: number;
  aiInsight: string;
  // Genuine on-demand LLM summary (Phase 12) — distinct from the always-on
  // rule-based aiInsight string above; null until "Generate AI Summary" has
  // been triggered at least once today. Named distinctly from `summary`
  // above (the aggregate stats block) to avoid colliding with it.
  aiGeneratedSummary: FinanceSummaryResult | null;
}

export interface FinancePreset {
  _id: string;
  name: string;
  filters: FinanceFilters;
  hiddenWidgets: string[];
}

export interface UpsertFinancePresetPayload {
  name: string;
  filters: FinanceFilters;
  hiddenWidgets: string[];
}

export const financeDashboardService = {
  async getOverview(filters: FinanceFilters, months?: number): Promise<FinanceDashboardOverview> {
    const { data } = await axiosClient.get<FinanceDashboardOverview>('/finance/dashboard/overview', {
      params: toFinanceFilterParams(filters, { months }),
    });
    return data;
  },

  async generateSummary(regenerate = false): Promise<{ summary: FinanceSummaryResult; cached: boolean }> {
    const { data } = await axiosClient.post<{ summary: FinanceSummaryResult; cached: boolean }>(
      '/finance/dashboard/generate-summary',
      { regenerate },
    );
    return data;
  },

  async listExchangeRates(): Promise<ExchangeRate[]> {
    const { data } = await axiosClient.get<ExchangeRate[]>('/finance/exchange-rates');
    return data;
  },

  async saveExchangeRate(payload: Omit<ExchangeRate, '_id'>): Promise<ExchangeRate> {
    const { data } = await axiosClient.put<ExchangeRate>('/finance/exchange-rates', payload);
    return data;
  },

  async deleteExchangeRate(id: string): Promise<void> {
    await axiosClient.delete(`/finance/exchange-rates/${id}`);
  },

  async listPresets(): Promise<FinancePreset[]> {
    const { data } = await axiosClient.get<FinancePreset[]>('/finance/presets');
    return data;
  },

  async createPreset(payload: UpsertFinancePresetPayload): Promise<FinancePreset> {
    const { data } = await axiosClient.post<FinancePreset>('/finance/presets', payload);
    return data;
  },

  async updatePreset(id: string, payload: UpsertFinancePresetPayload): Promise<FinancePreset> {
    const { data } = await axiosClient.patch<FinancePreset>(`/finance/presets/${id}`, payload);
    return data;
  },

  async deletePreset(id: string): Promise<void> {
    await axiosClient.delete(`/finance/presets/${id}`);
  },
};
