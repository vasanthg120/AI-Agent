import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_LEFT_TO_SERVER, GIVE_UP_MS, LiveCall, type CallSocket } from './liveCall';

// A server that keeps parts as the real one does: one copy each, answered when saved.
class FakeSocket implements CallSocket {
  connected = true;
  listeners = new Map<string, Set<(...args: never[]) => void>>();
  sent: { event: string; body: Record<string, unknown> }[] = [];
  saved = new Set<number>();
  /** What happens to a part: saved and confirmed, saved with the answer lost, or refused. */
  part: (sequence: number) => 'ok' | 'lost-answer' | 'fail' | 'final' = () => 'ok';
  status = 'active';
  connects = 0;

  on(event: string, fn: (...args: never[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
  }
  off(event: string, fn: (...args: never[]) => void) {
    this.listeners.get(event)?.delete(fn);
  }
  fire(event: string, payload?: unknown) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) (fn as (p: unknown) => void)(payload);
  }
  connect() {
    this.connects += 1;
  }
  goOffline(reason = 'transport close') {
    this.connected = false;
    this.fire('disconnect', reason);
  }
  goOnline() {
    this.connected = true;
    this.fire('connect');
  }
  emit(event: string, body: unknown) {
    this.sent.push({ event, body: body as Record<string, unknown> });
  }
  timeout(ms: number) {
    return {
      emit: (event: string, body: unknown, ack: (err: Error | null, reply?: unknown) => void) => {
        this.emit(event, body);
        const timer = setTimeout(() => ack(new Error('timed out')), ms);
        const answer = (reply: unknown) =>
          setTimeout(() => {
            clearTimeout(timer);
            ack(null, reply);
          }, 5);
        if (event === 'call:resume') answer({ ok: true, status: this.status, received: [...this.saved], lines: [...this.saved].map((s) => ({ sequence: s, text: `line ${s}` })) });
        if (event === 'call:end') answer({ ok: true });
        if (event === 'call:audioSegment') {
          const { sequence } = body as { sequence: number };
          const outcome = this.part(sequence);
          if (outcome === 'ok' || outcome === 'lost-answer') this.saved.add(sequence);
          if (outcome === 'ok') answer({ ok: true, sequence });
          if (outcome === 'fail') answer({ ok: false, sequence });
          if (outcome === 'final') answer({ ok: false, sequence, final: true });
        }
      },
    };
  }
  of = (event: string) => this.sent.filter((s) => s.event === event).map((s) => s.body);
  sequences = () => this.of('call:audioSegment').map((b) => b.sequence);
}

describe('LiveCall', () => {
  let socket: FakeSocket;
  let connection: boolean[];
  let lines: string[];
  let errors: string[];
  let call: LiveCall;
  const part = () => ({ audio: new ArrayBuffer(4), mimeType: 'audio/webm', languageCode: 'en-IN' });
  const open = () =>
    new LiveCall(socket, { dealId: 'd1' }, {
      onStarted: () => undefined,
      onConnection: (online) => connection.push(online),
      onTranscript: (_n, text) => lines.push(text),
      onError: (err) => errors.push(err.message),
    });

  beforeEach(() => {
    vi.useFakeTimers();
    socket = new FakeSocket();
    connection = [];
    lines = [];
    errors = [];
    call = open();
  });
  afterEach(() => {
    call.close();
    vi.useRealTimers();
  });
  const started = () => socket.fire('call:started', { sessionId: 's1' });

  it('starts the call with the chosen customer, and keeps parts recorded before it is ready', async () => {
    expect(socket.of('call:start')).toEqual([{ dealId: 'd1' }]);
    call.add(0, part());
    expect(socket.sequences()).toEqual([]);
    started();
    expect(socket.of('call:audioSegment')[0]).toMatchObject({ sessionId: 's1', sequence: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(call.unsent).toBe(0);
  });

  it('sends a part again until it is saved, and gives up on one the server says can never be', async () => {
    started();
    let tries = 0;
    socket.part = (s) => (s === 1 ? 'final' : (tries += 1) < 3 ? 'fail' : 'ok');
    call.add(0, part());
    call.add(1, part());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sequences()).toEqual([0, 1, 0, 0]);
    expect(call.unsent).toBe(0);
  });

  it('ends the call only after every part is saved, and says which was the last', async () => {
    started();
    let online = false;
    socket.part = () => (online ? 'ok' : 'fail');
    call.add(0, part());
    call.add(1, part());
    call.end();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.of('call:end')).toEqual([]);
    online = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.of('call:end')).toEqual([{ sessionId: 's1', lastSequence: 1 }]);
    expect([...socket.saved]).toEqual([0, 1]);
  });

  it('picks the call up after a dropped connection and sends only what the server does not have', async () => {
    started();
    socket.part = (s) => (s === 0 ? 'ok' : 'lost-answer');
    call.add(0, part());
    call.add(1, part());
    await vi.advanceTimersByTimeAsync(10);
    socket.goOffline();
    call.add(2, part()); // recorded while offline
    call.add(3, part());
    socket.sent.length = 0;
    socket.part = () => 'ok';
    socket.goOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.of('call:start')).toEqual([]); // the same call, not a new one
    expect(socket.of('call:resume')).toEqual([{ sessionId: 's1' }]);
    expect(socket.sequences()).toEqual([2, 3]); // 1 had been saved: only its answer was lost
    expect(connection).toEqual([false, true]);
    expect(lines).toEqual(['line 0', 'line 1']);
    expect(call.unsent).toBe(0);
  });

  it('a connection lost while ending: the last parts and the end still go out', async () => {
    started();
    socket.part = () => 'fail';
    call.add(0, part());
    call.end();
    socket.goOffline();
    socket.part = () => 'ok';
    socket.goOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.of('call:end')).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('a call the server finished meanwhile takes nothing more', async () => {
    started();
    socket.goOffline();
    call.add(5, part());
    socket.status = 'ended';
    socket.goOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.sequences()).toEqual([]);
    expect(call.unsent).toBe(0);
  });

  it('reconnects by itself when the server closed the connection', async () => {
    started();
    socket.goOffline('io server disconnect');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(socket.connects).toBe(1);
  });

  it('when the connection never comes back, says what happens to the call instead of waiting for ever', async () => {
    started();
    socket.goOffline();
    call.add(0, part());
    call.end();
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 10);
    expect(errors).toEqual([CALL_LEFT_TO_SERVER]);
  });

  it('a slow part goes three at a time, in order', async () => {
    started();
    socket.part = () => 'lost-answer';
    for (let i = 0; i < 5; i += 1) call.add(i, part());
    expect(socket.sequences()).toEqual([0, 1, 2]);
  });
});
