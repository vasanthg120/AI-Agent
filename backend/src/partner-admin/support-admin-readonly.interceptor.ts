import { CallHandler, ExecutionContext, ForbiddenException, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ADMIN_SELF_SERVICE_KEY = 'adminSelfService';

/** A write that only touches the signed-in admin's own sessions (signing out),
 * so a read-only Support Admin may make it. Nothing that changes platform data. */
export const AdminSelfService = () => SetMetadata(ADMIN_SELF_SERVICE_KEY, true);

/**
 * A Support Admin can look at everything the admin panel shows, and change
 * nothing: no partner or ownership changes, no branding, no pricing or billing
 * settings. Registered globally (it runs after every guard, so the admin is already
 * authenticated and request.user carries the role read from the database), which
 * keeps the rule in one place instead of on each of the many admin controllers.
 *
 * Customer requests never carry `isAdminAccount`, and unauthenticated requests
 * (admin sign-in) have no user — neither is affected.
 */
@Injectable()
export class SupportAdminReadOnlyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector = new Reflector()) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest();
    const user = request.user as AdminJwtPayload | undefined;
    const handler = typeof context.getHandler === 'function' ? context.getHandler() : undefined;
    const selfService = !!handler && this.reflector.get<boolean | undefined>(ADMIN_SELF_SERVICE_KEY, handler) === true;
    if (user?.isAdminAccount === true && user.role === 'support_admin' && !selfService && !READ_ONLY_METHODS.has(String(request.method).toUpperCase())) {
      throw new ForbiddenException('Support Admin accounts have read-only access.');
    }
    return next.handle();
  }
}
