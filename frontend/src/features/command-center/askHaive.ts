import { useChatStore } from '@/stores/chatStore';
import { usePageContextStore, type PageContext } from '@/stores/pageContextStore';
import { useUiStore } from '@/stores/uiStore';

/**
 * Starts a fresh conversation with Haive in the assistant window, about
 * something on this page (one of its findings) or anything at all. The page
 * context goes with the question, so Haive knows what "this" is.
 */
export function askHaive(question: string, context?: PageContext | null): void {
  const text = question.trim();
  if (!text) return;
  if (context !== undefined) usePageContextStore.getState().setContext(context);
  const chat = useChatStore.getState();
  chat.startNewConversation();
  useUiStore.getState().setAssistantPanelOpen(true);
  void useChatStore.getState().sendMessage(text);
}
