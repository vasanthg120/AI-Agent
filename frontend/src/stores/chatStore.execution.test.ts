// What the store does with a reply that fails: a delegated one must stop looking
// like it is still running; a normal one keeps its existing handling.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatService, type StreamCallbacks } from '@/services/chatService';
import { useChatStore } from './chatStore';

vi.mock('@/services/chatService', () => ({ chatService: { streamReply: vi.fn() } }));

let callbacks: StreamCallbacks;

beforeEach(() => {
  vi.mocked(chatService.streamReply).mockImplementation((_id, _prompt, given) => {
    callbacks = given;
    return { stop: () => undefined };
  });
  useChatStore.setState({ activeConversationId: 'conv-1', messages: {}, streamingConversationId: null });
});

const reply = () => useChatStore.getState().messages['conv-1'].at(-1)!;

describe('a reply that fails', () => {
  it('ends a delegated reply, so its panel stops showing work in progress', async () => {
    await useChatStore.getState().sendMessage('hello');
    callbacks.onExecution?.({ agents: [], restricted: true });
    callbacks.onError(new Error('boom'));
    expect(reply().status).toBe('error');
    expect(useChatStore.getState().streamingConversationId).toBeNull();
  });

  it('leaves a normal chat reply exactly as before', async () => {
    await useChatStore.getState().sendMessage('hello');
    callbacks.onError(new Error('boom'));
    expect(reply().status).toBe('streaming');
    expect(useChatStore.getState().streamingConversationId).toBeNull();
  });
});
