import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ServiceAuthGuard } from '../billing/guards/service-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Permission, PermissionExempt } from '../common/permissions/permission.decorator';
import { AgentMarkHandledDto, AgentWhatsappSendDto, ChannelMessageDto, CommentReplyDto, PublishDto } from './dto/meta.dto';
import { MetaCapabilitiesService } from './meta-capabilities.service';
import { MetaWhatsappService } from './meta-whatsapp.service';

// The organization always comes from the authenticated session. Reads need the integrations module; anything that writes
// to Meta (publish, reply, send) additionally needs `manage`.
@UseGuards(JwtAuthGuard)
@Permission('integrations')
@Controller('meta')
export class MetaCapabilitiesController {
  constructor(private caps: MetaCapabilitiesService) {}

  // ---- Facebook Pages
  @Get('pages/:pageId')
  page(@CurrentUser() u: JwtPayload, @Param('pageId') id: string) { return this.caps.pageInfo(u.organizationId, id); }

  @Get('pages/:pageId/feed')
  feed(@CurrentUser() u: JwtPayload, @Param('pageId') id: string, @Query('limit') limit?: string, @Query('after') after?: string) { return this.caps.pageFeed(u.organizationId, id, Number(limit) || 10, after); }

  @Get('pages/:pageId/posts/:postId/comments')
  comments(@CurrentUser() u: JwtPayload, @Param('pageId') id: string, @Param('postId') post: string) { return this.caps.pageComments(u.organizationId, id, post); }

  @Permission('integrations', 'manage') @Post('pages/comments/:commentId/reply') @HttpCode(200)
  replyComment(@CurrentUser() u: JwtPayload, @Param('commentId') c: string, @Body() dto: CommentReplyDto) { return this.caps.replyToComment(u.organizationId, dto.accountId, c, dto.message); }

  @Permission('integrations', 'manage') @Post('pages/posts') @HttpCode(200)
  publishPost(@CurrentUser() u: JwtPayload, @Body() dto: PublishDto) { return this.caps.publishPost(u.organizationId, dto.accountId, dto.text ?? '', dto.link); }

  // ---- Messenger
  @Permission('integrations', 'manage') @Post('messenger/send') @HttpCode(200)
  sendMessenger(@CurrentUser() u: JwtPayload, @Body() dto: ChannelMessageDto) { return this.caps.sendMessenger(u.organizationId, dto.accountId, dto.recipientId, dto.text); }

  // ---- Instagram
  @Get('instagram/:igId')
  ig(@CurrentUser() u: JwtPayload, @Param('igId') id: string) { return this.caps.instagramInfo(u.organizationId, id); }

  @Get('instagram/:igId/media')
  igMedia(@CurrentUser() u: JwtPayload, @Param('igId') id: string) { return this.caps.instagramMedia(u.organizationId, id); }

  @Get('instagram/:igId/media/:mediaId/comments')
  igComments(@CurrentUser() u: JwtPayload, @Param('igId') id: string, @Param('mediaId') m: string) { return this.caps.instagramComments(u.organizationId, id, m); }

  @Get('instagram/:igId/insights')
  igInsights(@CurrentUser() u: JwtPayload, @Param('igId') id: string, @Query('metric') metric?: string, @Query('period') period?: string) { return this.caps.instagramInsights(u.organizationId, id, metric, period); }

  @Permission('integrations', 'manage') @Post('instagram/send') @HttpCode(200)
  sendIg(@CurrentUser() u: JwtPayload, @Body() dto: ChannelMessageDto) { return this.caps.sendInstagram(u.organizationId, dto.accountId, dto.recipientId, dto.text); }

  @Permission('integrations', 'manage') @Post('instagram/comments/:commentId/reply') @HttpCode(200)
  igReply(@CurrentUser() u: JwtPayload, @Param('commentId') c: string, @Body() dto: CommentReplyDto) { return this.caps.instagramReply(u.organizationId, dto.accountId, c, dto.message); }

  @Permission('integrations', 'manage') @Post('instagram/publish') @HttpCode(200)
  igPublish(@CurrentUser() u: JwtPayload, @Body() dto: PublishDto) { return this.caps.instagramPublish(u.organizationId, dto.accountId, dto.imageUrl ?? '', dto.text); }

  // ---- Threads
  @Get('threads/:id')
  threadsProfile(@CurrentUser() u: JwtPayload, @Param('id') id: string) { return this.caps.threadsProfile(u.organizationId, id); }

  @Get('threads/:id/insights')
  threadsInsights(@CurrentUser() u: JwtPayload, @Param('id') id: string, @Query('metric') metric?: string) { return this.caps.threadsInsights(u.organizationId, id, metric); }

  @Permission('integrations', 'manage') @Post('threads/publish') @HttpCode(200)
  threadsPublish(@CurrentUser() u: JwtPayload, @Body() dto: PublishDto) { return this.caps.threadsPublish(u.organizationId, dto.accountId, dto.text ?? '', dto.imageUrl); }

  // ---- Meta Ads (read-only)
  @Get('ads/:accountId/:level(campaigns|adsets|ads)')
  adsList(@CurrentUser() u: JwtPayload, @Param('accountId') a: string, @Param('level') level: 'campaigns' | 'adsets' | 'ads', @Query('after') after?: string) { return this.caps.adsList(u.organizationId, a, level, 50, after); }

  @Get('ads/:accountId/insights')
  adsInsights(@CurrentUser() u: JwtPayload, @Param('accountId') a: string, @Query('since') since?: string, @Query('until') until?: string, @Query('level') level?: 'campaign' | 'adset' | 'ad' | 'account', @Query('datePreset') datePreset?: string) {
    return this.caps.adsInsights(u.organizationId, a, { since, until, level, datePreset });
  }

  // ---- Lead Ads
  @Get('lead-ads/leads')
  leads(@CurrentUser() u: JwtPayload, @Query('status') status?: string) { return this.caps.listLeads(u.organizationId, { status }); }

  @Get('lead-ads/:pageId/forms')
  forms(@CurrentUser() u: JwtPayload, @Param('pageId') id: string) { return this.caps.leadForms(u.organizationId, id); }

  @Permission('integrations', 'manage') @Post('lead-ads/:pageId/forms/:formId/import') @HttpCode(200)
  importLeads(@CurrentUser() u: JwtPayload, @Param('pageId') id: string, @Param('formId') form: string) { return this.caps.leadsFromForm(u.organizationId, id, form); }

  // ---- Catalog
  @Get('catalog/:catalogId/products')
  products(@CurrentUser() u: JwtPayload, @Param('catalogId') id: string, @Query('after') after?: string) { return this.caps.catalogProducts(u.organizationId, id, 25, after); }

  @Get('catalog/:catalogId/products/:productId')
  product(@CurrentUser() u: JwtPayload, @Param('catalogId') id: string, @Param('productId') p: string) { return this.caps.catalogProduct(u.organizationId, id, p); }

  @Get('catalog/:catalogId/sync')
  syncStatus(@CurrentUser() u: JwtPayload, @Param('catalogId') id: string) { return this.caps.catalogSyncStatus(u.organizationId, id); }

  @Get('catalog/:catalogId/items')
  items(@CurrentUser() u: JwtPayload, @Param('catalogId') id: string) { return this.caps.catalogItems(u.organizationId, id); }

  @Permission('integrations', 'manage') @Post('catalog/:catalogId/sync') @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  sync(@CurrentUser() u: JwtPayload, @Param('catalogId') id: string) { return this.caps.syncCatalog(u.organizationId, id); }
}

/**
 * The only door the Python AI agent uses for Meta. ServiceAuthGuard accepts nothing but the agent's signed service token,
 * and the organization is read from that token — so the agent can only ever act through the organization it is running for.
 */
@UseGuards(JwtAuthGuard, ServiceAuthGuard)
@PermissionExempt('not_grantable')
@Controller('meta/agent')
export class MetaAgentController {
  constructor(private whatsapp: MetaWhatsappService) {}

  @Get('whatsapp/numbers')
  numbers(@CurrentUser() u: JwtPayload) { return this.whatsapp.listNumbers(u.organizationId); }

  @Post('whatsapp/send') @HttpCode(200)
  send(@CurrentUser() u: JwtPayload, @Body() dto: AgentWhatsappSendDto) { return this.whatsapp.send(u.organizationId, { to: dto.to, text: dto.text, phoneNumberId: dto.phoneNumberId }); }

  @Get('inbox')
  inbox(@CurrentUser() u: JwtPayload, @Query('channel') channel: 'whatsapp' | 'messenger' | 'instagram' = 'whatsapp', @Query('limit', new ParseIntPipe({ optional: true })) limit?: number) {
    return this.whatsapp.pendingInbound(u.organizationId, ['whatsapp', 'messenger', 'instagram'].includes(channel) ? channel : 'whatsapp', limit ?? 20);
  }

  @Post('inbox/handled') @HttpCode(200)
  handled(@CurrentUser() u: JwtPayload, @Body() dto: AgentMarkHandledDto) { return this.whatsapp.markHandled(u.organizationId, dto.ids); }
}
