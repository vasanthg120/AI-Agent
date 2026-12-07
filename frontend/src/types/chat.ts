export type MessageRole = 'user' | 'assistant' | 'system';

export type MessageStatus = 'pending' | 'streaming' | 'complete' | 'error' | 'stopped';

export type FeedbackVote = 'up' | 'down' | null;

export interface MessageAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
  url?: string;
  kind: 'image' | 'document' | 'other';
}

export type ExecutionAgentStatus = 'pending' | 'waiting' | 'running' | 'retrying' | 'completed' | 'partial' | 'failed';

export type ExecutionStage = 'planning' | 'verifying' | 'synthesizing';

/** Why a task failed, for the failures worth telling the user about. */
export type ExecutionFailureReason = 'budget_exceeded' | 'timed_out' | 'cancelled' | 'dependency_failed';

/** Usage of a delegated request against its limits. No money: the server never sends any. */
export interface ExecutionBudget {
  /** Share of the nearest limit (spend, tokens or model calls) used so far. */
  percentUsed: number;
  tokensUsed: number;
  tokenLimit: number;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  modelCallLimit: number;
  elapsedMs: number;
  /** A limit has refused at least one model call. */
  exceeded: boolean;
}

export interface ExecutionAgent {
  id: string;
  name: string;
  parentId?: string;
  /** Short description of the agent's responsibility. */
  summary?: string;
  dependsOn: string[];
  status: ExecutionAgentStatus;
  reason?: ExecutionFailureReason;
  attempt?: number;
  tools: string[];
  validation?: 'passed' | 'failed';
  notes: string[];
  /** Persisted times (ISO) and their difference, from the saved execution record.
   * Absent or null when unavailable: never guessed, and not set by live events. */
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
  /** The specialist profile this agent was given, and how it was chosen. */
  specialist?: { name: string; matched: boolean; confidence?: 'high' | 'medium' | 'low' };
  /** Shown instead of the status label, for states only a workflow has (see features/chat/workflowView.ts). */
  badge?: { label: string; variant: 'neutral' | 'info' | 'success' | 'warning' | 'danger' };
}

/** A specialist available to this user for this request. */
export interface ExecutionSpecialist {
  name: string;
  capabilities: string[];
}

/** Progress of a delegated request (see features/chat/executionView.ts). */
export interface ExecutionView {
  stage?: ExecutionStage;
  agents: ExecutionAgent[];
  verification?: {
    completed: number;
    partial: number;
    failed: number;
    /** Sent only when results were aggregated. */
    unresolvedConflicts?: number;
    approvalsPending?: number;
    unavailable?: number;
  };
  catalog?: ExecutionSpecialist[];
  /** Delegation broke before starting, so the reply was limited to safe tools. */
  restricted?: boolean;
  budget?: ExecutionBudget;
  /** The connection dropped while the reply was running, so updates may be missing. */
  connectionLost?: boolean;
  /** The reply ended here without its final events: an error, or a lost connection. */
  interrupted?: boolean;
  /** The whole request's persisted start, end and duration (see ExecutionAgent). */
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
}

/** One saved execution, as GET /chat/conversations/:id/executions returns it. */
export interface ExecutionHistoryAgent {
  id: string;
  name: string;
  parentId: string | null;
  dependsOn: string[];
  status: 'pending' | 'completed' | 'partial' | 'failed';
  reason: ExecutionFailureReason | null;
  attempt: number;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
}

export interface ExecutionHistoryItem {
  requestId: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  agents: ExecutionHistoryAgent[];
  truncated: boolean;
}

export interface ExecutionHistoryPage {
  conversationId: string;
  executions: ExecutionHistoryItem[];
  nextCursor: string | null;
}

export type ExecutionHistoryState = 'loading' | 'loaded' | 'error';

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  createdAt: string;
  attachments?: MessageAttachment[];
  toolsUsed?: string[];
  /** Contextual follow-up prompts for this reply — only ever present on a
   * live, just-streamed assistant message (not persisted, not present after
   * reloading history). See MessageBubble.tsx's suggestion-chips row. */
  suggestions?: string[];
  feedback?: FeedbackVote;
  editedAt?: string;
  model?: string;
  /** Name of the tool currently running, while status is 'streaming' and no
   * text has arrived yet — drives the "thinking" bubble's label. */
  progressTool?: string;
  /** Higher-level status text (planning/delegating/reflecting — see
   * agentLabels.ts) shown instead of progressTool's tool-level label when
   * present; cleared once real text starts streaming. */
  statusText?: string;
  /** Only for a delegated reply: built from live events, and from the saved
   * execution history when the conversation is reopened. */
  execution?: ExecutionView;
  /** Assistant replies only: the server-generated id of the turn that produced
   * this reply (Phase 8.2), which names its saved execution record. Absent on
   * replies saved before Phase 8.2 and on a reply stopped before it arrived. */
  requestId?: string;
}

export type ConversationGroupKey = 'today' | 'yesterday' | 'lastWeek' | 'older';

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  pinned: boolean;
  favorite: boolean;
  archived: boolean;
  agentId?: string;
  messageCount: number;
  preview?: string;
}

// The two real, backend-defined chat personas (Store Manager / Sales
// Consultant) — deliberately lighter than `Agent` below, which was built
// for an unrelated mock "agent builder" feature and carries fields
// (model/personality/knowledgeSources/...) this real endpoint never returns.
export interface ChatAgent {
  id: string;
  name: string;
  description: string;
  avatarColor: string;
}

export interface Agent {
  id: string;
  name: string;
  description: string;
  avatarColor: string;
  model: string;
  personality: string;
  instructions: string;
  knowledgeSources: string[];
  connectedTools: string[];
  status: 'active' | 'draft' | 'disabled';
}

export interface SlashCommand {
  id: string;
  command: string;
  label: string;
  description: string;
  icon: string;
}

export interface PromptSuggestion {
  id: string;
  title: string;
  prompt: string;
  icon: string;
}

export interface ConversationDetails {
  conversationId: string;
  referencedDocuments: { id: string; name: string; relevance: number }[];
  knowledgeSources: { id: string; name: string }[];
  connectedTools: { id: string; name: string; status: 'active' | 'idle' }[];
  promptVariables: Record<string, string>;
  stats: { messages: number; tokensUsed: number; avgResponseTimeMs: number; cost: number };
  agentStatus: 'idle' | 'thinking' | 'responding' | 'using-tool';
  memoryContext: string[];
}
