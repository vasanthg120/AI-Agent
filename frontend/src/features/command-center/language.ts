import type { AgentId, AiAction, Insight, InsightPriority } from '@/services/intelligenceService';

// The words Haive uses with people. Everything on Home, My Actions and Haive
// at Work speaks about the business, not about agents, runs or findings.

/** The part of the business each agent looks after. */
export const AREA: Record<AgentId, string> = {
  orchestrator: 'Connections',
  business: 'Revenue',
  sales: 'Sales',
  customer: 'Customers',
  calls: 'Calls',
  employee: 'Team',
  finance: 'Quotations',
  action: 'Approved actions',
};

/** What Haive does there, in a sentence. */
export const WORK: Record<AgentId, string> = {
  orchestrator: 'Keeps your mailbox and CRM connections working',
  business: 'Monitors revenue and pipeline against last month',
  sales: 'Watches open deals for any going quiet or past their closing date',
  customer: 'Watches customer emails, enquiries and quotations for anyone left waiting',
  calls: 'Analyses sales calls for problems and good examples',
  employee: 'Follows the team’s follow-ups and call quality',
  finance: 'Keeps quotations awaiting a customer’s decision in view',
  action: 'Carries out the actions you approve, exactly as approved',
};

export const PRIORITY_WORD: Record<InsightPriority, string> = { critical: 'Urgent', high: 'Important', medium: 'Worth a look', low: 'For your information' };
export const PRIORITY_RANK: Record<InsightPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export const byPriority = (a: Insight, b: Insight) =>
  PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();

/** A mailbox or CRM connection that stopped: "Connection needs fixing". */
export const isConnectionProblem = (i: Insight) => i.kind === 'sync_problem';

// Trends are things to know, not things to fix: they belong with the changes.
const TREND_KINDS = new Set(['revenue_pace', 'call_trend', 'call_highlight']);

/** A change in the business (a trend, an opportunity, good news), not a problem to act on. */
export const isChange = (i: Insight) => TREND_KINDS.has(i.kind) || i.tone !== 'risk';

/** What the label on a finding says: how pressing it is, or what kind of news it is. */
export function findingWord(i: Insight): string {
  if (isConnectionProblem(i)) return 'Connection needs fixing';
  if (i.tone === 'positive') return 'Good news';
  if (i.tone === 'opportunity') return 'Opportunity';
  if (TREND_KINDS.has(i.kind)) return 'Trend';
  return PRIORITY_WORD[i.priority];
}

/**
 * The one split of Haive's open findings, used by Home and My Actions alike, so
 * nothing shows twice: an issue whose next step is already waiting for your
 * decision appears as that decision; changes and opportunities are kept apart
 * from issues.
 */
export function splitFindings(insights: Insight[], decisions: AiAction[]) {
  const waiting = new Set(decisions.map((a) => a.insightId).filter((id): id is string => !!id));
  const open = insights.filter((i) => i.status === 'open');
  return {
    issues: open.filter((i) => !isChange(i) && !waiting.has(i.id)).sort(byPriority),
    changes: open.filter(isChange).sort((a, b) => Number(a.tone === 'positive') - Number(b.tone === 'positive') || byPriority(a, b)),
  };
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Good morning" by the person's own clock. */
export function greeting(now = new Date()): string {
  const h = now.getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

/** Why a prepared action waits for a person, from the server's policy level. */
export const LEVEL_WHY: Record<number, string> = {
  1: 'Haive may do this on its own.',
  2: 'Haive prepares it; a person uses it.',
  3: 'Haive does this only after a person approves it.',
  4: 'Haive never does this.',
};

/** A sentence from an error message: "Internal server error" → "Internal server error." */
export const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
