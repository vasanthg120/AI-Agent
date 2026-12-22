import { HttpException, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { UsersService } from '../users/users.service';
import { AudioPartError, CallCopilotService, callTranscript } from './call-copilot.service';
import { CallRecordingService } from './recording/call-recording.service';
import { CallSessionDocument } from './schemas/call-session.schema';

interface AuthedSocket extends Socket {
  // signedIn: the connection's own sign-in check, still running when the browser's first
  // message (call:start, sent straight after connecting) can already arrive.
  // storing: audio parts still being saved and transcribed — the call's end waits for them.
  // starting: the call being set up (call:start), for audio that arrives before it's ready.
  // endingSession: the call already being ended, so a second end request doesn't run it twice.
  // resuming: a call being picked up again after a reconnect.
  data: {
    user?: JwtPayload;
    activeSession?: CallSessionDocument;
    endingSession?: CallSessionDocument;
    signedIn?: Promise<JwtPayload | null>;
    starting?: Promise<CallSessionDocument | null>;
    resuming?: Promise<CallSessionDocument | null>;
    storing?: Set<Promise<unknown>>;
  };
}

/** What the browser hears back about one part. Until it hears `ok`, it keeps the part and sends it again. */
export interface PartReply {
  ok: boolean;
  sequence: number;
  duplicate?: boolean;
  // ok: false — sending this part again can't help (the call is over, the part isn't valid).
  final?: boolean;
  message?: string;
}

// Deliberately a SEPARATE namespace/gateway from ChatGateway, not new event
// names bolted onto it — zero shared code path with the heavily-used chat
// socket means zero risk of a call-copilot bug affecting chat. Auth in
// handleConnection replicates ChatGateway's manual JWT-verify pattern
// exactly (same session-revocation/active-user checks) since sockets bypass
// Passport/JwtStrategy entirely either way.
@WebSocketGateway({ namespace: '/call-copilot', cors: { origin: true, credentials: true } })
export class CallCopilotGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(CallCopilotGateway.name);

  @WebSocketServer()
  server: Server;

  // The connection each live call is on now: after a reconnect, results reach the new one, not the dead one.
  private readonly onCall = new Map<string, AuthedSocket>();

  constructor(
    private callCopilotService: CallCopilotService,
    private jwtService: JwtService,
    private usersService: UsersService,
    private recordings: CallRecordingService,
  ) {}

  async handleConnection(client: AuthedSocket) {
    client.data.signedIn = this.signIn(client);
    await client.data.signedIn;
  }

  private async signIn(client: AuthedSocket): Promise<JwtPayload | null> {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (client.handshake.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

    try {
      const payload = this.jwtService.verify<JwtPayload>(token);
      if (payload.purpose) throw new Error('special-purpose token');
      if (!(await this.usersService.resolveSession(payload))) throw new Error('inactive user or revoked session');
      client.data.user = payload;
      // Per-user room (mirrors chat.gateway.ts) — lets CallCopilotUploadService
      // push progress for a background upload-processing job via emitToUser,
      // reaching every tab this user has open on this namespace, not just
      // whichever socket happened to issue the upload request.
      client.join(payload.sub);
      return payload;
    } catch {
      this.logger.warn(`Rejected unauthenticated call-copilot socket ${client.id}`);
      client.emit('call:error', { message: 'Unauthorized' });
      client.disconnect(true);
      return null;
    }
  }

  /** Pushes progress for a background upload-processing job (see
   * CallCopilotUploadService) to every tab this user has open — unlike the
   * live-call path's events (which ride the SAME socket that emitted
   * call:start), an upload has no "the" socket to reply on since processing
   * continues after the request that started it returns. Reaches the room
   * joined in handleConnection above. */
  emitToUser(userId: string, event: string, payload: unknown) {
    this.server.to(userId).emit(event, payload);
  }

  /** A dropped connection mid-call (network blip, tab closed) never discards
   * the call: everything received stays saved, the browser picks it up again
   * with call:resume and re-sends what wasn't confirmed. Nothing is ended
   * here; a call nobody comes back to is ended by CallRecoveryService. */
  handleDisconnect(client: AuthedSocket) {
    this.logger.debug(`Call-copilot socket disconnected: ${client.id}`);
    for (const [sessionId, holder] of this.onCall) if (holder === client) this.onCall.delete(sessionId);
  }

  private tell(client: AuthedSocket, sessionId: string, event: string, payload: object) {
    (this.onCall.get(sessionId) ?? client).emit(event, { sessionId, ...payload });
  }

  /** The signed-in person, if they may use Call Copilot now (sockets skip the HTTP checks: read again here, live). */
  private async allowed(client: AuthedSocket): Promise<{ user?: JwtPayload; refusal?: string }> {
    // The browser starts the call the moment it connects: wait for the connection's sign-in to finish.
    const user = client.data.user ?? (await client.data.signedIn) ?? undefined;
    if (!user) return { refusal: 'Unauthorized' };
    const { refusal } = await this.usersService.socketAccess(user, 'call_copilot', 'create', 'call_copilot');
    return refusal ? { refusal } : { user };
  }

  /** Back on the same call after a dropped connection. Answers which parts are saved, so only the rest is sent again. */
  @SubscribeMessage('call:resume')
  async onResume(@ConnectedSocket() client: AuthedSocket, @MessageBody() body: { sessionId?: string }) {
    client.data.resuming = this.resume(client, String(body?.sessionId ?? ''));
    const session = await client.data.resuming;
    if (!session) return { ok: false, message: 'That call could not be found.' };
    if (session.status === 'ended') this.sendSummary(client, session);
    return {
      ok: true,
      sessionId: session._id.toString(),
      status: session.status,
      ending: !!session.finalizingAt,
      received: session.transcript.map((s) => s.sequence),
      // Words that arrived while the browser was away.
      lines: session.transcript.filter((s) => s.text).map((s) => ({ sequence: s.sequence, text: s.text })),
    };
  }

  private async resume(client: AuthedSocket, sessionId: string): Promise<CallSessionDocument | null> {
    const { user } = await this.allowed(client);
    if (!user || !sessionId) return null;
    // Only the person's own call, in the business they are signed in to.
    const session = await this.callCopilotService.resumeSession(user.organizationId, user.sub, sessionId);
    if (!session) return null;
    this.onCall.set(sessionId, client);
    client.data.activeSession = session;
    return session;
  }

  /** The call a message is about: the one on this connection, or the one it names (sent right after a reconnect). */
  private async callFor(client: AuthedSocket, sessionId?: string): Promise<CallSessionDocument | null> {
    const current = client.data.activeSession ?? (await client.data.resuming) ?? (await client.data.starting) ?? null;
    if (!sessionId || current?._id.toString() === sessionId) return current;
    return this.resume(client, sessionId);
  }

  @SubscribeMessage('call:start')
  async onStart(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { dealId?: string; contactId?: string; contextQuery?: string },
  ) {
    // Audio recorded while the call is still being set up waits for it (see onAudioSegment).
    client.data.starting = this.start(client, body);
    await client.data.starting;
  }

  private async start(client: AuthedSocket, body: { dealId?: string; contactId?: string; contextQuery?: string }): Promise<CallSessionDocument | null> {
    const { user, refusal } = await this.allowed(client);
    if (!user) {
      client.emit('call:error', { message: refusal });
      return null;
    }
    try {
      const session = await this.callCopilotService.startSession(user.organizationId, user.sub, body?.dealId, body?.contactId, body?.contextQuery);
      client.data.activeSession = session;
      this.onCall.set(session._id.toString(), client);
      client.emit('call:started', { sessionId: session._id.toString() });
      client.emit('call:contextReady', { sessionId: session._id.toString(), contextBlob: session.contextBlob ?? '' });
      return session;
    } catch (err) {
      this.logger.error(`call:start failed: ${(err as Error).message}`);
      // A refusal written for the person (the picked customer isn't theirs, no credits left) is shown as it is.
      const message = err instanceof HttpException && err.getStatus() < 500 ? refusalText(err) : 'Could not start the call session. Please try again.';
      client.emit('call:error', { message });
      return null;
    }
  }

  @SubscribeMessage('call:audioSegment')
  async onAudioSegment(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { sessionId?: string; sequence: number; audio: Buffer; mimeType: string; languageCode: string },
  ): Promise<PartReply> {
    const { sequence } = body;
    // A part recorded while the call was still being set up: it belongs to the call being created.
    const session = await this.callFor(client, body.sessionId);
    if (!session) {
      client.emit('call:error', { message: 'No active call session.' });
      return { ok: false, sequence, final: true, message: 'No active call session.' };
    }

    const sessionId = session._id.toString();
    try {
      const audioBuffer = Buffer.isBuffer(body.audio) ? body.audio : Buffer.from(body.audio);
      // The last part arrives as the call ends: "End call" waits until it is saved, so no audio is lost.
      const storing = this.callCopilotService.appendAudioSegment(session, sequence, audioBuffer, String(body.mimeType ?? ''), body.languageCode);
      const pending = (client.data.storing ??= new Set());
      pending.add(storing);
      void storing.catch(() => undefined).finally(() => pending.delete(storing));
      const { transcript, transcribeFailed, duplicate } = await storing;
      if (transcript) {
        this.tell(client, sessionId, 'call:transcript', { sequence, text: transcript });
      } else if (transcribeFailed) {
        // A genuinely quiet segment (Sarvam ran fine, found nothing to
        // transcribe) also comes back with an empty transcript — this branch
        // only fires when the transcribe call itself errored, so the
        // salesperson sees a real problem immediately instead of the call
        // just going quiet on them with no explanation until the very end.
        this.tell(client, sessionId, 'call:warning', { message: 'A moment of audio could not be transcribed yet. It’s saved, and will be tried again when the call ends.' });
      }
      // Not waited for: the part is safe, and the browser is told so now. One analysis
      // runs at a time per call (see maybeAnalyze), so none overlap.
      if (!duplicate) void this.analyse(client, session);
      return { ok: true, sequence, ...(duplicate ? { duplicate } : {}) };
    } catch (err) {
      // A single bad segment must never tear down the whole call — the
      // salesperson is still live on the phone. A soft warning, not a fatal error.
      this.logger.warn(`call:audioSegment ${sequence} failed for session ${sessionId}: ${(err as Error).message}`);
      const final = err instanceof AudioPartError;
      const message = final ? err.message : 'A moment of audio could not be saved. Trying again; the call continues.';
      this.tell(client, sessionId, 'call:warning', { message });
      return { ok: false, sequence, message, ...(final ? { final } : {}) };
    }
  }

  private async analyse(client: AuthedSocket, session: CallSessionDocument): Promise<void> {
    try {
      const result = await this.callCopilotService.maybeAnalyze(session);
      if (result.skipped) return;
      this.tell(client, session._id.toString(), 'call:analysis', {
        sentiment: result.sentiment,
        events: result.events,
        recommendations: result.recommendations,
      });
    } catch (err) {
      this.logger.warn(`Live analysis failed for session ${session._id.toString()}: ${(err as Error).message}`);
    }
  }

  private sendSummary(client: AuthedSocket, ended: CallSessionDocument) {
    this.tell(client, ended._id.toString(), 'call:summary', {
      headline: ended.headline,
      outcome: ended.outcome,
      summaryPoints: ended.summaryPoints,
      customerNeeds: ended.customerNeeds,
      concernsRaised: ended.concernsRaised,
      summary: ended.summary,
      keyTakeaways: ended.keyTakeaways,
      followUpActions: ended.followUpActions,
      summaryError: ended.summaryError,
      missingParts: ended.missingParts?.length ?? 0,
    });
  }

  @SubscribeMessage('call:end')
  async onEnd(@ConnectedSocket() client: AuthedSocket, @MessageBody() body?: { sessionId?: string; lastSequence?: number }) {
    const session = await this.callFor(client, body?.sessionId);
    if (!session) {
      client.emit('call:error', { message: 'No active call session.' });
      return { ok: false };
    }
    // A second call:end while the first is still summarizing: the first one answers.
    // (Across connections or servers, endSession's own atomic claim does the same.)
    if (client.data.endingSession === session) return { ok: true };
    client.data.endingSession = session;
    const sessionId = session._id.toString();
    try {
      // Parts still being saved (the last few seconds, sent just before "End call") go in first.
      if (client.data.storing?.size) await Promise.allSettled([...client.data.storing]);
      const ended = await this.callCopilotService.endSession(session, { lastSequence: body?.lastSequence });
      // Being ended from another connection: that one sends the summary to this call's current connection.
      if (ended.status === 'active') return { ok: true };
      this.sendSummary(client, ended);
      // Already reviewed (or being reviewed): this was a repeated "End call".
      if (!ended.coachingStartedAt) this.finishRecording(ended);
      return { ok: true };
    } catch (err) {
      this.logger.error(`call:end failed for session ${sessionId}: ${(err as Error).message}`);
      this.tell(client, sessionId, 'call:error', { message: 'Could not finalize the call summary, but your recording was saved.' });
      return { ok: false };
    } finally {
      client.data.activeSession = undefined;
      client.data.starting = undefined;
      client.data.resuming = undefined;
      client.data.endingSession = undefined;
    }
  }

  /** What follows every ended live call, in the background: one joined recording, then the AI Coach's review. */
  finishRecording(ended: CallSessionDocument): void {
    // The call's parts joined into one recording now, so the first play is instant.
    this.recordings.prepare(ended);
    // AI Sales Coach — deliberately not awaited, so it can never add latency to
    // "End Call". Emitted via the per-user room (emitToUser): the originating
    // socket may have moved on by the time it is ready.
    void this.callCopilotService
      .generateCoaching(ended, callTranscript(ended))
      .then((coached) => {
        // session.userId: the session document is the unambiguous source of truth for who it belongs to.
        this.emitToUser(coached.userId, 'call:coaching', {
          sessionId: coached._id.toString(),
          overallScore: coached.overallScore,
          // Call Intelligence: the whole report, the score out of 100 and its band.
          evaluation: coached.evaluation,
          score100: coached.score100,
          scoreBand: coached.scoreBand,
          categoryScores: coached.categoryScores,
          whatWentWell: coached.whatWentWell,
          whatToImprove: coached.whatToImprove,
          whatWouldHaveDoneDifferently: coached.whatWouldHaveDoneDifferently,
          nextCallFocus: coached.nextCallFocus,
          keyMoments: coached.keyMoments,
          coachingSummary: coached.coachingSummary,
          voiceScript: coached.voiceScript,
        });
      })
      .catch((err: Error) => this.logger.warn(`Call copilot coaching emit failed for session ${ended._id}: ${err.message}`));
  }
}

function refusalText(err: HttpException): string {
  const response = err.getResponse() as string | { message?: string | string[]; code?: string };
  if (typeof response === 'object' && response.code === 'INSUFFICIENT_BALANCE') return 'You’ve run out of HaiVE credits, so the call copilot couldn’t start.';
  const message = typeof response === 'string' ? response : response.message;
  return Array.isArray(message) ? message.join(' ') : message || err.message;
}
