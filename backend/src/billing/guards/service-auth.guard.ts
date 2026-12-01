import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { JwtPayload } from '../../auth/jwt-payload.interface';

// Stacked after JwtAuthGuard (it only reads request.user.authMethod) on the
// routes that move credit holds. Only python-agent's service token may call them:
// a signed-in person (any role) or an API token that could would be able to hold
// their organization's credits, or release a running turn so it is never charged.
// The backend's own features call ReservationService directly, not these routes.
@Injectable()
export class ServiceAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest().user as JwtPayload | undefined;
    if (user?.authMethod !== 'service') {
      throw new ForbiddenException('This billing operation is internal to Haive.');
    }
    return true;
  }
}
