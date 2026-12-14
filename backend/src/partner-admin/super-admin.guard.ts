import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';

/**
 * Only a Super Admin passes. Placed after AdminJwtAuthGuard (which authenticates the
 * admin and re-reads their role from the database on every request), on every route
 * that changes something: partner records, ownership, branding, domains, pricing.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const admin = context.switchToHttp().getRequest().user as AdminJwtPayload | undefined;
    if (!admin?.isAdminAccount || admin.role !== 'super_admin') {
      throw new ForbiddenException('This action needs a Super Admin account.');
    }
    return true;
  }
}
