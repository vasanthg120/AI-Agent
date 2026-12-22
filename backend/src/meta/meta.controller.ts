import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Logger,
  Param,
  Post,
  Put,
  Query,
  RawBodyRequest,
  Redirect,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { AdminJwtPayload } from '../auth/admin-jwt-payload.interface';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentAdmin } from '../common/decorators/current-admin.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Permission, PermissionExempt } from '../common/permissions/permission.decorator';
import { SuperAdminGuard } from '../partner-admin/super-admin.guard';
import { CreateTemplateDto, MetaSignedRequestDto, SaveMetaConfigDto, SelectMetaAssetsDto, SendWhatsappDto, SetMetaEnabledDto, SignupCompleteDto } from './dto/meta.dto';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { resolveFrontendUrl } from './meta-frontend-url';
import { MetaPlatformCallbacksService } from './meta-platform-callbacks.service';
import { MetaWebhookService } from './meta-webhook.service';
import { MetaWhatsappService } from './meta-whatsapp.service';

// ---------------------------------------------------------------------------------------------------------------------
// Admin: Super Admin only. AdminJwtAuthGuard authenticates the admin account and re-reads its role on every request;
// SuperAdminGuard then rejects Support Admins. Secrets are only ever returned masked.
// ---------------------------------------------------------------------------------------------------------------------
@UseGuards(AdminJwtAuthGuard, SuperAdminGuard)
@PermissionExempt('platform')
@Controller('meta/admin')
export class MetaAdminController {
  constructor(private metaConfig: MetaConfigService) {}

  @Get('products')
  list() {
    return this.metaConfig.listAdminViews();
  }

  @Get('dashboard')
  dashboard() {
    return this.metaConfig.dashboard();
  }

  @Get('products/:product')
  get(@Param('product') product: string) {
    return this.metaConfig.getAdminView(product);
  }

  @Put('products/:product')
  save(@Param('product') product: string, @Body() dto: SaveMetaConfigDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.metaConfig.save(product, dto, admin?.sub);
  }

  @Post('products/:product/enabled')
  setEnabled(@Param('product') product: string, @Body() dto: SetMetaEnabledDto, @CurrentAdmin() admin: AdminJwtPayload) {
    return this.metaConfig.setEnabled(product, dto.enabled, admin?.sub);
  }

  @Post('products/:product/verify')
  verify(@Param('product') product: string) {
    return this.metaConfig.verifyCredentials(product);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Customer: the organization always comes from the authenticated session, never from the request.
// ---------------------------------------------------------------------------------------------------------------------
@Permission('integrations')
@Controller('meta')
export class MetaController {
  private readonly logger = new Logger(MetaController.name);

  constructor(
    private connections: MetaConnectionsService,
    private whatsapp: MetaWhatsappService,
    private config: ConfigService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @Get('connections')
  list(@CurrentUser() user: JwtPayload) {
    return this.connections.listForOrganization(user.organizationId);
  }

  // Returns the Meta authorization URL for the SPA to navigate to, after saving a single-use state for this user/org.
  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Get('connect/:product')
  async connect(@CurrentUser() user: JwtPayload, @Param('product') product: string) {
    return { url: await this.connections.buildAuthorizeUrl(user.sub, user.organizationId, product) };
  }

  // Browser redirect from Meta (no Authorization header): the single-use state is what authenticates it.
  @Get('callback')
  @Redirect()
  @PermissionExempt('public')
  async callback(
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') error?: string,
  ) {
    // The validated app URL — CORS_ORIGIN can list several origins and is not a redirect target.
    const frontendUrl = resolveFrontendUrl(
      this.config.get<string>('mail.appUrl'),
      this.config.get<string>('corsOrigin'),
      this.config.get<string>('nodeEnv'),
    );
    const to = (query: string) => ({ url: `${frontendUrl}/settings/integrations?${query}`, statusCode: 302 });
    if (error || !code || !state) {
      this.logger.warn(`Meta callback missing params (error=${error ? String(error).slice(0, 40) : 'none'})`);
      return to(`meta=${error === 'access_denied' ? 'denied' : 'error'}`);
    }
    try {
      const { productKey } = await this.connections.handleCallback(code, state);
      return to(`meta=connected&product=${encodeURIComponent(productKey)}`);
    } catch (err) {
      // Never log a raw response: it can echo request parameters.
      this.logger.error(`Meta callback failed: ${(err as Error).message.slice(0, 200)}`);
      return to('meta=error');
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get('connections/:product/assets')
  assets(@CurrentUser() user: JwtPayload, @Param('product') product: string) {
    return this.connections.listAssets(user.organizationId, product);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('connections/:product/assets')
  selectAssets(@CurrentUser() user: JwtPayload, @Param('product') product: string, @Body() dto: SelectMetaAssetsDto) {
    return this.connections.selectAssets(user.organizationId, user.sub, product, dto.assetIds);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('connections/:product/disconnect')
  @HttpCode(200)
  disconnect(@CurrentUser() user: JwtPayload, @Param('product') product: string) {
    return this.connections.disconnect(user.organizationId, user.sub, product);
  }

  // WhatsApp Embedded Signup (Facebook JS SDK). `signup/config` hands the SPA what the SDK needs plus a single-use state;
  // `signup/complete` receives the SDK's code and session ids, which the server verifies before trusting anything.
  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Get('whatsapp/signup/config')
  signupConfig(@CurrentUser() user: JwtPayload) {
    return this.connections.buildSignupConfig(user.sub, user.organizationId);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('whatsapp/signup/complete')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  signupComplete(@CurrentUser() user: JwtPayload, @Body() dto: SignupCompleteDto) {
    return this.connections.completeEmbeddedSignup(user.sub, user.organizationId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('whatsapp/send')
  @HttpCode(200)
  send(@CurrentUser() user: JwtPayload, @Body() dto: SendWhatsappDto) {
    return this.whatsapp.send(user.organizationId, {
      phoneNumberId: dto.phoneNumberId,
      to: dto.to,
      text: dto.text,
      template: dto.template,
      media: dto.media,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Get('whatsapp/numbers')
  numbers(@CurrentUser() user: JwtPayload) {
    return this.whatsapp.listNumbers(user.organizationId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('whatsapp/templates')
  templates(@CurrentUser() user: JwtPayload, @Query('phoneNumberId') phoneNumberId?: string) {
    return this.whatsapp.listTemplates(user.organizationId, phoneNumberId);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('whatsapp/templates')
  @HttpCode(200)
  createTemplate(@CurrentUser() user: JwtPayload, @Body() dto: CreateTemplateDto) {
    return this.whatsapp.createTemplate(user.organizationId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Permission('integrations', 'manage')
  @Post('whatsapp/numbers/:phoneNumberId/register')
  @HttpCode(200)
  register(@CurrentUser() user: JwtPayload, @Param('phoneNumberId') phoneNumberId: string) {
    return this.whatsapp.registerNumber(user.organizationId, phoneNumberId);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Webhooks: public by necessity. GET proves ownership with the verify token; POST is accepted only with a valid
// X-Hub-Signature-256 over the raw body (requires NestFactory rawBody: true, already set in main.ts).
// ---------------------------------------------------------------------------------------------------------------------
@PermissionExempt('public')
@Controller('meta/webhooks')
export class MetaWebhookController {
  constructor(private webhooks: MetaWebhookService) {}

  @Get()
  verify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ) {
    return this.webhooks.verifyHandshake(mode, token, challenge);
  }

  // Meta delivers in bursts; the signature check is the real gate, so this limit is far above the global default.
  @Throttle({ default: { limit: 1200, ttl: 60_000 } })
  @Post()
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('x-hub-signature-256') signature?: string) {
    await this.webhooks.ingest(req.rawBody, signature);
    return { received: true };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Meta's mandatory app callbacks. Public by necessity: authenticity comes only from the signed_request, which is verified
// against the saved App Secrets. The organization is never read from the request.
// ---------------------------------------------------------------------------------------------------------------------
@PermissionExempt('public')
@Controller('meta')
export class MetaPlatformCallbacksController {
  constructor(private callbacks: MetaPlatformCallbacksService) {}

  @Post('deauthorize')
  @HttpCode(200)
  deauthorize(@Body() dto: MetaSignedRequestDto) {
    return this.callbacks.deauthorize(dto.signed_request);
  }

  @Post('data-deletion')
  @HttpCode(200)
  dataDeletion(@Body() dto: MetaSignedRequestDto) {
    return this.callbacks.requestDeletion(dto.signed_request);
  }

  @Get('data-deletion/status')
  deletionStatus(@Query('code') code?: string) {
    return this.callbacks.deletionStatus(code);
  }
}
