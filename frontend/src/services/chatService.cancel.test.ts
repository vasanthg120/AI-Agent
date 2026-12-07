import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/types';
import { chatService, type StreamCallbacks } from './chatService';

// Phase 8.3: the real chatService learns its turn's id from 'requestStarted'
// and names it when Stop is pressed, so only that turn is stopped. Without an
// id (an older server, or Stop before it arrives) the original Stop is sent.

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

const REQ_A = '11111111-1111-4111-8111-111111111111';
const REQ_B = '22222222-2222-4222-8222-222222222222';

function start(conversationId = 'conv-1') {
  const done: ChatMessage[] = [];
  const started: string[] = [];
  const callbacks: StreamCallbacks = {
    onChunk: () => undefined,
    onRequestStarted: (id) => started.push(id),
    onComplete: (m) => done.push(m),
    onError: () => undefined,
  };
  const controller = chatService.streamReply(conversationId, 'hello', callbacks, false);
  return { controller, done, started };
}

const cancels = () => socket.sent.filter(([e]) => e === 'cancel').map(([, p]) => p);
const listenerCount = () => [...socket.listeners.values()].reduce((n, s) => n + s.size, 0);

beforeEach(() => {
  socket.listeners.clear();
  socket.sent.length = 0;
  axios.get.mockReset();
});

describe('request id from the start of the turn', () => {
  it('is taken from requestStarted and named by Stop; the stopped reply keeps it', () => {
    const { controller, done, started } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    expect(started).toEqual([REQ_A]);
    controller.stop();
    expect(cancels()).toEqual([{ conversationId: 'conv-1', requestId: REQ_A }]);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ status: 'stopped', requestId: REQ_A });
    expect(listenerCount()).toBe(0);
  });

  it('for a brand-new conversation, it is matched against the id the server assigned', () => {
    const done: ChatMessage[] = [];
    const controller = chatService.streamReply('pending_1', 'hi', { onChunk: () => undefined, onComplete: (m) => done.push(m), onError: () => undefined }, true);
    socket.deliver('conversationId', { conversationId: 'conv-new' });
    socket.deliver('requestStarted', { conversationId: 'conv-new', requestId: REQ_A });
    controller.stop();
    expect(cancels()).toEqual([{ conversationId: 'conv-new', requestId: REQ_A }]);
  });

  it('ignores one for another conversation, a malformed one, and any after the first', () => {
    const { controller, started } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-other', requestId: REQ_B });
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: { $ne: null } });
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: 'not valid!' });
    socket.deliver('requestStarted', null);
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_B });
    expect(started).toEqual([REQ_A]);
    controller.stop();
    expect(cancels()).toEqual([{ conversationId: 'conv-1', requestId: REQ_A }]);
  });

  it('Stop names the conversation the request started in, even if a stray conversationId event arrives later', () => {
    const { controller } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    // Another turn on the same socket announcing its conversation (one tab, two conversations).
    socket.deliver('conversationId', { conversationId: 'conv-other' });
    controller.stop();
    expect(cancels()).toEqual([{ conversationId: 'conv-1', requestId: REQ_A }]);
  });

  it('Stop before the id arrives (or with an older server) sends the original conversation-wide cancel', () => {
    const { controller, done } = start();
    controller.stop();
    expect(cancels()).toEqual([{ conversationId: 'conv-1' }]);
    expect(done[0].requestId).toBeUndefined();
  });

  it('repeated Stop clicks send one cancel', () => {
    const { controller, done } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    controller.stop();
    controller.stop();
    controller.stop();
    expect(cancels()).toHaveLength(1);
    expect(done).toHaveLength(1);
  });

  it('Stop after the reply already completed sends nothing', () => {
    const { controller, done } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    socket.deliver('message', { conversationId: 'conv-1', reply: 'ok', toolsUsed: [], requestId: REQ_A });
    controller.stop();
    expect(cancels()).toEqual([]);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ status: 'complete', requestId: REQ_A });
  });

  it('Stop after a failure sends nothing', () => {
    const errors: string[] = [];
    const controller = chatService.streamReply('conv-1', 'q', { onChunk: () => undefined, onComplete: () => undefined, onError: (e) => errors.push(e.message) }, false);
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    socket.deliver('error', { message: 'boom' });
    controller.stop();
    expect(errors).toEqual(['boom']);
    expect(cancels()).toEqual([]);
  });

  it('a final reply the server marks as stopped reads as stopped', () => {
    const { done } = start();
    socket.deliver('message', { conversationId: 'conv-1', reply: 'partial', toolsUsed: [], requestId: REQ_A, cancelled: true });
    expect(done[0]).toMatchObject({ status: 'stopped', content: 'partial', requestId: REQ_A });
  });

  it('the final reply keeps the early id when the server’s final event has none', () => {
    const { done } = start();
    socket.deliver('requestStarted', { conversationId: 'conv-1', requestId: REQ_A });
    socket.deliver('message', { conversationId: 'conv-1', reply: 'ok', toolsUsed: [] });
    expect(done[0].requestId).toBe(REQ_A);
  });
});

describe('reload after cancellation', () => {
  it('a saved stopped reply is shown as stopped; other and older replies are unchanged', async () => {
    axios.get.mockResolvedValue({
      data: {
        _id: 'c1', title: 't', createdAt: '', updatedAt: '',
        messages: [
          { role: 'user', content: 'q', toolsUsed: [], createdAt: '2026-12-01T10:00:00Z', cancelled: true },
          { role: 'assistant', content: 'legacy', toolsUsed: [], createdAt: '2026-12-01T10:00:01Z' },
          { role: 'assistant', content: 'partial', toolsUsed: [], createdAt: '2026-12-01T10:00:02Z', requestId: REQ_A, cancelled: true },
          { role: 'assistant', content: 'done', toolsUsed: [], createdAt: '2026-12-01T10:00:03Z', requestId: REQ_B },
          { role: 'assistant', content: 'odd', toolsUsed: [], createdAt: '2026-12-01T10:00:04Z', cancelled: 'true' },
        ],
      },
    });
    const { messages } = await chatService.getMessages('c1');
    expect(messages.map((m) => [m.content, m.status, m.requestId])).toEqual([
      ['q', 'complete', undefined],
      ['legacy', 'complete', undefined],
      ['partial', 'stopped', REQ_A],
      ['done', 'complete', REQ_B],
      ['odd', 'complete', undefined],
    ]);
  });
});
