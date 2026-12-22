import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion, type Variants } from 'framer-motion';
import toast from 'react-hot-toast';
import { FiFileText, FiMail, FiBarChart2, FiUsers } from 'react-icons/fi';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useChatStore } from '@/stores/chatStore';
import { useUiStore } from '@/stores/uiStore';
import { useAuthStore } from '@/stores/authStore';
import { chatService } from '@/services/chatService';
import { mockPromptSuggestions } from '@/services/mock/fixtures/chat';
import { ROUTES } from '@/constants/routes';
import { MessageList } from './components/MessageList';
import { ChatInput } from './components/ChatInput';
import { RightPanel } from './components/RightPanel';
import styles from './ChatPage.module.css';
import type { ChatAgent, ChatMessage } from '@/types';

// Stable reference so the zustand selector below never returns a fresh []
// on every call — a new-array-per-call selector defeats useSyncExternalStore's
// identity check and causes an infinite render loop.
const EMPTY_MESSAGES: ChatMessage[] = [];

const SUGGESTION_ICONS: Record<string, ReactElement> = {
  'file-text': <FiFileText />,
  mail: <FiMail />,
  'bar-chart': <FiBarChart2 />,
  users: <FiUsers />,
};

// The welcome screen arrives in a short cascade: heading, then the suggestions one after another.
// Short eased tweens, the app's motion language (components/ui/motionPresets.ts).
const EASE: [number, number, number, number] = [0.2, 0.9, 0.3, 1];
const WELCOME: Variants = {
  hidden: {},
  shown: { transition: { staggerChildren: 0.06, delayChildren: 0.04 } },
};
const RISE: Variants = {
  hidden: { opacity: 0, y: 12 },
  shown: { opacity: 1, y: 0, transition: { duration: 0.32, ease: EASE } },
};

export function ChatPage() {
  const reduceMotion = useReducedMotion();
  const params = useParams<{ conversationId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [prefillText, setPrefillText] = useState<string | undefined>();

  useEffect(() => {
    const outlookResult = searchParams.get('outlook');
    if (!outlookResult) return;
    if (outlookResult === 'connected') toast.success('Outlook connected');
    else if (outlookResult === 'error') toast.error('Outlook connection failed — please try again.');
    searchParams.delete('outlook');
    setSearchParams(searchParams, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeConversationId = useChatStore((state) => state.activeConversationId);
  const activeAgentId = useChatStore((state) => state.activeAgentId);
  const selectConversation = useChatStore((state) => state.selectConversation);
  const startNewConversation = useChatStore((state) => state.startNewConversation);
  const setPendingAgent = useChatStore((state) => state.setPendingAgent);

  // "Test" deep-link from the AI Agents list (AgentRolesSettings.tsx) —
  // same query-param-then-strip pattern as the outlook result above.
  // Always starts a brand-new conversation (never repurposes whatever was
  // already open) so testing a persona never overwrites in-progress work.
  useEffect(() => {
    const testAgentId = searchParams.get('testAgentId');
    if (!testAgentId) return;
    startNewConversation();
    setPendingAgent(testAgentId);
    searchParams.delete('testAgentId');
    setSearchParams(searchParams, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const isLoadingMessages = useChatStore((state) => state.isLoadingMessages);
  const messages = useChatStore((state) =>
    state.activeConversationId ? (state.messages[state.activeConversationId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const sendMessage = useChatStore((state) => state.sendMessage);

  const rightPanelOpen = useUiStore((state) => state.rightPanelOpen);
  const setRightPanelOpen = useUiStore((state) => state.setRightPanelOpen);
  const user = useAuthStore((state) => state.user);

  // RightPanel is docked (flex sibling, always --right-panel-width wide)
  // above this breakpoint — same threshold AppLayout.tsx uses for its own
  // shell-level mobile switch. Below it, docking a fixed 320px panel next
  // to the conversation column would leave almost no room for the chat
  // itself, so it becomes an overlay drawer instead — the same
  // backdrop+slide-in pattern AppLayout.tsx already uses for its sidebar.
  const isMobile = useMediaQuery('(max-width: 900px)');

  // On a phone the details drawer covers the whole conversation (and Haive speaking in it):
  // it starts closed there, and opens from the top bar when wanted.
  useEffect(() => {
    if (isMobile && useUiStore.getState().rightPanelOpen) setRightPanelOpen(false);
  }, [isMobile, setRightPanelOpen]);

  useEffect(() => {
    if (!isMobile || !rightPanelOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRightPanelOpen(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isMobile, rightPanelOpen, setRightPanelOpen]);

  const [agents, setAgents] = useState<ChatAgent[]>([]);
  useEffect(() => {
    chatService.getAgents().then(setAgents).catch(() => setAgents([]));
  }, []);
  const activeAgentName = agents.find((a) => a.id === activeAgentId)?.name;

  useEffect(() => {
    if (params.conversationId && params.conversationId !== activeConversationId) {
      void selectConversation(params.conversationId);
    } else if (!params.conversationId && activeConversationId) {
      startNewConversation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.conversationId]);

  useEffect(() => {
    if (activeConversationId && activeConversationId !== params.conversationId) {
      navigate(ROUTES.chatConversation(activeConversationId), { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConversationId]);

  const handleSuggestionClick = (prompt: string) => {
    if (!activeConversationId) {
      setPrefillText(prompt);
    } else {
      void sendMessage(prompt);
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.conversationColumn}>
        <AnimatePresence mode="wait" initial={false}>
          {activeConversationId ? (
            <motion.div
              key={activeConversationId}
              className={styles.messageArea}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.16, ease: 'easeOut' }}
            >
              <AnimatePresence>
                {activeAgentName && (
                  <motion.div
                    key={activeAgentName}
                    className={styles.agentIndicator}
                    initial={{ opacity: 0, y: -6, x: '-50%' }}
                    animate={{ opacity: 1, y: 0, x: '-50%' }}
                    exit={{ opacity: 0, y: -6, x: '-50%' }}
                    transition={{ duration: 0.2, ease: EASE }}
                  >
                    <span className={styles.agentDot} aria-hidden />
                    Talking to: {activeAgentName}
                  </motion.div>
                )}
              </AnimatePresence>
              <MessageList messages={messages} isLoading={isLoadingMessages} />
            </motion.div>
          ) : (
            <motion.div
              key="welcome"
              className={styles.messageArea}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.16, ease: 'easeOut' }}
            >
              <motion.div className={styles.welcome} variants={WELCOME} initial={reduceMotion ? false : 'hidden'} animate="shown">
                <motion.div variants={RISE}>
                  <span className={styles.welcomeGlow} aria-hidden />
                  <h1 className={styles.welcomeTitle}>Hi {[user?.firstName, user?.lastName].filter(Boolean).join(' ') || 'there'}, what should we work on?</h1>
                  <p className={styles.welcomeSubtitle}>
                    Ask a question, paste a document, or pick a suggestion below to get started with your AI workspace.
                  </p>
                </motion.div>
                <div className={styles.suggestionsGrid}>
                  {mockPromptSuggestions.map((suggestion) => (
                    <motion.button
                      key={suggestion.id}
                      type="button"
                      variants={RISE}
                      className={styles.suggestionCard}
                      onClick={() => handleSuggestionClick(suggestion.prompt)}
                    >
                      <span className={styles.suggestionIcon}>{SUGGESTION_ICONS[suggestion.icon] ?? <FiFileText />}</span>
                      <span>
                        <div className={styles.suggestionTitle}>{suggestion.title}</div>
                        <div>{suggestion.prompt}</div>
                      </span>
                    </motion.button>
                  ))}
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className={styles.inputArea}>
          <ChatInput prefillText={prefillText} onPrefillConsumed={() => setPrefillText(undefined)} />
        </div>
      </div>

      {!isMobile && rightPanelOpen && activeConversationId && <RightPanel conversationId={activeConversationId} />}

      <AnimatePresence>
        {isMobile && rightPanelOpen && activeConversationId && (
          <>
            <motion.div
              className={styles.rightPanelBackdrop}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setRightPanelOpen(false)}
            />
            <motion.div
              className={styles.rightPanelMobile}
              initial={{ x: 320 }}
              animate={{ x: 0 }}
              exit={{ x: 320 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              <RightPanel conversationId={activeConversationId} />
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
