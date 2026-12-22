import { CanActivate, ExecutionContext, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { ADMIN_PANEL_ONLY_KEY } from '../../common/guards/admin-panel-only.decorator';
import { CustomDomainService } from './custom-domain.service';

/** Whether a route is HaiVE's admin panel's: behind the admin login, or marked @AdminPanelOnly(). */
// eslint-disable-next-line @typescript-eslint/ban-types
export function isAdminPanelRoute(reflector: Reflector, handler: Function, cls: Function): boolean {
  if (reflector.getAllAndOverride<boolean | undefined>(ADMIN_PANEL_ONLY_KEY, [handler, cls])) return true;
  return [cls, handler].some((target) => (reflector.get<unknown[] | undefined>(GUARDS_METADATA, target) ?? []).includes(AdminJwtAuthGuard));
}

/** Every hostname a request says it came through or from. */
function requestHosts(req: Request): string[] {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value : (value ?? '').split(',')).map((v) => v.trim()).filter(Boolean);
  return [...first(req.headers.host), ...first(req.headers['x-forwarded-host']), ...first(req.headers.origin), ...first(req.headers.referer).slice(0, 1)];
}

/**
 * HaiVE's admin panel doesn't exist on an organization's or a partner's domain, and
 * the server says so itself: its APIs, signing in included, answer 404 to a request
 * that came through a customer's domain or from a page on one.
 *
 * This is an extra layer, not the access control. Outside a browser a caller can send
 * any Host and Origin, and what protects these APIs is still AdminJwtAuthGuard (an
 * admin account, re-read on every request) with the role checks after it. What this
 * stops is the panel being used, or an admin's password being typed, on a domain
 * HaiVE doesn't control.
 */
@Injectable()
export class AdminHostGuard implements CanActivate {
  private readonly logger = new Logger(AdminHostGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly domains: CustomDomainService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http' || !isAdminPanelRoute(this.reflector, context.getHandler(), context.getClass())) return true;
    const req = context.switchToHttp().getRequest<Request>();
    for (const host of requestHosts(req)) {
      if (await this.domains.isCustomerDomain(host)) {
        this.logger.warn(`Admin API refused on a customer domain: ${req.method} ${req.path}`);
        throw new NotFoundException();
      }
    }
    return true;
  }
}
