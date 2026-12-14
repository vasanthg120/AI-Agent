import { CallHandler, ExecutionContext, ForbiddenException, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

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
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest();
    const user = request.user as AdminJwtPayload | undefined;
    if (user?.isAdminAccount === true && user.role === 'support_admin' && !READ_ONLY_METHODS.has(String(request.method).toUpperCase())) {
      throw new ForbiddenException('Support Admin accounts have read-only access.');
    }
    return next.handle();
  }
}
