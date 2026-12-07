import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getSocket } from '@/api/socketClient';
import { INTELLIGENCE_QUERY } from '@/services/intelligenceService';
import { useAuthStore } from '@/stores/authStore';

// Haive's picture of the business changed (an agent ran, a finding appeared or
// cleared, an action ran): the backend says so over the app's own socket
// (IntelligenceNotifierService) and the page refetches through the normal,
// permission-checked routes. A burst of updates becomes one refetch.
export function useIntelligenceLive(): void {
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    if (!socket.connected) socket.connect();
    const handler = () => {
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });
      }, 800);
    };
    socket.on('intelligence:update', handler);
    return () => {
      socket.off('intelligence:update', handler);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [queryClient]);
}
