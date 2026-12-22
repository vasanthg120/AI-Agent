import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AdminAuthService } from './admin-auth.service';
import { AdminLoginDto } from './dto/admin-login.dto';
import { AdminJwtPayload } from './admin-jwt-payload.interface';
import { PermissionExempt } from '../common/permissions/permission.decorator';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { AdminPanelOnly } from '../common/guards/admin-panel-only.decorator';
import { CurrentAdmin } from '../common/decorators/current-admin.decorator';
import { AdminSelfService } from '../partner-admin/support-admin-readonly.interceptor';

// Same limit as the customer sign-in (AuthController's AUTH_THROTTLE): this
// account can reach every tenant, so it gets no looser a limit than they do.
const ADMIN_AUTH_THROTTLE = { default: { limit: 5, ttl: 60_000 } };

// Mounted separately from AuthController (customer login/register/2FA/OAuth)
// — no shared route prefix, no shared logic. Sign-in is the entire surface a
// non-admin credential can reach; everything else under /auth/admin/* is
// gated by AdminJwtAuthGuard (see admin-accounts.controller.ts).
@PermissionExempt('public')
@AdminPanelOnly()
@Controller('auth/admin')
export class AdminAuthController {
  constructor(private adminAuthService: AdminAuthService) {}

  @Throttle(ADMIN_AUTH_THROTTLE)
  @Post('login')
  login(@Body() dto: AdminLoginDto) {
    return this.adminAuthService.login(dto.email, dto.password);
  }

  // Signs this admin out of every device (every token issued so far stops
  // working). Allowed for a read-only Support Admin too: it only ends their own sessions.
  @UseGuards(AdminJwtAuthGuard)
  @AdminSelfService()
  @HttpCode(204)
  @Post('logout')
  async logout(@CurrentAdmin() admin: AdminJwtPayload): Promise<void> {
    await this.adminAuthService.revokeAllTokens(admin.sub);
  }
}
