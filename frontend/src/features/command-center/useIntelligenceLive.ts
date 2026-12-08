import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getSocket } from '@/api/socketClient';
import { INTELLIGENCE_QUERY } from '@/services/intelligenceService';
import { useAuthStore } from '@/stores/authStore';

export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'offline';

// Haive's picture of the business changed (an agent ran, a finding appeared or
// cleared, an action ran): the backend says so over the app's own socket
// (IntelligenceNotifierService) and the page refetches through the normal,
// permission-checked routes. A burst of updates becomes one refetch.
// Returns whether live updates are arriving, so the page can say when they
// aren't (the 60-second refresh keeps going either way).
export function useIntelligenceLive(): LiveState {
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));

  useEffect(() => {
    const token = useAuthStore.getState().accessToken;
    if (!token) return;
    const socket = getSocket(token);
    if (!socket.connected) socket.connect();
    setConnected(socket.connected ? true : null);
    const handler = () => {
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });
      }, 800);
    };
    const onConnect = () => {
      setConnected(true);
      // Whatever changed while disconnected.
      void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });
    };
    const onDisconnect = () => setConnected(false);
    const onError = () => setConnected(false);
    socket.on('intelligence:update', handler);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onError);
    return () => {
      socket.off('intelligence:update', handler);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onError);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [queryClient]);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  if (!online) return 'offline';
  if (connected === null) return 'connecting';
  return connected ? 'live' : 'reconnecting';
}
