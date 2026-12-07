import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ChatExecutionHistoryService } from './chat-execution-history.service';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ChatService } from './chat.service';
import { RenameConversationDto } from './dto/rename-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { SetConversationFlagDto } from './dto/set-conversation-flag.dto';
import { Permission } from '../common/permissions/permission.decorator';
import { AI_ROLE_UNAVAILABLE_MESSAGE, UsersService } from '../users/users.service';

// Tighter than the app-wide default (see ThrottlerModule.forRoot in
// app.module.ts) — every message here is a real, billed LLM call
// (chat.service.ts -> python-agent), so this route's ceiling is its own
// direct spend control, not just abuse prevention.
const CHAT_THROTTLE = { default: { limit: 20, ttl: 60_000 } };

@UseGuards(JwtAuthGuard)
@Permission('ai_agent')
@Controller('chat')
export class ChatController {
  constructor(
    private chatService: ChatService,
    private usersService: UsersService,
    private executionHistory: ChatExecutionHistoryService,
  ) {}

  @Get('agents')
  listAgents(@CurrentUser() user: JwtPayload) {
    return this.chatService.listAgents(user);
  }

  @Get('conversations')
  listConversations(@CurrentUser() user: JwtPayload) {
    return this.chatService.listConversations(user.sub);
  }

  @Get('conversations/:id')
  getConversation(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.chatService.getConversation(user.sub, id);
  }

  // Read-only agent hierarchy of this conversation's delegated replies, so the
  // panel survives a reload. Owner and organization come from the token only.
  @Get('conversations/:id/executions')
  getExecutionHistory(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    const parsed = limit === undefined ? undefined : Number(limit);
    return this.executionHistory.list(user, id, parsed, before);
  }

  @Patch('conversations/:id')
  @Permission('ai_agent', 'view')
  async renameConversation(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: RenameConversationDto) {
    await this.chatService.renameConversation(user.sub, id, dto.title);
    return { status: 'ok' };
  }

  @Patch('conversations/:id/flag')
  @Permission('ai_agent', 'view')
  async setConversationFlag(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: SetConversationFlagDto) {
    await this.chatService.setConversationFlag(user.sub, id, dto.flag, dto.value);
    return { status: 'ok' };
  }

  @Delete('conversations/:id')
  async deleteConversation(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    await this.chatService.deleteConversation(user.sub, id);
    return { status: 'ok' };
  }

  @Post('messages')
  @Throttle(CHAT_THROTTLE)
  async sendMessage(@CurrentUser() user: JwtPayload, @Req() req: Request, @Body() dto: SendMessageDto) {
    this.assertAiAccessAllowed(user);
    const bearerToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    // agent_user accounts exist to BE one specific persona (their
    // assignedAgentId) — listAgents() already only ever shows them that one
    // option, but that's a UI convenience, not enforcement (see its own
    // comment): a client-supplied dto.agentId must never override it, or
    // this account could pick a different persona with broader allowedTools
    // (including a fully-unrestricted built-in) than the one it was actually
    // granted. Every other role keeps dto.agentId as-is — AgentRole's
    // assignedDepartments/assignedUserIds are documented as @mention
    // visibility only (agent-role.schema.ts), not a security boundary, so
    // picking an agent outside that list is intentionally allowed for them.
    const isLockedAgentUser = user.roles.includes('agent_user') && !user.roles.includes('admin');
    const agentId = isLockedAgentUser ? user.assignedAgentId : dto.agentId;
    // Their AI role was deleted or set back to draft: there is no agent to talk to.
    if (isLockedAgentUser && (await this.usersService.aiRoleUnavailable(user))) throw new ForbiddenException(AI_ROLE_UNAVAILABLE_MESSAGE);
    return this.chatService.sendMessage(user.sub, user.organizationId, bearerToken, dto.message, dto.conversationId, agentId, dto.attachmentIds);
  }

  // The organization purchased the AI credits; this is the per-employee
  // on/off switch (see user.schema.ts's aiAccessEnabled comment) — checked
  // BEFORE chatService.sendMessage (which is what actually reaches
  // python-agent and reserves credits against the org wallet), so a blocked
  // request never makes an LLM call and never spends anything. Same shape
  // as VoiceController.assertVoiceAllowed: user.aiAccessEnabled is undefined
  // only for special-purpose tokens (2FA challenge, OAuth state) that can't
  // reach this guard anyway (JwtAuthGuard rejects them first); for every
  // real session/API-token request it's always a live boolean refreshed
  // from the User document on this exact request (see JwtStrategy.validate()).
  private assertAiAccessAllowed(user: JwtPayload): void {
    if (user.aiAccessEnabled === false) {
      throw new ForbiddenException('AI access has been disabled for your account by an administrator.');
    }
  }
}
