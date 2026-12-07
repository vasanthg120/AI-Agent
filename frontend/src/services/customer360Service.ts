import { axiosClient } from '@/api/axiosClient';
import type { BadgeVariant } from '@/components/ui';

// Customer 360° — backend Customer360Service.profile (GET /customer-intelligence/:org/:id). Every figure is worked
// out on the server from the records the Customers page already has; this page only shows it. Only the fields the
// 360° tab reads are typed here.

export type Provenance = 'source' | 'calculated' | 'inferred';
export type ProgressStatus = 'nothing_due' | 'unpaid' | 'partially_paid' | 'paid' | 'overpaid';

export interface PaymentProgress {
  total: number;
  paid: number;
  outstanding: number;
  overpaidBy: number;
  paidPct: number | null;
  outstandingPct: number | null;
  status: ProgressStatus;
}

export interface PaymentLedgerRow {
  kind: 'quotation' | 'invoice';
  id: string;
  number?: string;
  date?: string;
  currency: string;
  progress: PaymentProgress;
  basis: 'verified' | 'reported' | 'mixed' | 'none' | 'recorded';
  dueDate?: string;
  overdueDays: number | null;
  lastPaymentAt?: string;
  refunded: number;
  transactions: { id: string; source: string; amount: number; refunded: number; net: number; date: string; method?: string; reference?: string; counted: boolean; duplicateOf?: string }[];
  related?: { kind: 'quotation' | 'invoice'; id?: string; number?: string };
  unverified: boolean;
}

export interface QuotationCommunication {
  quotationId: string;
  number: string;
  link: string;
  initialEmails: number;
  followUpsSent: number;
  customerReplies: number;
  repliedAfterFollowUps: number | null;
  lastOutgoingAt?: string;
  lastReplyAt?: string;
  status: 'customer_responded' | 'awaiting_customer' | 'awaiting_us' | 'no_linked_email';
  history: { id: string; direction: 'received' | 'sent'; at: string; subject: string; role: string }[];
}

export interface PlannedFollowUp {
  key: string;
  kind: 'quotation' | 'payment';
  refId: string;
  label: string;
  status: 'due' | 'scheduled' | 'suppressed' | 'limit_reached';
  dueAt?: string;
  attempts: number;
  maxAttempts: number;
  reason: string;
  provenance: Provenance;
}

export interface LifecycleStep {
  key: string;
  label: string;
  state: 'done' | 'current' | 'waiting' | 'not_reached' | 'skipped' | 'closed';
  at?: string;
  detail: string;
  provenance: Provenance;
}

export interface Customer360 {
  business: { id: string; name: string; currency: string };
  customer: { id: string; name: string; company?: string; sources: string[] | unknown; owner?: string };
  relationship: { stage: string; badges: { key: string; label: string; tone: BadgeVariant; reasons: string[] }[] };
  health: {
    score: number | null;
    band: 'healthy' | 'needs_attention' | 'at_risk' | 'not_enough_data';
    bandLabel: string;
    explanation: string;
    parts: { key: string; label: string; score: number | null; weight: number; reason: string }[];
    trend: { day: string; score: number }[];
  };
  healthChange: { sinceDay: string; from: number | null; to: number | null; changes: { key: string; label: string; from: number | null; to: number | null; reason: string }[] } | null;
  revenue: { lifetimeRevenue: number; completedOrders: number; openQuotes: number; openQuoteValue: number };
  quotations: { id: string; number?: string; name?: string; date?: string; amount: number; state: string; stateLabel: string; expiresAt?: string }[];
  paymentIntelligence: {
    currency: string;
    tracked: boolean;
    totals: PaymentProgress & { overdue: number; label: string };
    quotations: PaymentLedgerRow[];
    invoices: PaymentLedgerRow[];
    maxOverdueDays: number | null;
  };
  communication: {
    received: number;
    sent: number;
    analysedEmails: number;
    threads: number;
    followUpsSent: number;
    customerReplies: number;
    pendingOurReplies: number;
    awaitingCustomer: number;
    unansweredFollowUps: number;
    avgCustomerResponseHours: number | null;
    lastIncomingAt?: string;
    lastOutgoingAt?: string;
    daysSinceLastResponse: number | null;
    followUpConversionPct: number | null;
    delivery: { tracked: boolean; note: string };
    quotations: QuotationCommunication[];
  };
  calls: { stats: { total: number; incoming: number; outgoing: number; missed: number; lastCallAt?: string } };
  followUpPlan: PlannedFollowUp[];
  lifecycle: { stage: string; steps: LifecycleStep[] };
  timeline: { at: string; kind: string; group: string; title: string; detail?: string; amount?: number; attention?: boolean }[];
  actions: {
    key: string;
    action: string;
    reason: string;
    priority: 'high' | 'medium' | 'low';
    deadline: string;
    outcome: string;
    source: 'rules' | 'ai';
    evidence: { kind: string; id?: string; label: string }[];
    status: 'open' | 'accepted' | 'dismissed' | 'follow_up';
  }[];
  report: { summary?: string; generatedAt: string; stale: boolean } | null;
  gaps: string[];
  generatedAt: string;
}

export const customer360Service = {
  /** "current" = the business the caller is signed in to (the Customers page's own). */
  async get(customerId: string, org = 'current'): Promise<Customer360> {
    const { data } = await axiosClient.get<Customer360>(`/customer-intelligence/${encodeURIComponent(org)}/${encodeURIComponent(customerId)}`);
    return data;
  },
  /** Accept or dismiss a suggested action — records the decision only; never sends anything. */
  async decide(customerId: string, key: string, decision: 'accepted' | 'dismissed', org = 'current'): Promise<void> {
    await axiosClient.post(`/customer-intelligence/${encodeURIComponent(org)}/${encodeURIComponent(customerId)}/actions`, { key, decision });
  },
};
