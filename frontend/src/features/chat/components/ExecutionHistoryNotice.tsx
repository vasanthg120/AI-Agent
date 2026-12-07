import { useChatStore } from '@/stores/chatStore';
import styles from './AgentExecutionPanel.module.css';

/** Where the saved agent activity of the open conversation is being restored.
 * Silent once it has loaded; a conversation with no delegated replies has
 * nothing to show, so "empty" is no notice at all, not a message on every chat. */
export function ExecutionHistoryNotice() {
  const id = useChatStore((state) => state.activeConversationId);
  const status = useChatStore((state) => (id ? state.executionHistory[id] : undefined));
  const retry = useChatStore((state) => state.loadExecutionHistory);
  if (!id || (status !== 'loading' && status !== 'error')) return null;
  if (status === 'loading') {
    return (
      <p className={styles.notice} role="status" style={{ margin: 'var(--space-2) var(--space-4)' }}>
        Loading agent activity…
      </p>
    );
  }
  return (
    <p className={styles.notice} role="alert" style={{ margin: 'var(--space-2) var(--space-4)' }}>
      Saved agent activity could not be loaded.{' '}
      <button type="button" className={styles.control} onClick={() => void retry(id)}>
        Retry
      </button>
    </p>
  );
}
