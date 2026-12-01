import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { chatService, type StreamCallbacks } from './chatService';

// A minimal socket.io stand-in, as in chatService.stream.test.ts.
const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    connected: true,
    listeners,
    connect: () => undefined,
    on(event: string, fn: (payload: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    off(event: string, fn: (payload: unknown) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit: () => undefined,
    deliver(event: string, payload?: unknown) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
  };
});

vi.mock('@/api/socketClient', () => ({ getSocket: () => socket }));

const CONVERSATION = '665f1c2e9b1d4a0012ab34cd';
const fetchMock = vi.fn();
const calls: string[] = [];
const callbacks: StreamCallbacks = {
  onChunk: () => calls.push('chunk'),
  onComplete: () => calls.push('complete'),
  onError: () => calls.push('error'),
};
const start = (conversationId = CONVERSATION) => chatService.streamReply(conversationId, 'my private question', callbacks, false);
const sentBody = (index = 0) => JSON.parse(fetchMock.mock.calls[index][1].body as string);

beforeEach(() => {
  vi.useFakeTimers();
  socket.listeners.clear();
  calls.length = 0;
  fetchMock.mockReset().mockResolvedValue({ status: 202 });
  vi.stubGlobal('fetch', fetchMock);
  useAuthStore.setState({ accessToken: 'token-1', isAuthenticated: true });
  window.dispatchEvent(new Event('pageshow'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('stream disconnect reports', () => {
  it('reports a drop while a reply is in flight, with no message text or ids of people', () => {
    start();
    socket.deliver('disconnect', 'ping timeout');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/agent-monitoring/telemetry/stream-disconnect');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer token-1');
    expect(sentBody()).toEqual({ reason: 'ping timeout', online: true, conversationId: CONVERSATION });
    // The reply's own handling is as before: a plain chat isn't ended by this.
    expect(calls).toEqual([]);
  });

  it('leaves out an id that isn’t a real conversation id yet', () => {
    start('pending-123');
    socket.deliver('disconnect', 'transport close');
    expect(sentBody()).toEqual({ reason: 'transport close', online: true });
  });

  it.each([
    ['the person stopped the reply', (stop: () => void) => stop()],
    ['the reply had already arrived', () => socket.deliver('message', { conversationId: CONVERSATION, reply: 'Hi', toolsUsed: [] })],
    ['the server had already sent an error', () => socket.deliver('error', { message: 'x' })],
  ])('reports nothing when %s', (_label, finish) => {
    const controller = start();
    finish(controller.stop);
    socket.deliver('disconnect', 'transport close');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports nothing when the app disconnects itself or the tab is closing', () => {
    start();
    socket.deliver('disconnect', 'io client disconnect');
    window.dispatchEvent(new Event('pagehide'));
    socket.deliver('disconnect', 'transport close');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries while offline, gives up after three retries, and never surfaces an error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    start();
    socket.deliver('disconnect', 'transport error');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(calls).toEqual([]);
  });

  it('doesn’t retry a refusal, or sign anyone out on a 401', async () => {
    fetchMock.mockResolvedValue({ status: 401 });
    start();
    socket.deliver('disconnect', 'ping timeout');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('drops a pending report when the session changes', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    start();
    socket.deliver('disconnect', 'ping timeout');
    await vi.advanceTimersByTimeAsync(0);
    useAuthStore.setState({ accessToken: 'token-2' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
