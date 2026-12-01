// What a browser reports about a chat reply's connection dropping. The server
// can't tell a lost network from a closed tab by itself; a page that is still
// open can.
//
// The body carries no organization, user or execution id and no message text:
// ValidationPipe rejects anything else. Identity comes from the verified token,
// the conversation must be the caller's own in that organization, and the
// execution is looked up from the organization's own records.

import {
  Body,
  Controller,
  HttpCode,
  Injectable,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsMongoId, IsOptional } from 'class-validator';
import { Connection, mongo } from 'mongoose';
import { JwtPayload } from '../../auth/jwt-payload.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RequireSessionAuthGuard } from '../../common/guards/require-session-auth.guard';
import { PermissionExempt } from '../../common/permissions/permission.decorator';
import { reportFailure } from '../ingest/failure-reporter';
import { monitoringEnabled } from '../monitoring.constants';

/** socket.io-client's own disconnect reasons. */
export const DISCONNECT_REASONS = [
  'ping timeout',
  'transport close',
  'transport error',
  'io server disconnect',
  'io client disconnect',
] as const;
export type DisconnectReason = (typeof DISCONNECT_REASONS)[number];

export class StreamDisconnectDto {
  @IsIn(DISCONNECT_REASONS as unknown as string[])
  reason: DisconnectReason;

  /** Absent for a first message, before the browser has learned the id. */
  @IsOptional()
  @IsMongoId()
  conversationId?: string;

  @IsOptional()
  @IsBoolean()
  online?: boolean;
}

export type StreamDropKind = 'client_disconnect' | 'network_interruption' | 'connection_lost' | 'server_disconnect';

const MESSAGES: Record<Exclude<StreamDropKind, 'client_disconnect'>, string> = {
  network_interruption: 'The browser lost its network connection while a reply was streaming.',
  connection_lost:
    'The connection closed while a reply was streaming. Whether the network or the server closed it can’t be told from the browser.',
  server_disconnect: 'The server closed the connection while a reply was streaming.',
};

export function classifyDisconnect(reason: DisconnectReason, online?: boolean): StreamDropKind {
  if (reason === 'io client disconnect') return 'client_disconnect';
  if (reason === 'io server disconnect') return 'server_disconnect';
  if (reason === 'transport close' && online !== false) return 'connection_lost';
  return 'network_interruption';
}

const PER_USER_PER_MINUTE = 10;
const MAX_TRACKED_USERS = 5000;
// A reply in flight can have started this long ago.
const REPLY_WINDOW_MS = 30 * 60_000;

@Injectable()
export class StreamTelemetryService {
  private readonly used = new Map<string, { minute: number; count: number }>();

  constructor(@InjectConnection() private readonly connection: Connection) {}

  /** A second limit beside the per-address one, so one account can't spread reports across addresses. */
  private allowed(userId: string, now: number): boolean {
    const minute = Math.floor(now / 60_000);
    const entry = this.used.get(userId);
    if (!entry || entry.minute !== minute) {
      this.used.delete(userId);
      this.used.set(userId, { minute, count: 1 });
      if (this.used.size > MAX_TRACKED_USERS) this.used.delete(this.used.keys().next().value!);
      return true;
    }
    entry.count++;
    return entry.count <= PER_USER_PER_MINUTE;
  }

  async disconnect(user: JwtPayload, body: StreamDisconnectDto): Promise<{ accepted: boolean }> {
    if (!monitoringEnabled() || !user.organizationId) return { accepted: false };
    const now = Date.now();
    if (!this.allowed(user.sub, now)) return { accepted: false };
    if (body.conversationId) {
      const own = await this.connection.db!.collection('conversations').findOne(
        { _id: new mongo.ObjectId(body.conversationId), userId: user.sub, organizationId: user.organizationId },
        { projection: { _id: 1 } },
      );
      if (!own) throw new NotFoundException('Conversation not found');
    }
    const kind = classifyDisconnect(body.reason, body.online);
    // The app closing its own connection (signing out, say) isn't a failure.
    if (kind === 'client_disconnect') return { accepted: false };
    reportFailure(new Error(MESSAGES[kind]), {
      source: 'client_stream',
      category: 'streaming',
      forceCategory: true,
      errorCode: kind,
      organizationId: user.organizationId,
      userId: user.sub,
      conversationId: body.conversationId,
      since: new Date(now - REPLY_WINDOW_MS),
      // One drop, however many times it is sent.
      eventId: `client:${body.conversationId ?? user.sub}:${kind}:${Math.floor(now / 60_000)}`,
    });
    return { accepted: true };
  }
}

@UseGuards(JwtAuthGuard, RequireSessionAuthGuard)
@PermissionExempt('personal')
@Controller('agent-monitoring/telemetry')
export class StreamTelemetryController {
  constructor(private readonly telemetry: StreamTelemetryService) {}

  @Post('stream-disconnect')
  @HttpCode(202)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  disconnect(@CurrentUser() user: JwtPayload, @Body() body: StreamDisconnectDto) {
    return this.telemetry.disconnect(user, body);
  }
}
