import type { ReactNode } from 'react';
import { FiAlertTriangle } from 'react-icons/fi';
import { Button, EmptyState } from '@/components/ui';
import { ErrorBoundary } from './ErrorBoundary';

/** Keeps the menu on screen when a page fails; opening another page clears the message. */
export function PageErrorBoundary({ resetKey, children }: { resetKey: string; children: ReactNode }) {
  return (
    <ErrorBoundary
      resetKey={resetKey}
      fallback={(retry) => (
        <EmptyState
          icon={FiAlertTriangle}
          title="This page couldn’t be shown"
          description="Something went wrong while opening it. Try again, or choose another page from the menu."
          action={<Button onClick={retry}>Try again</Button>}
        />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
