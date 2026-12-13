import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { queryClient } from '@/config/queryClient';
import { BrandingProvider } from '@/features/branding/BrandingProvider';

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <BrandingProvider>{children}</BrandingProvider>
        <Toaster
          position="top-right"
          toastOptions={{
            style: {
              background: 'var(--color-bg-surface-elevated)',
              color: 'var(--color-text-primary)',
              border: '1px solid var(--color-border-strong)',
              borderRadius: 'var(--radius-md)',
              fontSize: 'var(--text-sm)',
            },
          }}
        />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
