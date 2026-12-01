import { createHmac } from 'crypto';
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { JwtPayload } from '../../auth/jwt-payload.interface';

// The second credential reserve-execution needs, on top of the service token.
// It is signed with a key no user token is signed with, so nothing the login
// flows issue can ever pass here, and it names the one operation it authorizes:
// this organization, user, reservation, cost limit and models, for a minute.
//
// python-agent/app/service_token.py mints it. The header, issuer, audience, key
// label and claim names must match there.
export const INTERNAL_EXECUTION_HEADER = 'x-haive-internal-execution';
export const INTERNAL_EXECUTION_ISSUER = 'haive-python-agent';
export const INTERNAL_EXECUTION_AUDIENCE = 'haive-backend:reserve-execution';
const KEY_LABEL = 'haive/internal/execution-budget/v1';
const MAX_LIFETIME_SECONDS = 120;
const CLOCK_TOLERANCE_SECONDS = 30;
const MIN_SECRET_LENGTH = 32;

/** INTERNAL_EXECUTION_SECRET when set (both services need the same value), else a
 * key derived from JWT_SECRET. null — refuse everything — when the configured
 * secret is too short or there is nothing to derive from. */
export function internalExecutionKey(jwtSecret: string | undefined, dedicatedSecret: string | undefined): Buffer | null {
  if (dedicatedSecret) {
    return dedicatedSecret.length >= MIN_SECRET_LENGTH ? Buffer.from(dedicatedSecret, 'utf8') : null;
  }
  return jwtSecret ? createHmac('sha256', jwtSecret).update(KEY_LABEL).digest() : null;
}

@Injectable()
export class InternalExecutionGuard implements CanActivate {
  private readonly logger = new Logger(InternalExecutionGuard.name);
  private readonly jwt = new JwtService();

  constructor(private config: ConfigService) {}

  // Runs before the ValidationPipe, so the body is still untrusted input here.
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user as JwtPayload | undefined;
    const token = request.headers?.[INTERNAL_EXECUTION_HEADER];
    if (typeof token !== 'string' || !token) return this.refuse('no internal token', user);

    const key = internalExecutionKey(this.config.get<string>('jwt.secret'), process.env.INTERNAL_EXECUTION_SECRET);
    if (!key) return this.refuse('no usable internal key is configured', user);

    let claims: Record<string, unknown>;
    try {
      claims = this.jwt.verify(token, {
        secret: key,
        algorithms: ['HS256'],
        issuer: INTERNAL_EXECUTION_ISSUER,
        audience: INTERNAL_EXECUTION_AUDIENCE,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
    } catch {
      return this.refuse('invalid or expired internal token', user);
    }

    const { iat, exp } = claims;
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > MAX_LIFETIME_SECONDS) {
      return this.refuse('internal token without a short lifetime', user);
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const bound =
      !!user &&
      claims.sub === user.sub &&
      claims.organizationId === user.organizationId &&
      typeof claims.requestId === 'string' &&
      claims.requestId === body.requestId &&
      typeof claims.maxProviderCostUsd === 'number' &&
      claims.maxProviderCostUsd === body.maxProviderCostUsd &&
      Array.isArray(claims.models) &&
      JSON.stringify(claims.models) === JSON.stringify(body.models);
    if (!bound) return this.refuse('internal token is for a different request', user);
    return true;
  }

  private refuse(why: string, user: JwtPayload | undefined): never {
    this.logger.warn(`Refused reserve-execution: ${why} (organization ${user?.organizationId}, user ${user?.sub})`);
    throw new ForbiddenException('This billing operation is internal to Haive.');
  }
}
