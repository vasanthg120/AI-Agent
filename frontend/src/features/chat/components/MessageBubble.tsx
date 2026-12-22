import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import clsx from 'clsx';
import { FiCopy, FiRefreshCw, FiEdit2, FiThumbsUp, FiThumbsDown, FiPlayCircle, FiCheck, FiFileText, FiImage } from 'react-icons/fi';
import toast from 'react-hot-toast';
import { Avatar, IconButton, Badge, Button } from '@/components/ui';
import { VoiceOrb } from '@/components/voice/VoiceOrb';
import { formatMessageTime } from '@/utils/date';
import { formatBytes } from '@/utils/format';
import { useAuthStore } from '@/stores/authStore';
import { useChatStore } from '@/stores/chatStore';
import type { ChatMessage } from '@/types';
import { hasExecution } from '../executionView';
import { toolLabel } from '../toolLabels';
import { AgentExecutionPanel } from './AgentExecutionPanel';
import { CodeBlock } from './CodeBlock';
import styles from './MessageBubble.module.css';

export interface MessageBubbleProps {
  message: ChatMessage;
  isLast: boolean;
}

// Messages already shown once. The list is virtualised, so a message scrolled back into view
// is mounted again: it must not replay its entrance. Only a message that is new (seen for the
// first time, and written in the last few seconds) eases in; a conversation opened from
// history appears at once.
const shown = new Set<string>();
const FRESH_MS = 15_000;

function isEntering(message: ChatMessage): boolean {
  if (shown.has(message.id)) return false;
  shown.add(message.id);
  const written = new Date(message.createdAt).getTime();
  return message.status === 'streaming' || (Number.isFinite(written) && Date.now() - written < FRESH_MS);
}

export function MessageBubble({ message, isLast }: MessageBubbleProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [copied, setCopied] = useState(false);
  const [entering] = useState(() => isEntering(message));

  const user = useAuthStore((state) => state.user);
  const setMessageFeedback = useChatStore((state) => state.setMessageFeedback);
  const regenerate = useChatStore((state) => state.regenerate);
  const sendMessage = useChatStore((state) => state.sendMessage);

  const isUser = message.role === 'user';
  const showCursor = message.status === 'streaming' && isLast;
  const isThinking = message.status === 'streaming' && !message.content;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopied(true);
    toast.success('Copied to clipboard');
    setTimeout(() => setCopied(false), 1500);
  };

  const handleEditSubmit = () => {
    setIsEditing(false);
    if (draft.trim() && draft !== message.content) {
      void sendMessage(draft.trim());
    }
  };

  return (
    <div className={clsx(styles.row, isUser && styles.rowUser, entering && styles.entering, isLast && styles.rowLast)}>
      {isUser ? (
        <Avatar className={styles.avatar} name={`${user?.firstName ?? 'You'} ${user?.lastName ?? ''}`} src={user?.avatarUrl} size="sm" />
      ) : (
        // The assistant's own mark: it turns while it works, and only the latest answer moves at all.
        <VoiceOrb
          className={clsx(styles.avatar, !isLast && styles.orbStill)}
          state={message.status === 'streaming' ? 'thinking' : 'idle'}
          size={32}
        />
      )}
      <div className={styles.column}>
        <div className={styles.meta}>
          <span>{isUser ? 'You' : 'HaiVE AI'}</span>
          <span>&middot;</span>
          <span>{formatMessageTime(message.createdAt)}</span>
          {message.model && <Badge variant="neutral">{message.model}</Badge>}
        </div>

        {!!message.attachments?.length && (
          <div className={styles.attachmentsRow}>
            {message.attachments.map((a) => (
              <span key={a.id} className={styles.attachmentChip} title={a.name}>
                {a.kind === 'image' ? <FiImage aria-hidden /> : <FiFileText aria-hidden />}
                <span className={styles.attachmentName}>{a.name}</span>
                <span className={styles.attachmentSize}>{formatBytes(a.size)}</span>
              </span>
            ))}
          </div>
        )}

        {!isUser && hasExecution(message.execution) && (
          <AgentExecutionPanel execution={message.execution} active={message.status === 'streaming'} />
        )}

        {isEditing ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', width: '100%' }}>
            <textarea
              className={styles.editTextarea}
              rows={3}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoFocus
            />
            <div className={styles.editActions}>
              <Button size="sm" variant="ghost" onClick={() => setIsEditing(false)}>
                Cancel
              </Button>
              <Button size="sm" onClick={handleEditSubmit}>
                Save &amp; Submit
              </Button>
            </div>
          </div>
        ) : isThinking ? (
          <div className={clsx(styles.bubble, styles.bubbleAssistant, styles.bubbleThinking)}>
            <span className={styles.thinkingDots}>
              <span className={styles.thinkingDot} />
              <span className={styles.thinkingDot} />
              <span className={styles.thinkingDot} />
            </span>
            <span key={message.statusText ?? message.progressTool ?? ''} className={styles.thinkingLabel}>
              {message.statusText ?? toolLabel(message.progressTool)}
            </span>
          </div>
        ) : (
          <div className={clsx(styles.bubble, isUser ? styles.bubbleUser : styles.bubbleAssistant)}>
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              rehypePlugins={[rehypeHighlight]}
              components={{
                code({ className, children }) {
                  const match = /language-(\w+)/.exec(className ?? '');
                  if (!match) {
                    return <code className={className}>{children}</code>;
                  }
                  return (
                    <CodeBlock language={match[1]} codeClassName={className}>
                      {children}
                    </CodeBlock>
                  );
                },
                pre({ children }) {
                  return <>{children}</>;
                },
              }}
            >
              {message.content || ' '}
            </ReactMarkdown>
            {showCursor && <span className={styles.cursor} aria-hidden />}
          </div>
        )}

        {!!message.toolsUsed?.length && (
          <div className={styles.toolsRow}>
            {/* A tool used more than once (two CRM lookups) shows once. */}
            {[...new Set(message.toolsUsed)].map((tool) => (
              <Badge key={tool} variant="info">
                {tool}
              </Badge>
            ))}
          </div>
        )}

        {!isEditing && message.status !== 'streaming' && (
          <div className={styles.actionsRow}>
            <IconButton
              size="sm"
              icon={copied ? <FiCheck key="done" className={styles.iconPop} /> : <FiCopy key="copy" />}
              label="Copy"
              onClick={handleCopy}
            />
            {isUser && <IconButton size="sm" icon={<FiEdit2 />} label="Edit prompt" onClick={() => setIsEditing(true)} />}
            {!isUser && isLast && (
              <IconButton size="sm" icon={<FiRefreshCw />} label="Regenerate" onClick={() => void regenerate()} />
            )}
            {!isUser && message.status === 'stopped' && isLast && (
              <IconButton
                size="sm"
                icon={<FiPlayCircle />}
                label="Continue generating"
                onClick={() => void sendMessage('Please continue from where you left off.')}
              />
            )}
            {!isUser && (
              <>
                <IconButton
                  size="sm"
                  icon={<FiThumbsUp />}
                  label="Good response"
                  className={message.feedback === 'up' ? clsx(styles.feedbackActive, styles.iconPopHost) : undefined}
                  onClick={() => setMessageFeedback(message.id, 'up')}
                />
                <IconButton
                  size="sm"
                  icon={<FiThumbsDown />}
                  label="Bad response"
                  className={message.feedback === 'down' ? clsx(styles.feedbackActive, styles.iconPopHost) : undefined}
                  onClick={() => setMessageFeedback(message.id, 'down')}
                />
              </>
            )}
          </div>
        )}

        {!isUser && isLast && message.status !== 'streaming' && !!message.suggestions?.length && (
          <div className={styles.suggestionsRow}>
            {message.suggestions.map((suggestion, index) => (
              <button
                key={suggestion}
                type="button"
                className={styles.suggestionChip}
                style={{ animationDelay: `${120 + index * 60}ms` }}
                onClick={() => void sendMessage(suggestion)}
              >
                {suggestion}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
