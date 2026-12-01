import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Param,
  PipeTransform,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RequireSessionAuthGuard } from '../common/guards/require-session-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { NotDelegable, Permission } from '../common/permissions/permission.decorator';
import { AI_ROLE_UNAVAILABLE_MESSAGE, UsersService } from '../users/users.service';
import { AgentWorkflowsService } from './agent-workflows.service';
import {
  AnswerWorkflowDto,
  CreateWorkflowDto,
  RetryWorkflowDto,
  WorkflowDecisionDto,
  WorkflowFeedbackDto,
} from './dto/agent-workflows.dto';

// Ids go into the agent service's URL, so only their exact shape is accepted.
@Injectable()
export class WorkflowIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^wf-[0-9a-f]{32}$/.test(value)) throw new BadRequestException('Invalid workflow id');
    return value;
  }
}

@Injectable()
export class StepIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^s[0-9]{1,3}$/.test(value)) throw new BadRequestException('Invalid step id');
    return value;
  }
}

// Each of these can start billed AI work, like a chat message.
const RUN_THROTTLE = { default: { limit: 20, ttl: 60_000 } };

// Approving a write needs a person's own session, so API tokens are refused.
@UseGuards(JwtAuthGuard, RequireSessionAuthGuard)
@Permission('ai_agent')
@Controller('agent-workflows')
export class AgentWorkflowsController {
  constructor(
    private workflows: AgentWorkflowsService,
    private usersService: UsersService,
  ) {}

  @Get('status')
  status(@Req() req: Request) {
    return this.workflows.status(token(req));
  }

  @Get()
  list(@Req() req: Request) {
    return this.workflows.forward('get', '', token(req));
  }

  // Organization-wide figures. Before ':id'.
  @Get('metrics')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @NotDelegable()
  metrics(@Req() req: Request) {
    return this.workflows.forward('get', '/metrics', token(req));
  }

  @Get(':id')
  get(@Param('id', WorkflowIdPipe) id: string, @Req() req: Request) {
    return this.workflows.forward('get', `/${id}`, token(req));
  }

  @Get(':id/diagnostics')
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin')
  @NotDelegable()
  diagnostics(@Param('id', WorkflowIdPipe) id: string, @Req() req: Request) {
    return this.workflows.forward('get', `/${id}/diagnostics`, token(req));
  }

  @Post()
  @Throttle(RUN_THROTTLE)
  async create(@CurrentUser() user: JwtPayload, @Req() req: Request, @Body() dto: CreateWorkflowDto) {
    this.assertAiAccessAllowed(user);
    // As in chat: an account locked to one AI role can't pick a different agent,
    // which could hold more tools than its own.
    const isLockedAgentUser = user.roles.includes('agent_user') && !user.roles.includes('admin');
    if (isLockedAgentUser && (await this.usersService.aiRoleUnavailable(user))) {
      throw new ForbiddenException(AI_ROLE_UNAVAILABLE_MESSAGE);
    }
    return this.workflows.forward('post', '', token(req), {
      goal: dto.goal,
      conversation_id: dto.conversationId ?? '',
      agent_id: (isLockedAgentUser ? user.assignedAgentId : dto.agentId) ?? null,
    });
  }

  @Post(':id/start')
  @HttpCode(200)
  @Throttle(RUN_THROTTLE)
  start(@CurrentUser() user: JwtPayload, @Param('id', WorkflowIdPipe) id: string, @Req() req: Request) {
    this.assertAiAccessAllowed(user);
    return this.workflows.forward('post', `/${id}/start`, token(req));
  }

  @Post(':id/answers')
  @HttpCode(200)
  @Throttle(RUN_THROTTLE)
  answer(
    @CurrentUser() user: JwtPayload,
    @Param('id', WorkflowIdPipe) id: string,
    @Req() req: Request,
    @Body() dto: AnswerWorkflowDto,
  ) {
    this.assertAiAccessAllowed(user);
    return this.workflows.forward('post', `/${id}/answers`, token(req), { answers: dto.answers });
  }

  @Post(':id/steps/:stepId/decision')
  @HttpCode(200)
  @Throttle(RUN_THROTTLE)
  decide(
    @CurrentUser() user: JwtPayload,
    @Param('id', WorkflowIdPipe) id: string,
    @Param('stepId', StepIdPipe) stepId: string,
    @Req() req: Request,
    @Body() dto: WorkflowDecisionDto,
  ) {
    this.assertAiAccessAllowed(user);
    return this.workflows.forward('post', `/${id}/steps/${stepId}/decision`, token(req), {
      decision: dto.decision,
      payload_hash: dto.payloadHash,
      allow_repeat: dto.allowRepeat === true,
    });
  }

  // Always allowed to its owner, even with AI access turned off.
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id', WorkflowIdPipe) id: string, @Req() req: Request) {
    return this.workflows.forward('post', `/${id}/cancel`, token(req));
  }

  @Post(':id/retry')
  @HttpCode(200)
  @Throttle(RUN_THROTTLE)
  retry(
    @CurrentUser() user: JwtPayload,
    @Param('id', WorkflowIdPipe) id: string,
    @Req() req: Request,
    @Body() dto: RetryWorkflowDto,
  ) {
    this.assertAiAccessAllowed(user);
    return this.workflows.forward('post', `/${id}/retry`, token(req), {
      step_id: dto.stepId ?? null,
      confirm_not_performed: dto.confirmNotPerformed === true,
    });
  }

  @Post(':id/feedback')
  @HttpCode(200)
  feedback(@Param('id', WorkflowIdPipe) id: string, @Req() req: Request, @Body() dto: WorkflowFeedbackDto) {
    return this.workflows.forward('post', `/${id}/feedback`, token(req), { accepted: dto.accepted });
  }

  private assertAiAccessAllowed(user: JwtPayload): void {
    if (user.aiAccessEnabled === false) {
      throw new ForbiddenException('AI access has been disabled for your account by an administrator.');
    }
  }
}

function token(req: Request): string {
  return (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
}
