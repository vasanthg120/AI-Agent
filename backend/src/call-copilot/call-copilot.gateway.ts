import { Logger } from '@nestjs/common';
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
import { CallCopilotService } from './call-copilot.service';
import { CallRecordingService } from './recording/call-recording.service';
import { CallSessionDocument } from './schemas/call-session.schema';

interface AuthedSocket extends Socket {
  // signedIn: the connection's own sign-in check, still running when the browser's first
  // message (call:start, sent straight after connecting) can already arrive.
  // storing: audio parts still being saved and transcribed — the call's end waits for them.
  // starting: the call being set up (call:start), for audio that arrives before it's ready.
  // endingSession: the call already being ended, so a second end request doesn't run it twice.
  data: {
    user?: JwtPayload;
    activeSession?: CallSessionDocument;
    endingSession?: CallSessionDocument;
    signedIn?: Promise<JwtPayload | null>;
    starting?: Promise<CallSessionDocument | null>;
    storing?: Set<Promise<unknown>>;
  };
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

  /** A dropped connection mid-call (network blip, tab closed) never silently
   * discards the call — the session and everything transcribed so far stay
   * in Mongo exactly as they are; the salesperson can resume by reconnecting
   * and calling GET /call-copilot/sessions/:id to resync, or simply End Call
   * later. Nothing is auto-ended here, since a brief disconnect-reconnect
   * during a real customer call must not silently drop a live session. */
  handleDisconnect(client: AuthedSocket) {
    this.logger.debug(`Call-copilot socket disconnected: ${client.id}`);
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
    // The browser starts the call the moment it connects: wait for the connection's sign-in to finish.
    const user = client.data.user ?? (await client.data.signedIn) ?? undefined;
    if (!user) {
      client.emit('call:error', { message: 'Unauthorized' });
      return null;
    }
    // Sockets skip the HTTP checks: Call Copilot access is read again here, live.
    const { refusal } = await this.usersService.socketAccess(user, 'call_copilot', 'create', 'call_copilot');
    if (refusal) {
      client.emit('call:error', { message: refusal });
      return null;
    }
    try {
      const session = await this.callCopilotService.startSession(
        user.organizationId,
        user.sub,
        body.dealId,
        body.contactId,
        body.contextQuery || 'sales call',
      );
      client.data.activeSession = session;
      client.emit('call:started', { sessionId: session._id.toString() });
      client.emit('call:contextReady', { sessionId: session._id.toString(), contextBlob: session.contextBlob ?? '' });
      return session;
    } catch (err) {
      this.logger.error(`call:start failed: ${(err as Error).message}`);
      client.emit('call:error', { message: 'Could not start the call session. Please try again.' });
      return null;
    }
  }

  @SubscribeMessage('call:audioSegment')
  async onAudioSegment(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { sequence: number; audio: Buffer; mimeType: string; languageCode: string },
  ) {
    // A part recorded while the call was still being set up: it belongs to the call being created.
    const session = client.data.activeSession ?? (await client.data.starting) ?? undefined;
    if (!session) {
      client.emit('call:error', { message: 'No active call session.' });
      return;
    }

    try {
      const audioBuffer = Buffer.isBuffer(body.audio) ? body.audio : Buffer.from(body.audio);
      // The last part arrives as the call ends: "End call" waits until it is saved, so no audio is lost.
      const storing = this.callCopilotService.appendAudioSegment(session, body.sequence, audioBuffer, body.mimeType, body.languageCode);
      const pending = (client.data.storing ??= new Set());
      pending.add(storing);
      void storing.catch(() => undefined).finally(() => pending.delete(storing));
      const { transcript, transcribeFailed } = await storing;
      const sessionId = session._id.toString();
      if (transcript) {
        client.emit('call:transcript', { sessionId, sequence: body.sequence, text: transcript });
      } else if (transcribeFailed) {
        // A genuinely quiet segment (Sarvam ran fine, found nothing to
        // transcribe) also comes back with an empty transcript — this branch
        // only fires when the transcribe call itself errored, so the
        // salesperson sees a real problem immediately instead of the call
        // just going quiet on them with no explanation until the very end.
        client.emit('call:warning', { sessionId, message: 'A moment of audio could not be transcribed — the call continues.' });
      }

      // Fire-and-forget from the caller's perspective — the socket handler
      // doesn't block the next segment on this cycle's analysis result, but
      // IS awaited here so a slow Claude call never overlaps with the next
      // one for the SAME session (this handler runs one segment at a time,
      // per Socket.IO's own single-threaded event delivery per socket).
      const result = await this.callCopilotService.maybeAnalyze(session);
      if (!result.skipped) {
        client.emit('call:analysis', {
          sessionId,
          sentiment: result.sentiment,
          events: result.events,
          recommendations: result.recommendations,
        });
      }
    } catch (err) {
      // A single bad segment (transcription hiccup, analysis failure) must
      // never tear down the whole call — the salesperson is still live on
      // the phone. Surfaced as a soft warning, not a fatal error.
      this.logger.warn(`call:audioSegment failed for session ${session._id}: ${(err as Error).message}`);
      client.emit('call:warning', { sessionId: session._id.toString(), message: 'A moment of audio could not be processed — the call continues.' });
    }
  }

  @SubscribeMessage('call:end')
  async onEnd(@ConnectedSocket() client: AuthedSocket) {
    const session = client.data.activeSession;
    if (!session) {
      client.emit('call:error', { message: 'No active call session.' });
      return;
    }
    // A second call:end while the first is still summarizing would run (and,
    // with metering on, bill) the summary twice. The first one answers.
    if (client.data.endingSession === session) return;
    client.data.endingSession = session;
    try {
      // Parts still being saved (the last few seconds, sent just before "End call") go in first.
      if (client.data.storing?.size) await Promise.allSettled([...client.data.storing]);
      const ended = await this.callCopilotService.endSession(session);
      // The call's parts joined into one recording now, in the background, so the first play is instant.
      this.recordings.prepare(ended);
      client.emit('call:summary', {
        sessionId: ended._id.toString(),
        headline: ended.headline,
        outcome: ended.outcome,
        summaryPoints: ended.summaryPoints,
        customerNeeds: ended.customerNeeds,
        concernsRaised: ended.concernsRaised,
        summary: ended.summary,
        keyTakeaways: ended.keyTakeaways,
        followUpActions: ended.followUpActions,
      });

      // AI Sales Coach — fire-and-forget, deliberately not awaited before the
      // handler returns, so it can never add latency to the "End Call"
      // response above (matches CallCopilotService.endSession's own
      // fire-and-forget Qdrant indexing). Emitted via the per-user room
      // (emitToUser), not `client`, since this resolves after the handler
      // returns and the originating socket may have moved on by then.
      const fullTranscript = ended.transcript.map((s) => s.text).filter(Boolean).join(' ');
      void this.callCopilotService
        .generateCoaching(ended, fullTranscript)
        .then((coached) => {
          // session.userId, not client.data.user — this resolves after the
          // handler returns, and the session document is the unambiguous
          // source of truth for who it belongs to either way.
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
    } catch (err) {
      this.logger.error(`call:end failed for session ${session._id}: ${(err as Error).message}`);
      client.emit('call:error', { message: 'Could not finalize the call summary, but your recording was saved.' });
    } finally {
      client.data.activeSession = undefined;
      client.data.starting = undefined;
    }
  }
}
