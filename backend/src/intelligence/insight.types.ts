// What Haive's background intelligence finds, in one shape for every agent.
//
// An insight is a counted fact about a business (never a guess written by an AI):
// a detector reads the records, decides whether something needs attention, and
// says why it matters, with the records it rests on as evidence. The AI is only
// asked about it later, when a person opens it ("Discuss with Haive").

export type AgentId = 'orchestrator' | 'business' | 'sales' | 'customer' | 'calls' | 'employee' | 'finance' | 'action';

export type InsightKind =
  | 'revenue_pace'
  | 'stalled_deals'
  | 'past_due_deals'
  | 'customer_at_risk'
  | 'quotes_waiting'
  | 'enquiries_waiting'
  | 'emails_overdue'
  | 'sync_problem'
  | 'call_review'
  | 'call_highlight'
  | 'call_trend'
  | 'overdue_follow_ups'
  | 'low_margin_quotes'
  | 'overdue_bills';

export type InsightPriority = 'critical' | 'high' | 'medium' | 'low';
// risk: something is going wrong; opportunity: something can be won; positive: something went well.
export type InsightTone = 'risk' | 'opportunity' | 'positive';
export type InsightStatus = 'open' | 'resolved' | 'dismissed';

export const PRIORITY_RANK: Record<InsightPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** One record an insight rests on, as a person would check it. */
export interface Evidence {
  label: string;
  value: string;
  // Which records it comes from.
  source: 'deals' | 'quotes' | 'emails' | 'calls' | 'tasks' | 'sync' | 'revenue' | 'finance';
  // Where to open it in HaiVE.
  link?: string;
  // The record's id (a deal, a call, a quotation…).
  ref?: string;
  // Seconds into a call, for a quote from a call transcript.
  at?: number | null;
}

/** What an insight is about. */
export interface InsightEntity {
  type: 'business' | 'deal' | 'customer' | 'call' | 'person' | 'integration';
  id?: string;
  name: string;
}

export type ActionKind = 'deal_follow_up_task' | 'give_task' | 'self_reminder';

/** An action Haive can prepare from an insight (run only after a person approves it). */
export interface SuggestedAction {
  kind: ActionKind;
  label: string;
  params: Record<string, unknown>;
}

/** What a detector returns: everything but the bookkeeping. */
export interface InsightDraft {
  kind: InsightKind;
  agent: AgentId;
  // Unique within the business: the same condition found again updates the same insight.
  key: string;
  priority: InsightPriority;
  tone: InsightTone;
  // 0..1 — how sure the detector is that this is real (small samples and proxies are less sure).
  confidence: number;
  title: string;
  whyItMatters: string;
  evidence: Evidence[];
  entity?: InsightEntity;
  // The person it is about (their call, their tasks): they see it too, not only managers.
  subjectUserId?: string;
  link?: string;
  // What a person can ask Haive about it (opens a conversation that has the insight as context).
  discussPrompt: string;
  suggestedActions: SuggestedAction[];
  metrics?: Record<string, number>;
  // Changes when the situation changes materially: a dismissed insight comes back then.
  fingerprint: string;
}

/** An insight as stored (ai_insights) and shown. */
export interface Insight extends InsightDraft {
  id: string;
  organizationId: string;
  businessName: string;
  status: InsightStatus;
  firstSeenAt: Date;
  lastSeenAt: Date;
  resolvedAt?: Date;
  dismissedAt?: Date;
  dismissedBy?: string;
  feedback?: { useful: boolean; by: string; at: Date; note?: string }[];
}
