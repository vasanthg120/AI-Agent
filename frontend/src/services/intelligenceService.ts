import { axiosClient } from '@/api/axiosClient';

// Haive's background intelligence (backend/src/intelligence): findings the
// agents keep and resolve on their own, the actions they prepare for approval,
// and what each agent did.

export type AgentId = 'orchestrator' | 'business' | 'sales' | 'customer' | 'calls' | 'employee' | 'finance' | 'action';
export type InsightPriority = 'critical' | 'high' | 'medium' | 'low';
export type InsightTone = 'risk' | 'opportunity' | 'positive';
export type InsightStatus = 'open' | 'resolved' | 'dismissed';

export interface Evidence {
  label: string;
  value: string;
  source: 'deals' | 'quotes' | 'emails' | 'calls' | 'tasks' | 'sync' | 'revenue' | 'finance';
  link?: string;
  ref?: string;
  at?: number | null;
}

export interface SuggestedAction {
  kind: string;
  label: string;
  params: Record<string, unknown>;
}

export interface Insight {
  id: string;
  organizationId: string;
  businessName: string;
  kind: string;
  agent: AgentId;
  key: string;
  priority: InsightPriority;
  tone: InsightTone;
  confidence: number;
  title: string;
  whyItMatters: string;
  evidence: Evidence[];
  entity?: { type: string; id?: string; name: string };
  subjectUserId?: string;
  link?: string;
  discussPrompt: string;
  suggestedActions: SuggestedAction[];
  status: InsightStatus;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
  dismissedAt?: string;
  feedback?: { useful: boolean; by: string; at: string; note?: string }[];
  lastAction?: { summary: string; at: string };
}

export type ActionStatus = 'proposed' | 'executing' | 'done' | 'failed' | 'rejected' | 'expired';

export interface AiAction {
  id: string;
  organizationId: string;
  businessName: string;
  kind: string;
  level: 1 | 2 | 3 | 4;
  title: string;
  detail?: string;
  params: Record<string, string>;
  status: ActionStatus;
  insightId?: string;
  insightTitle?: string;
  proposedBy: { agent: AgentId; userId?: string };
  createdAt: string;
  decidedBy?: string;
  decidedByName?: string;
  decidedAt?: string;
  result?: { summary: string; link?: string };
  error?: string;
  audit: { at: string; event: string; by?: string; note?: string }[];
}

export interface AgentRun {
  id: string;
  organizationId: string;
  businessName?: string;
  agent: AgentId;
  trigger: 'schedule' | 'event' | 'manual' | 'approval';
  status: 'running' | 'succeeded' | 'failed';
  summary: string;
  found?: number;
  created?: number;
  resolved?: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface IntelligenceOverview {
  wholeBusiness: boolean;
  businesses: { id: string; name: string }[];
  counts: { open: number; byPriority: Record<string, number>; byAgent: Record<string, number>; resolvedThisWeek: number; actionsWaiting: number };
  insights: Insight[];
  recent: Insight[];
  runs: AgentRun[];
  actions: AiAction[];
  enabled: boolean;
  generatedAt: string;
}

export interface AgentProfile {
  id: AgentId;
  name: string;
  role: string;
  watches: string[];
  finds: string[];
  canDo: string[];
  usesAi: string;
  open: number;
  stats: { runs: number; failed: number; found: number; avgMs: number | null; lastRunAt: string | null; lastStatus: string | null } | null;
}

export interface AgentWorkforce {
  agents: AgentProfile[];
  runs: AgentRun[];
  events: { pending: number; dead: number; processedToday: number; lastProcessedAt: string | null };
  enabled: boolean;
}

export interface PolicyEntry {
  id: string;
  level: 1 | 2 | 3 | 4;
  label: string;
  how: string;
  executable: boolean;
}

export const INTELLIGENCE_QUERY = 'intelligence';

export const intelligenceService = {
  async overview(): Promise<IntelligenceOverview> {
    const { data } = await axiosClient.get<IntelligenceOverview>('/intelligence/overview');
    return data;
  },
  async insights(status: InsightStatus | 'all' = 'open'): Promise<Insight[]> {
    const { data } = await axiosClient.get<Insight[]>('/intelligence/insights', { params: { status } });
    return data;
  },
  async dismiss(id: string): Promise<Insight> {
    const { data } = await axiosClient.post<Insight>(`/intelligence/insights/${id}/dismiss`);
    return data;
  },
  async restore(id: string): Promise<Insight> {
    const { data } = await axiosClient.post<Insight>(`/intelligence/insights/${id}/restore`);
    return data;
  },
  async feedback(id: string, useful: boolean, note?: string): Promise<Insight> {
    const { data } = await axiosClient.post<Insight>(`/intelligence/insights/${id}/feedback`, { useful, note });
    return data;
  },
  async prepare(insightId: string, index: number): Promise<AiAction> {
    const { data } = await axiosClient.post<AiAction>(`/intelligence/insights/${insightId}/actions/${index}`);
    return data;
  },
  async actions(status: ActionStatus | 'history' | 'all' = 'proposed'): Promise<AiAction[]> {
    const { data } = await axiosClient.get<AiAction[]>('/intelligence/actions', { params: { status } });
    return data;
  },
  async approve(id: string, changes: { title?: string; dueDate?: string } = {}): Promise<AiAction> {
    const { data } = await axiosClient.post<AiAction>(`/intelligence/actions/${id}/approve`, changes);
    return data;
  },
  async reject(id: string, note?: string): Promise<AiAction> {
    const { data } = await axiosClient.post<AiAction>(`/intelligence/actions/${id}/reject`, { note });
    return data;
  },
  async agents(): Promise<AgentWorkforce> {
    const { data } = await axiosClient.get<AgentWorkforce>('/intelligence/agents');
    return data;
  },
  async policy(): Promise<PolicyEntry[]> {
    const { data } = await axiosClient.get<PolicyEntry[]>('/intelligence/policy');
    return data;
  },
  async scan(): Promise<{ queued: number }> {
    const { data } = await axiosClient.post<{ queued: number }>('/intelligence/scan');
    return data;
  },
};

export const AGENT_LABEL: Record<AgentId, string> = {
  orchestrator: 'Orchestrator',
  business: 'Business Intelligence',
  sales: 'Sales Intelligence',
  customer: 'Customer Intelligence',
  calls: 'Call Intelligence',
  employee: 'Employee Performance',
  finance: 'Finance Intelligence',
  action: 'Action & Execution',
};
