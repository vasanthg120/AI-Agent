import type { Metric } from '../assistant/conversation-settings';
import type { InsightKind } from './insight.types';

/**
 * Which of a person's followed topics (AI Conversations settings → metrics) each
 * kind of finding belongs to. Haive's briefing and alerts leave out a finding
 * whose topic the person chose not to follow; null = always said.
 */
export const INSIGHT_METRIC: Record<InsightKind, Metric | null> = {
  revenue_pace: 'revenue',
  stalled_deals: 'pipeline',
  past_due_deals: 'pipeline',
  customer_at_risk: 'quotations',
  quotes_waiting: 'quotations',
  enquiries_waiting: 'emails',
  emails_overdue: 'emails',
  sync_problem: 'syncHealth',
  call_review: 'calls',
  call_highlight: 'calls',
  call_trend: 'team',
  overdue_follow_ups: 'team',
  // Margins are quotation figures; overdue bills have no topic of their own, so they are always said.
  low_margin_quotes: 'quotations',
  overdue_bills: null,
};
