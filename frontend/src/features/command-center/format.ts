import type { AgentId, InsightPriority } from '@/services/intelligenceService';

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ago(at: string | Date | null | undefined, now = Date.now()): string {
  if (!at) return '';
  const seconds = Math.max(0, Math.round((now - new Date(at).getTime()) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export const PRIORITY_LABEL: Record<InsightPriority, string> = { critical: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };

// The short names the filters and cards use.
export const AGENT_SHORT: Record<AgentId, string> = {
  orchestrator: 'Connections',
  business: 'Revenue',
  sales: 'Sales',
  customer: 'Customers',
  calls: 'Calls',
  employee: 'Team',
  finance: 'Quotations',
  action: 'Actions',
};

export const TRIGGER_LABEL: Record<string, string> = { schedule: 'Scheduled look', event: 'Something changed', manual: 'Asked to look', approval: 'Approved action' };
