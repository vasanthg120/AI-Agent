import { CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { governanceEnabled } from './governance.constants';

/** With the platform switch off the feature isn't there at all. */
@Injectable()
export class GovernanceEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!governanceEnabled()) throw new NotFoundException('Agent governance isn’t enabled.');
    return true;
  }
}

/** A person's own signed-in session: not an API token, and not the agent
 * service's token, which must never be able to approve or configure anything. */
@Injectable()
export class PersonSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest().user as JwtPayload | undefined;
    if (user?.authMethod !== 'session') throw new ForbiddenException('This needs your own signed-in session.');
    return true;
  }
}
