// The browser's half of a live call: every recorded part is kept here until the
// server says it is saved, so a slow or dropped connection never loses audio.
//
// - Each part has its own number; sending one again is safe (the server keeps one copy).
// - After a reconnect the call is picked up again ("call:resume"), the server
//   says which parts it has, and only the others are sent.
// - "End call" goes out after every part is confirmed. If the connection does
//   not come back, the call is finished by the server with what it received.

/** The part of a socket.io client this needs. */
export interface CallSocket {
  connected: boolean;
  connect(): unknown;
  on(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
  timeout(ms: number): { emit(event: string, ...args: unknown[]): unknown };
}

interface PartReply {
  ok: boolean;
  sequence: number;
  /** Not saved, and sending it again won't help. */
  final?: boolean;
}

interface ResumeReply {
  ok: boolean;
  status?: string;
  received?: number[];
  lines?: { sequence: number; text: string }[];
}

interface Part {
  audio: ArrayBuffer;
  mimeType: string;
  languageCode: string;
  sending: boolean;
}

export interface LiveCallCallbacks {
  onStarted: (sessionId: string) => void;
  /** The connection dropped (false) or the call was picked up again (true). */
  onConnection?: (online: boolean) => void;
  /** Words saved while this browser was disconnected. */
  onTranscript: (sequence: number, text: string) => void;
  onError: (error: Error) => void;
}

// The server answers once a part is saved and its words are known.
const PART_REPLY_MS = 60_000;
// The server waits for missing transcripts and writes the summary before it answers.
const END_REPLY_MS = 3 * 60_000;
const RESUME_REPLY_MS = 15_000;
const RETRY_MS = 3_000;
const MAX_IN_FLIGHT = 3;
/** With no part getting through for this long after "End call", the server is left to finish the call. */
export const GIVE_UP_MS = 2 * 60_000;

export const CALL_LEFT_TO_SERVER =
  'The connection was lost before the call could be finished. What was already sent is saved, and HaiVE finishes the call by itself within about 25 minutes. You’ll find it in Call Library.';

export class LiveCall {
  private readonly parts = new Map<number, Part>();
  private sessionId: string | null = null;
  private lastSequence = -1;
  private ending = false;
  private endSent = false;
  private finished = false;
  /** False from a dropped connection until the server has the call open again. */
  private ready = false;
  private wasConnected = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private giveUpTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly socket: CallSocket,
    private readonly params: object,
    private readonly callbacks: LiveCallCallbacks,
  ) {
    socket.on('call:started', this.onStarted);
    socket.on('connect', this.onConnect);
    socket.on('disconnect', this.onDisconnect);
    if (socket.connected) {
      this.wasConnected = true;
      socket.emit('call:start', params);
    } else {
      socket.connect();
    }
  }

  /** Takes a recorded part over: it stays here until the server has saved it. */
  add(sequence: number, part: Omit<Part, 'sending'>): void {
    if (this.finished) return;
    this.parts.set(sequence, { ...part, sending: false });
    this.lastSequence = Math.max(this.lastSequence, sequence);
    this.flush();
  }

  /** Parts recorded but not confirmed as saved yet. */
  get unsent(): number {
    return this.parts.size;
  }

  get id(): string | null {
    return this.sessionId;
  }

  end(): void {
    if (this.ending || this.finished) return;
    this.ending = true;
    this.waitForProgress();
    this.flush();
  }

  /** The call is over for this browser (its summary arrived, or the page let it go). */
  close(): void {
    this.finished = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.socket.off('call:started', this.onStarted);
    this.socket.off('connect', this.onConnect);
    this.socket.off('disconnect', this.onDisconnect);
  }

  private readonly onStarted = ({ sessionId }: { sessionId: string }) => {
    if (this.sessionId || this.finished) return;
    this.sessionId = sessionId;
    this.ready = true;
    this.callbacks.onStarted(sessionId);
    this.flush();
  };

  private readonly onConnect = () => {
    if (this.finished) return;
    const again = this.wasConnected;
    this.wasConnected = true;
    if (this.sessionId) this.resume();
    else this.socket.emit('call:start', this.params);
    if (again && !this.sessionId) this.callbacks.onConnection?.(true);
  };

  private readonly onDisconnect = (reason?: string) => {
    if (this.finished) return;
    this.ready = false;
    this.endSent = false;
    // No answer can come for what was on its way: it goes again after the reconnect.
    for (const part of this.parts.values()) part.sending = false;
    this.callbacks.onConnection?.(false);
    // socket.io reconnects by itself, except when the server closed the connection (an expired sign-in).
    if (reason === 'io server disconnect') this.later(() => !this.socket.connected && this.socket.connect());
  };

  private resume(): void {
    const sessionId = this.sessionId;
    this.socket.timeout(RESUME_REPLY_MS).emit('call:resume', { sessionId }, (err: Error | null, reply?: ResumeReply) => {
      if (this.finished || !this.socket.connected) return;
      if (err || !reply?.ok) {
        this.later(() => this.socket.connected && !this.ready && this.resume());
        return;
      }
      for (const sequence of reply.received ?? []) this.parts.delete(sequence);
      for (const line of reply.lines ?? []) if (line.text) this.callbacks.onTranscript(line.sequence, line.text);
      this.ready = true;
      this.callbacks.onConnection?.(true);
      // Ended meanwhile: nothing can be added, and the server has just sent the summary.
      if (reply.status === 'ended') {
        this.parts.clear();
        return;
      }
      this.waitForProgress();
      this.flush();
    });
  }

  private flush(): void {
    if (this.finished || !this.ready || !this.socket.connected || !this.sessionId) return;
    let inFlight = [...this.parts.values()].filter((p) => p.sending).length;
    for (const [sequence, part] of [...this.parts].sort(([a], [b]) => a - b)) {
      if (inFlight >= MAX_IN_FLIGHT) break;
      if (part.sending) continue;
      inFlight += 1;
      this.send(sequence, part);
    }
    if (this.ending && this.parts.size === 0) this.sendEnd();
  }

  private send(sequence: number, part: Part): void {
    part.sending = true;
    const { audio, mimeType, languageCode } = part;
    this.socket
      .timeout(PART_REPLY_MS)
      .emit('call:audioSegment', { sessionId: this.sessionId, sequence, audio, mimeType, languageCode }, (err: Error | null, reply?: PartReply) => {
        // Answered after a reconnect has already put it back in the queue or settled it.
        if (this.finished || this.parts.get(sequence) !== part) return;
        part.sending = false;
        if (!err && (reply?.ok || reply?.final)) {
          this.parts.delete(sequence);
          this.waitForProgress();
          this.flush();
        } else {
          this.later(() => this.flush());
        }
      });
  }

  private sendEnd(): void {
    if (this.endSent) return;
    this.endSent = true;
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.socket
      .timeout(END_REPLY_MS)
      .emit('call:end', { sessionId: this.sessionId, ...(this.lastSequence >= 0 ? { lastSequence: this.lastSequence } : {}) }, (err: Error | null) => {
        // The summary itself arrives as its own event. Asking again is safe: the call is only ended once.
        if (!err || this.finished || !this.socket.connected) return;
        this.endSent = false;
        this.later(() => this.flush());
      });
  }

  /** While the call is being ended: gives up once nothing has got through for a while. */
  private waitForProgress(): void {
    if (!this.ending || this.finished) return;
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.giveUpTimer = setTimeout(() => {
      this.close();
      this.callbacks.onError(new Error(CALL_LEFT_TO_SERVER));
    }, GIVE_UP_MS);
  }

  private later(run: () => void): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(run, RETRY_MS);
  }
}
