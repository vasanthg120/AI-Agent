import { useRef, useState } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { AnimatePresence, motion } from 'framer-motion';
import { FiArrowDown } from 'react-icons/fi';
import { IconButton, Skeleton } from '@/components/ui';
import type { ChatMessage } from '@/types';
import { ExecutionHistoryNotice } from './ExecutionHistoryNotice';
import { MessageBubble } from './MessageBubble';
import styles from '../ChatPage.module.css';

export interface MessageListProps {
  messages: ChatMessage[];
  isLoading: boolean;
}

const ListHeader = () => (
  <div style={{ paddingTop: 'var(--space-6)' }}>
    <ExecutionHistoryNotice />
  </div>
);

const ListFooter = () => <div style={{ height: 'var(--space-6)' }} />;

export function MessageList({ messages, isLoading }: MessageListProps) {
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToBottom = () => {
    virtuosoRef.current?.scrollToIndex({ index: messages.length - 1, behavior: 'smooth' });
  };

  if (isLoading) {
    return (
      <div className={styles.messagesInner}>
        {[0, 1, 2].map((i) => (
          <div key={i} className={styles.skeletonRow} style={{ animationDelay: `${i * 80}ms` }}>
            <Skeleton variant="circle" width={32} height={32} />
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Skeleton variant="text" width="30%" />
              <Skeleton height={60} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div style={{ position: 'relative', height: '100%' }}>
      <Virtuoso
        ref={virtuosoRef}
        style={{ height: '100%' }}
        data={messages}
        followOutput="smooth"
        atBottomStateChange={setAtBottom}
        components={{
          Header: ListHeader,
          Footer: ListFooter,
        }}
        itemContent={(index, message) => (
          <div className={styles.messagesInner} style={{ paddingTop: 0, paddingBottom: 'var(--space-5)' }}>
            <MessageBubble message={message} isLast={index === messages.length - 1} />
          </div>
        )}
      />
      <AnimatePresence>
        {!atBottom && (
          <motion.div
            className={styles.scrollToBottom}
            initial={{ opacity: 0, y: 10, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.9 }}
            transition={{ duration: 0.18, ease: [0.2, 0.9, 0.3, 1] }}
          >
            <IconButton className={styles.scrollToBottomButton} icon={<FiArrowDown />} label="Scroll to latest" onClick={scrollToBottom} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
