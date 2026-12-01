import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { UsersModule } from '../users/users.module';
import { AgentWorkflowsController } from './agent-workflows.controller';
import { AgentWorkflowsService } from './agent-workflows.service';

@Module({
  // Planning is one model call made while the request waits; runs themselves
  // continue in the agent service and are read back by polling.
  imports: [HttpModule.register({ timeout: 200_000 }), AuthModule, UsersModule],
  controllers: [AgentWorkflowsController],
  providers: [AgentWorkflowsService],
})
export class AgentWorkflowsModule {}
