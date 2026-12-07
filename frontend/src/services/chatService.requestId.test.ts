import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/types';
import { chatService } from './chatService';

// Phase 8.2: the real chatService reads the server's request id from a saved
// conversation and from a finished stream, and accepts nothing malformed.

const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    connected: true,
    listeners,
    sent: [] as unknown[][],
    connect: () => undefined,
    on(event: string, fn: (payload: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    off(event: string, fn: (payload: unknown) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit(...args: unknown[]) {
      this.sent.push(args);
    },
    deliver(event: string, payload: unknown) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
  };
});
const axios = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/api/socketClient', () => ({ getSocket: () => socket }));
vi.mock('@/api/axiosClient', () => ({ axiosClient: axios }));

const REQ = '3f2b9c1e-7a4d-4e1f-9b2a-1c2d3e4f5a6b';

beforeEach(() => {
  socket.listeners.clear();
  socket.sent.length = 0;
  axios.get.mockReset();
});

describe('saved conversation', () => {
  it('maps a reply’s request id; user messages and older replies have none; malformed ids are dropped', async () => {
    axios.get.mockResolvedValue({
      data: {
        _id: 'c1', title: 't', createdAt: '', updatedAt: '',
        messages: [
          { role: 'user', content: 'q', toolsUsed: [], createdAt: '2026-12-01T10:00:00Z', requestId: REQ },
          { role: 'assistant', content: 'old', toolsUsed: [], createdAt: '2026-12-01T10:00:01Z' },
          { role: 'assistant', content: 'new', toolsUsed: [], createdAt: '2026-12-01T10:00:02Z', requestId: REQ },
          { role: 'assistant', content: 'bad', toolsUsed: [], createdAt: '2026-12-01T10:00:03Z', requestId: { $ne: null } },
          { role: 'assistant', content: 'bad2', toolsUsed: [], createdAt: '2026-12-01T10:00:04Z', requestId: 'x y' },
        ],
      },
    });
    const { messages } = await chatService.getMessages('c1');
    expect(messages.map((m) => m.requestId)).toEqual([undefined, undefined, REQ, undefined, undefined]);
  });
});

describe('finished stream', () => {
  function stream() {
    const done: ChatMessage[] = [];
    chatService.streamReply('c1', 'hello', { onChunk: () => undefined, onComplete: (m) => done.push(m), onError: () => undefined }, false);
    return done;
  }

  it('the final reply carries the server’s request id', () => {
    const done = stream();
    socket.deliver('message', { conversationId: 'c1', reply: 'answer', toolsUsed: [], requestId: REQ });
    expect(done[0]).toMatchObject({ content: 'answer', status: 'complete', requestId: REQ });
  });

  it('an older server without one still completes, with no id', () => {
    const done = stream();
    socket.deliver('message', { conversationId: 'c1', reply: 'answer', toolsUsed: [] });
    expect(done[0].requestId).toBeUndefined();
  });

  it('the browser never sends a request id of its own', () => {
    stream();
    const [event, body] = socket.sent[0] as [string, Record<string, unknown>];
    expect(event).toBe('message');
    expect(Object.keys(body).filter((k) => /request/i.test(k))).toEqual([]);
  });

  it('a duplicate final event after completion is ignored', () => {
    const done = stream();
    socket.deliver('message', { conversationId: 'c1', reply: 'answer', toolsUsed: [], requestId: REQ });
    socket.deliver('message', { conversationId: 'c1', reply: 'answer', toolsUsed: [], requestId: REQ });
    expect(done).toHaveLength(1);
  });
});
