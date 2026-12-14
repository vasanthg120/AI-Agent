import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Branding, assets and custom domains are managed centrally by HaiVE Super Admin
 * (the partner-admin module). This guard sits on every customer-facing route that
 * changes them, so hiding the buttons in the UI is not the only protection: the
 * server answers 403 whoever the customer is, an owner included.
 *
 * Rollback switch: BRANDING_CUSTOMER_EDITING=true restores the earlier
 * self-service behaviour for the whole deployment, no code change needed.
 */
@Injectable()
export class CustomerBrandingEditGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(_context: ExecutionContext): boolean {
    if (this.config.get<boolean>('branding.customerEditingEnabled') === true) return true;
    throw new ForbiddenException('Your branding is managed by your platform administrator.');
  }
}
