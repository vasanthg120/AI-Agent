import { Body, Controller, Get, Logger, Param, Post, Query, Redirect, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Permission, PermissionExempt } from '../common/permissions/permission.decorator';
import { DisconnectZohoMailDto } from './dto/disconnect-zoho-mail.dto';
import { ZohoMailService } from './zoho-mail.service';

// Zoho Mail mailbox OAuth — same shape as outlook.controller.ts / gmail.controller.ts, at the /integrations/zoho/*
// paths. /integrations/zoho/status is already taken by the Zoho CRM credential status (IntegrationsController's
// `:provider/status`, used by the CRM cards), so this module's status lives at /integrations/zoho/mail/status instead
// of shadowing it.
@Permission('email')
@Controller('integrations/zoho')
export class ZohoMailController {
  private readonly logger = new Logger(ZohoMailController.name);

  constructor(
    private zohoMail: ZohoMailService,
    private config: ConfigService,
  ) {}

  // Read-only "is Zoho Mail available at all" — never the admin credentials.
  @UseGuards(JwtAuthGuard)
  @Get('app-status')
  async getAppStatus() {
    return { configured: await this.zohoMail.isAppAvailable() };
  }

  // Starts the individual user's OAuth: returns the Zoho authorize URL (the SPA navigates to it), after saving a
  // random single-use state tied to this user and organization.
  @UseGuards(JwtAuthGuard)
  @Get('connect')
  @Permission('email', 'manage')
  async connect(@CurrentUser() user: JwtPayload) {
    return { url: await this.zohoMail.buildAuthorizeUrl(user.sub, user.organizationId) };
  }

  // Called by Zoho (a browser redirect with no Authorization header): the single-use state is what authenticates it.
  @Get('callback')
  @Redirect()
  @PermissionExempt('public')
  async callback(
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') error?: string,
    @Query('accounts-server') accountsServer?: string,
  ) {
    const frontendUrl = this.config.get<string>('corsOrigin');
    if (error || !code || !state) {
      this.logger.warn(`Zoho Mail callback missing params (error=${error ? String(error).slice(0, 60) : 'none'})`);
      return { url: `${frontendUrl}/integrations?zoho=${error === 'access_denied' ? 'denied' : 'error'}`, statusCode: 302 };
    }
    try {
      await this.zohoMail.handleCallback(code, state, accountsServer);
      return { url: `${frontendUrl}/integrations?zoho=connected`, statusCode: 302 };
    } catch (err) {
      // Never log the raw response: it can echo request parameters.
      this.logger.error(`Zoho Mail callback failed: ${(err as Error).message}`);
      const message = (err as Error).message ?? '';
      const reason = /already connected/i.test(message) ? 'duplicate' : 'error';
      return { url: `${frontendUrl}/integrations?zoho=${reason}`, statusCode: 302 };
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get('mail/status')
  getStatus(@CurrentUser() user: JwtPayload) {
    return this.zohoMail.getStatus(user.sub);
  }

  @UseGuards(JwtAuthGuard)
  @Get('accounts')
  listAccounts(@CurrentUser() user: JwtPayload) {
    return this.zohoMail.listAccounts(user.sub);
  }

  @UseGuards(JwtAuthGuard)
  @Post('accounts/:email/activate')
  @Permission('email', 'manage')
  setActive(@CurrentUser() user: JwtPayload, @Param('email') email: string) {
    return this.zohoMail.setActive(user.sub, decodeURIComponent(email));
  }

  // Scoped to the caller's own connections (userId from the JWT, never from the body).
  @UseGuards(JwtAuthGuard)
  @Post('disconnect')
  @Permission('email', 'manage')
  disconnect(@CurrentUser() user: JwtPayload, @Body() dto: DisconnectZohoMailDto) {
    return this.zohoMail.disconnect(user.sub, user.organizationId, dto?.email?.trim().toLowerCase());
  }
}
