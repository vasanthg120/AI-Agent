import { axiosClient } from '@/api/axiosClient';
import { getSocket } from '@/api/socketClient';
import { agentActivityStatus, planStatus } from '@/features/chat/agentLabels';
import { applyExecutionEvent, EMPTY_EXECUTION, hasExecution } from '@/features/chat/executionView';
import { useAuthStore } from '@/stores/authStore';
import { usePageContextStore } from '@/stores/pageContextStore';
import { generateId } from '@/utils/id';
import { commandCenterService } from './commandCenterService';
import { reportStreamDisconnect } from './streamTelemetry';
import type {
  ChatAgent, ChatMessage, Conversation, ConversationDetails, ExecutionHistoryItem, ExecutionHistoryPage, ExecutionView, MessageAttachment,
} from '@/types';

interface BackendConversationSummary {
  _id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  pinned?: boolean;
  favorite?: boolean;
  archived?: boolean;
  // listConversations projects only the LAST message ($slice: -1) for a
  // preview snippet — never the full array, to keep the list endpoint light.
  messages?: BackendMessage[];
}

interface BackendAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

interface BackendMessage {
  role: 'user' | 'assistant';
  content: string;
  toolsUsed: string[];
  attachments?: BackendAttachment[];
  createdAt: string;
  /** Assistant replies saved since Phase 8.2: the turn's server-generated id. */
  requestId?: string;
  /** Phase 8.3: present (true) only on a reply whose turn was stopped. */
  cancelled?: boolean;
}

// What may be attached in the chat (GET /chat/attachments/limits). The server
// enforces all of it again; this only lets the input refuse a file up front.
export interface ChatAttachmentLimits {
  extensions: string[];
  maxFileBytes: number;
  maxPerMessage: number;
  maxPerConversation: number;
  retentionDays: number;
}

export const DEFAULT_ATTACHMENT_LIMITS: ChatAttachmentLimits = {
  extensions: ['.pdf', '.docx', '.xlsx', '.xls', '.pptx', '.png', '.jpg', '.jpeg', '.webp', '.csv', '.txt', '.md', '.html', '.htm'],
  maxFileBytes: 25 * 1024 * 1024,
  maxPerMessage: 5,
  maxPerConversation: 10,
  retentionDays: 30,
};

function toAttachment(a: BackendAttachment): MessageAttachment {
  return { id: a.id, name: a.name, size: a.sizeBytes, type: a.mimeType, kind: a.mimeType.startsWith('image/') ? 'image' : 'document' };
}

interface BackendConversation extends BackendConversationSummary {
  messages: BackendMessage[];
  agentId?: string;
}

interface BackendChatResult {
  conversationId: string;
  reply: string;
  toolsUsed: string[];
  suggestions?: string[];
  requestId?: string;
  cancelled?: boolean;
}

/** Only used to find this reply's saved record among records the server has
 * already authorized; it grants nothing. */
const requestIdOf = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : undefined;

const PREVIEW_MAX_LENGTH = 140;

function toConversation(c: BackendConversationSummary): Conversation {
  const lastMessage = c.messages?.[0];
  return {
    id: c._id,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    pinned: c.pinned ?? false,
    favorite: c.favorite ?? false,
    archived: c.archived ?? false,
    messageCount: 0,
    preview: lastMessage ? lastMessage.content.slice(0, PREVIEW_MAX_LENGTH) : undefined,
  };
}

function toMessage(m: BackendMessage, conversationId: string, index: number): ChatMessage {
  return {
    id: `${conversationId}_${index}`,
    conversationId,
    role: m.role,
    content: m.content,
    // A stopped reply reads as stopped after a reload too (Phase 8.3).
    status: m.role === 'assistant' && m.cancelled === true ? 'stopped' : 'complete',
    createdAt: m.createdAt,
    toolsUsed: m.toolsUsed?.length ? m.toolsUsed : undefined,
    attachments: m.attachments?.length ? m.attachments.map(toAttachment) : undefined,
    requestId: m.role === 'assistant' ? requestIdOf(m.requestId) : undefined,
  };
}

export interface StreamController {
  stop: () => void;
}

export interface StreamCallbacks {
  onChunk: (accumulatedText: string) => void;
  onProgress?: (tool: string) => void;
  /** Higher-level status text (planning/delegating to specialists/reviewing
   * — see agentLabels.ts) shown in place of the tool-level progress label
   * while it's the most recent thing that's happened. */
  onStatus?: (status: string) => void;
  /** The agent tree of a delegated request, each time it changes. */
  onExecution?: (execution: ExecutionView) => void;
  /** The turn's server-generated id, as soon as it starts (Phase 8.3). */
  onRequestStarted?: (requestId: string) => void;
  onComplete: (message: ChatMessage, conversationId: string) => void;
  onError: (error: Error) => void;
}

export const chatService = {
  async getConversations(): Promise<Conversation[]> {
    const { data } = await axiosClient.get<BackendConversationSummary[]>('/chat/conversations');
    return data.map(toConversation).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  },

  async getMessages(conversationId: string): Promise<{ messages: ChatMessage[]; agentId?: string }> {
    const { data } = await axiosClient.get<BackendConversation>(`/chat/conversations/${conversationId}`);
    return {
      messages: (data.messages ?? []).map((m, i) => toMessage(m, conversationId, i)),
      agentId: data.agentId,
    };
  },

  /**
   * The saved agent hierarchy of a conversation's delegated replies, oldest
   * first. Only the id and paging go in the request: the server decides whose
   * records these are from the signed-in session.
   */
  async getExecutionHistory(conversationId: string, options: { limit?: number; maxPages?: number } = {}): Promise<ExecutionHistoryItem[]> {
    const { limit = 25, maxPages = 4 } = options;
    const pages: ExecutionHistoryItem[][] = [];
    let before: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const { data } = await axiosClient.get<ExecutionHistoryPage>(
        `/chat/conversations/${encodeURIComponent(conversationId)}/executions`,
        { params: { limit, ...(before ? { before } : {}) } },
      );
      pages.unshift(Array.isArray(data?.executions) ? data.executions : []);
      before = data?.nextCursor ?? undefined;
      if (!before) break;
    }
    return pages.flat();
  },

  async getAgents(): Promise<ChatAgent[]> {
    const { data } = await axiosClient.get<ChatAgent[]>('/chat/agents');
    return data;
  },

  /**
   * The backend has no "create empty conversation" endpoint — a conversation
   * only exists once the first message lands. This returns a client-only
   * placeholder id that chatStore uses as a temporary map key until the
   * server assigns the real one (see streamReply's onComplete).
   */
  async createConversation(): Promise<Conversation> {
    const now = new Date().toISOString();
    return {
      id: generateId('pending'),
      title: 'New conversation',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      favorite: false,
      archived: false,
      messageCount: 0,
    };
  },

  async getAttachmentLimits(): Promise<ChatAttachmentLimits> {
    const { data } = await axiosClient.get<ChatAttachmentLimits>('/chat/attachments/limits');
    return data;
  },

  /** Uploads one document for the next message. The server checks it, reads
   * its text and keeps that (encrypted) — the id returned is what gets sent
   * with the message. */
  async uploadAttachment(file: File, onProgress?: (percent: number) => void, signal?: AbortSignal): Promise<MessageAttachment> {
    const form = new FormData();
    form.append('file', file);
    const { data } = await axiosClient.post<BackendAttachment>('/chat/attachments', form, {
      signal,
      // Reading a long document (or an image, by the vision model) takes a while after the bytes are up.
      timeout: 300_000,
      onUploadProgress: (event) => onProgress?.(event.total ? Math.round((event.loaded / event.total) * 100) : 0),
    });
    return toAttachment(data);
  },

  async deleteAttachment(id: string): Promise<void> {
    await axiosClient.delete(`/chat/attachments/${id}`);
  },

  async renameConversation(id: string, title: string): Promise<void> {
    await axiosClient.patch(`/chat/conversations/${id}`, { title });
  },

  async deleteConversation(id: string): Promise<void> {
    await axiosClient.delete(`/chat/conversations/${id}`);
  },

  async setConversationFlag(id: string, flag: 'pinned' | 'favorite' | 'archived', value: boolean): Promise<void> {
    await axiosClient.patch(`/chat/conversations/${id}/flag`, { flag, value });
  },

  streamReply(
    conversationId: string,
    prompt: string,
    callbacks: StreamCallbacks,
    isNewConversation: boolean,
    agentId?: string,
    attachmentIds?: string[],
    // The reply will be spoken aloud (voice chat): answered as speech, not formatted text.
    voice?: boolean,
  ): StreamController {
    const token = useAuthStore.getState().accessToken ?? '';
    const socket = getSocket(token);
    if (!socket.connected) socket.connect();

    let settled = false;
    let accumulated = '';
    // For a brand-new conversation, `conversationId` (the param above) is
    // whatever placeholder chatStore is using — the server assigns the real
    // id only once it creates the conversation, mid-stream. Captured here so
    // stop() below can tell the server which conversation to cancel even on
    // a first message, before the terminal 'message' event would otherwise
    // reveal it.
    let resolvedConversationId = conversationId;

    const onConversationId = (payload: { conversationId: string }) => {
      resolvedConversationId = payload.conversationId;
    };

    // Phase 8.3: this turn's id, sent by the server as the turn starts, so
    // Stop can name this turn alone. The first valid one for this turn's
    // conversation is kept; anything else is ignored.
    let requestId: string | undefined;
    // The conversation the server said this request belongs to; Stop names it
    // with the id, even if a stray event later changes resolvedConversationId.
    let requestConversationId: string | undefined;
    const onRequestStarted = (payload: { conversationId?: unknown; requestId?: unknown }) => {
      if (settled || requestId) return;
      if (payload?.conversationId !== resolvedConversationId) return;
      const id = requestIdOf(payload.requestId);
      if (!id) return;
      requestId = id;
      requestConversationId = resolvedConversationId;
      callbacks.onRequestStarted?.(id);
    };

    const onChunk = (payload: { delta: string }) => {
      if (settled) return;
      accumulated += payload.delta ?? '';
      callbacks.onChunk(accumulated);
    };

    let execution = EMPTY_EXECUTION;
    const track = (event: string, payload: unknown) => {
      const next = applyExecutionEvent(execution, event, payload);
      if (next === execution) return;
      execution = next;
      if (hasExecution(execution)) callbacks.onExecution?.(execution);
    };

    const onProgress = (payload: { tool: string }) => {
      if (settled) return;
      callbacks.onProgress?.(payload.tool);
      track('progress', payload);
    };

    const onAgentDone = (payload: unknown) => {
      if (settled) return;
      track('agentDone', payload);
    };

    const onReasoning = () => {
      if (settled) return;
      callbacks.onStatus?.('Planning…');
    };

    const onPlan = (payload: { agents: string[] }) => {
      if (settled) return;
      callbacks.onStatus?.(planStatus(payload.agents ?? []));
    };

    const onAgentActivity = (payload: unknown) => {
      if (settled) return;
      const status = agentActivityStatus(payload);
      if (status) callbacks.onStatus?.(status);
      track('agentActivity', payload);
    };

    // Events sent while the socket is down are lost, so the panel says its
    // picture may be incomplete. The reply's own handling is unchanged.
    const onDisconnect = (reason?: unknown) => {
      if (settled) return;
      reportStreamDisconnect(reason, resolvedConversationId);
      if (!hasExecution(execution)) return;
      execution = { ...execution, connectionLost: true };
      callbacks.onExecution?.(execution);
    };

    const interrupt = () => {
      execution = { ...execution, interrupted: true };
      callbacks.onExecution?.(execution);
    };

    // The gateway keeps no state across connections: after a drop, the reply
    // would be sent to the old socket, so on this one it can never arrive. A
    // delegated reply is ended here rather than left looking like it still runs.
    const onReconnect = () => {
      if (settled || !execution.connectionLost) return;
      settled = true;
      cleanup();
      interrupt();
      callbacks.onComplete(
        {
          id: generateId('msg'),
          conversationId: resolvedConversationId,
          role: 'assistant',
          content: accumulated || 'The connection dropped before this reply arrived. Reload this conversation to see whether it finished.',
          status: 'error',
          createdAt: new Date().toISOString(),
        },
        resolvedConversationId,
      );
    };

    const onReflecting = () => {
      if (settled) return;
      callbacks.onStatus?.('Finalizing…');
    };

    const onMessage = (result: BackendChatResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      const resolvedId = result.conversationId || conversationId;
      callbacks.onComplete(
        {
          id: generateId('msg'),
          conversationId: resolvedId,
          role: 'assistant',
          content: result.reply,
          // Stopped elsewhere (e.g. an older page's conversation-wide Stop).
          status: result.cancelled === true ? 'stopped' : 'complete',
          createdAt: new Date().toISOString(),
          toolsUsed: result.toolsUsed?.length ? result.toolsUsed : undefined,
          suggestions: result.suggestions?.length ? result.suggestions : undefined,
          requestId: requestIdOf(result.requestId) ?? requestId,
        },
        resolvedId,
      );
    };

    const onError = (payload: { message: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (hasExecution(execution)) interrupt();
      callbacks.onError(new Error(payload.message || 'The chat service returned an error.'));
    };

    function cleanup() {
      socket.off('chunk', onChunk);
      socket.off('progress', onProgress);
      socket.off('reasoning', onReasoning);
      socket.off('plan', onPlan);
      socket.off('reflecting', onReflecting);
      socket.off('agentActivity', onAgentActivity);
      socket.off('agentDone', onAgentDone);
      socket.off('conversationId', onConversationId);
      socket.off('requestStarted', onRequestStarted);
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('disconnect', onDisconnect);
      socket.off('connect', onReconnect);
    }

    socket.on('chunk', onChunk);
    socket.on('progress', onProgress);
    socket.on('reasoning', onReasoning);
    socket.on('plan', onPlan);
    socket.on('reflecting', onReflecting);
    socket.on('agentActivity', onAgentActivity);
    socket.on('agentDone', onAgentDone);
    socket.on('conversationId', onConversationId);
    socket.on('requestStarted', onRequestStarted);
    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.on('disconnect', onDisconnect);
    socket.on('connect', onReconnect);
    socket.emit('message', {
      message: prompt,
      conversationId: isNewConversation ? undefined : conversationId,
      agentId,
      attachmentIds: attachmentIds?.length ? attachmentIds : undefined,
      voice: voice || undefined,
      // What the person has open (a call, a finding, a deal): the server describes it, if they may see it.
      context: usePageContextStore.getState().context ?? undefined,
    });

    return {
      stop: () => {
        if (settled) return;
        settled = true;
        // Best-effort: asks python-agent to actually halt generation
        // server-side (see ChatGateway's 'cancel' handler) — sent before
        // cleanup so it goes out even though settled flips first.
        // resolvedConversationId, not the outer conversationId param: for a
        // brand-new conversation the server-assigned real id only became
        // known mid-stream, via the 'conversationId' event above.
        // Phase 8.3: once the turn's id is known, only this turn is stopped;
        // other turns in the conversation (e.g. another tab's) keep running.
        // Before it arrives, or with an older server that never sends it,
        // the original conversation-wide Stop is used.
        socket.emit(
          'cancel',
          requestId ? { conversationId: requestConversationId ?? resolvedConversationId, requestId } : { conversationId: resolvedConversationId },
        );
        cleanup();
        callbacks.onComplete(
          {
            id: generateId('msg'),
            conversationId,
            role: 'assistant',
            content: '',
            status: 'stopped',
            createdAt: new Date().toISOString(),
            // Links the stopped reply to its saved execution right away.
            requestId,
          },
          conversationId,
        );
      },
    };
  },

  async submitFeedback(): Promise<void> {
    // Not persisted server-side yet — local UI state only.
  },

  // Stats are real (Phase 5 — backed by python-agent's persisted execution
  // history via GET /command-center/conversations/:id/stats). Referenced
  // docs/knowledge sources/memory context stay empty — those need RAG
  // retrieval-hit plumbing, an unrelated feature not part of Command Center.
  async getConversationDetails(conversationId: string): Promise<ConversationDetails> {
    const stats = await commandCenterService.getConversationStats(conversationId);
    return {
      conversationId,
      referencedDocuments: [],
      knowledgeSources: [],
      connectedTools: [],
      promptVariables: {},
      stats,
      agentStatus: 'idle',
      memoryContext: [],
    };
  },
};
