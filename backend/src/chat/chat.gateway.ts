import { BadRequestException, HttpException, Logger } from '@nestjs/common';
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
import { reportFailure } from '../agent-monitoring/ingest/failure-reporter';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { AI_ROLE_UNAVAILABLE_MESSAGE, UsersService } from '../users/users.service';
import { ChatService } from './chat.service';
import { safeRequestId } from './stream-events';

/** A turn this socket started and that is still running (Phase 8.3). Recorded
 * from python-agent's own request_started frame, never from the browser. */
interface ActiveTurn {
  conversationId: string;
  userId: string;
  organizationId?: string;
}
import { ChatContextService, cleanPageContext } from './chat-context.service';

interface AuthedSocket extends Socket {
  data: { user?: JwtPayload; token?: string; activeTurns?: Map<string, ActiveTurn> };
}

function activeTurns(client: AuthedSocket): Map<string, ActiveTurn> {
  client.data.activeTurns ??= new Map();
  return client.data.activeTurns;
}

@WebSocketGateway({ namespace: '/chat', cors: { origin: true, credentials: true } })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ChatGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private chatService: ChatService,
    private jwtService: JwtService,
    private usersService: UsersService,
    private pageContexts: ChatContextService,
  ) {}

  async handleConnection(client: AuthedSocket) {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (client.handshake.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

    try {
      const payload = this.jwtService.verify<JwtPayload>(token);
      // Sockets bypass Passport/JwtStrategy entirely (this is a manual
      // jwtService.verify, not the HTTP guard chain), so the session-revoked
      // check has to be re-implemented here — mirrors JwtStrategy's own
      // "never trust the token alone" philosophy. A special-purpose token
      // (2FA challenge, OAuth state) has no jti and is rejected the same way
      // a revoked one is.
      if (payload.purpose) throw new Error('special-purpose token');
      if (!(await this.usersService.resolveSession(payload))) throw new Error('inactive user or revoked session');
      client.data.user = payload;
      client.data.token = token;
      // Per-user room (Socket.IO auto-creates it on first join) — lets
      // emitToUser() below push to every tab/device a user has open,
      // without either side tracking socket ids itself. Per-session room
      // additionally lets SessionsService.revoke() disconnect exactly the
      // socket(s) for one revoked session without touching the user's other
      // open tabs/devices. Per-org room lets emitToOrg() below reach every
      // member of an organization currently connected (e.g. anyone with the
      // Customers page open), without looking up user ids first.
      client.join(payload.sub);
      client.join(`session:${payload.jti}`);
      client.join(`org:${payload.organizationId}`);
    } catch {
      this.logger.warn(`Rejected unauthenticated socket ${client.id}`);
      client.emit('error', { message: 'Unauthorized' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: AuthedSocket) {
    this.logger.debug(`Socket disconnected: ${client.id}`);
  }

  /** Pushes an event to every socket a user currently has open (their
   * per-user room, joined in handleConnection). A no-op if they're not
   * connected right now — used by NotificationsService for live push;
   * REST (GET /notifications) is still the source of truth for anyone who
   * missed the live event. */
  emitToUser(userId: string, event: string, payload: unknown) {
    this.server.to(userId).emit(event, payload);
  }

  /** Pushes an event to every member of an organization currently connected
   * (their per-org room, joined in handleConnection) — for data that isn't
   * about one specific user, e.g. SquarePaymentMatchingService pushing a
   * Gateway Payment update so an open Customers page can refresh itself
   * without a manual reload. A no-op if nobody from that org is connected
   * right now; the REST endpoint (GET /customers) stays the source of
   * truth regardless, same resilience rule emitToUser's own comment states. */
  emitToOrg(organizationId: string, event: string, payload: unknown) {
    this.server.to(`org:${organizationId}`).emit(event, payload);
  }

  /** Used by SessionsService when a session is revoked — emits a
   * 'session-revoked' event first (so an open tab on that device can show
   * "you were signed out" before losing its connection), then force-
   * disconnects exactly that session's socket(s), leaving every other
   * session's connections untouched. HTTP access is already cut off on the
   * next request via JwtStrategy regardless of whether this fires — this
   * only closes the gap for an already-open, unused-since socket. */
  disconnectSession(jti: string) {
    const room = `session:${jti}`;
    this.server.to(room).emit('session-revoked');
    this.server.in(room).disconnectSockets(true);
  }

  @SubscribeMessage('message')
  async onMessage(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { message: string; conversationId?: string; agentId?: string; attachmentIds?: string[]; context?: unknown; voice?: unknown },
  ) {
    const user = client.data.user;
    const token = client.data.token;
    if (!user || !token) {
      client.emit('error', { message: 'Unauthorized' });
      return;
    }

    // agent_user accounts only ever see one agent in the mention list anyway
    // — default new conversations to it so they don't need to @mention.
    // roles?. guards a token with no roles claim at all (e.g. one minted
    // directly with a shared secret rather than through /auth/login) — this
    // threw uncaught and silently killed the whole handler before it ever
    // emitted 'typing', with no visible error anywhere.
    const agentId = body.agentId ?? (user.roles?.includes('agent_user') ? user.assignedAgentId : undefined);

    // Sockets skip the HTTP checks, so the person's access is read again here, live:
    // someone given their own permissions needs to be allowed to chat, and a team
    // member whose AI role is gone has no agent to talk to.
    const access = await this.usersService.socketAccess(user, 'ai_agent', 'create');
    if (access.refusal) {
      client.emit('error', { message: access.refusal });
      return;
    }
    if (access.user && (await this.usersService.aiRoleUnavailable(access.user))) {
      client.emit('error', { message: AI_ROLE_UNAVAILABLE_MESSAGE });
      return;
    }

    // Reassigned the instant the real id is known (see onConversationId
    // below) — a brand-new conversation has no id yet when this handler
    // starts, but every event emitted from here on (including a 'cancel'
    // the client might send mid-stream) needs the real one, not undefined.
    let conversationId = body.conversationId;

    // Sockets skip the HTTP ValidationPipe, so the ids are checked here: a
    // short list of strings (ChatAttachmentsService.attach verifies ownership).
    const attachmentIds =
      Array.isArray(body.attachmentIds) && body.attachmentIds.every((id) => typeof id === 'string') ? body.attachmentIds.slice(0, 10) : undefined;

    const turnStartedAt = new Date();
    // This turn's server-generated id, once python-agent names it (Phase 8.3).
    let requestId: string | undefined;
    client.emit('typing', { typing: true });
    // What they have open (a call, a finding, a deal): described from records they may see, or nothing.
    const pageContext = await this.pageContexts.describe(user, cleanPageContext(body.context));
    // Wrapped end-to-end: an unhandled rejection anywhere in this call
    // (Mongoose validation, python-agent unreachable, anything) used to die
    // silently — the client would see 'typing: true' and then nothing ever
    // again, no error, no timeout, just permanent silence. Found via a real
    // cancellation test that happened to produce an empty final reply,
    // which failed the conversation schema's `content: { required: true }`
    // string validator (Mongoose treats '' as not satisfying `required` for
    // strings) inside ChatService.finishTurn — but the fix here is general:
    // no future bug of this shape should ever go this quiet again.
    try {
      const result = await this.chatService.sendMessageStreaming(
        user.sub,
        user.organizationId,
        token,
        body.message,
        body.conversationId,
        (event) => {
          if (event.type === 'request_started') {
            // Only the first one counts, and only once the conversation is
            // known (it always is by now: python-agent is called after it).
            if (requestId || !event.request_id || !conversationId) return;
            requestId = event.request_id;
            activeTurns(client).set(requestId, { conversationId, userId: user.sub, organizationId: user.organizationId });
            client.emit('requestStarted', { conversationId, requestId });
          } else if (event.type === 'delta') {
            client.emit('chunk', { conversationId, delta: event.text });
          } else if (event.type === 'progress') {
            // agent_id is only present for a dynamic sub-agent's tool call.
            client.emit('progress', { conversationId, tool: event.tool, ...(event.agent_id && { agent_id: event.agent_id }) });
          } else if (event.type === 'reasoning') {
            client.emit('reasoning', { conversationId, text: event.text });
          } else if (event.type === 'plan') {
            client.emit('plan', { conversationId, agents: event.agents });
          } else if (event.type === 'agent_done') {
            client.emit('agentDone', { conversationId, agent: event.agent, ...(event.agent_id && { agent_id: event.agent_id }) });
          } else if (event.type === 'reflecting') {
            client.emit('reflecting', { conversationId, reason: event.reason });
          } else if (
            event.type === 'agent_created' ||
            event.type === 'agent_progress' ||
            event.type === 'validation' ||
            event.type === 'agent_collaboration' ||
            event.type === 'agent_stage' ||
            event.type === 'agent_verification' ||
            event.type === 'agent_budget' ||
            event.type === 'agent_catalog'
          ) {
            // Dynamic-agent lifecycle, one socket event for all of them. The
            // fields are already limited to safe ones by toStreamEvent.
            client.emit('agentActivity', { conversationId, ...event });
          } else if (event.type === 'agent_report') {
            // `agents` on the socket, as the frontend reads it.
            client.emit('agentActivity', { conversationId, type: event.type, agents: event.report });
          }
        },
        agentId,
        (resolvedId) => {
          conversationId = resolvedId;
          client.emit('conversationId', { conversationId: resolvedId });
        },
        attachmentIds,
        pageContext,
        // Spoken aloud (voice chat): only a literal true counts, sockets skip validation.
        body.voice === true,
      );
      client.emit('typing', { typing: false });
      client.emit('message', result);
    } catch (err) {
      // A refused request (an HTTP error below 500) isn't a failure of the service.
      if (!(err instanceof HttpException && err.getStatus() < 500)) {
        reportFailure(err, {
          source: 'chat_gateway',
          category: 'internal',
          organizationId: user.organizationId,
          userId: user.sub,
          conversationId,
          since: turnStartedAt,
        });
      }
      this.logger.error(`onMessage failed for conversation ${conversationId}: ${(err as Error).message}`);
      client.emit('typing', { typing: false });
      // A refused attachment (expired, too many, not the caller's) explains itself; anything else stays generic.
      const message = err instanceof BadRequestException ? err.message : 'Something went wrong generating that reply. Please try again.';
      client.emit('error', { message });
    } finally {
      // The turn has ended: its id can no longer be stopped from here.
      if (requestId) activeTurns(client).delete(requestId);
    }
  }

  /** Best-effort "stop generating" — see ChatService.cancelAgent. Purely
   * advisory from the client's point of view: the UI already stops
   * rendering further chunks locally the instant this is sent (see
   * chatService.ts's StreamController.stop), this just also asks
   * python-agent to actually halt token generation server-side. */
  //
  // Phase 8.3: with a requestId, only that turn is stopped. The id is taken
  // from the browser only as a name: it must be a turn this very socket
  // started and is still running, for this conversation, user and
  // organization (recorded from python-agent's request_started frame).
  // Anything else stops nothing — a bad id never widens into a
  // conversation-wide cancel. Without a requestId (an older page, or Stop
  // pressed before the id arrived) the original behaviour is unchanged.
  @SubscribeMessage('cancel')
  async onCancel(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { conversationId?: unknown; requestId?: unknown },
  ): Promise<{ cancelled: boolean }> {
    const token = client.data.token;
    const user = client.data.user;
    const conversationId = body?.conversationId;
    if (!token || !user || typeof conversationId !== 'string' || !conversationId) return { cancelled: false };

    if (body.requestId === undefined || body.requestId === null) {
      return { cancelled: await this.chatService.cancelAgent(conversationId, token) };
    }

    const requestId = safeRequestId(body.requestId);
    const turn = requestId ? client.data.activeTurns?.get(requestId) : undefined;
    if (
      !requestId ||
      !turn ||
      turn.conversationId !== conversationId ||
      turn.userId !== user.sub ||
      turn.organizationId !== user.organizationId
    ) {
      return { cancelled: false };
    }
    return { cancelled: await this.chatService.cancelAgent(conversationId, token, requestId) };
  }
}
