import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { JwtPayload } from '../../auth/jwt-payload.interface';
import { ServiceAuthGuard } from '../../billing/guards/service-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Permission, PermissionExempt } from '../../common/permissions/permission.decorator';
import { SaveAiConfigurationDto } from '../dto/ai-configuration.dto';
import { TenantAiConfigurationService } from './tenant-ai-configuration.service';

// Same people who shape the AI roles shape the organization's AI as a whole.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('ai_roles')
@Controller({ path: 'ai-configuration', version: '1' })
export class TenantAiConfigurationController {
  constructor(private readonly aiConfig: TenantAiConfigurationService) {}

  @Get()
  @Permission('ai_roles', 'view')
  get(@CurrentUser() user: JwtPayload) {
    return this.aiConfig.get(user.organizationId);
  }

  @Put()
  @Permission('ai_roles', 'edit')
  save(@CurrentUser() user: JwtPayload, @Body() dto: SaveAiConfigurationDto) {
    return this.aiConfig.save(user.organizationId, user.sub, dto);
  }
}

// python-agent only (its service token, see app/service_token.py). The
// organization is the one in the token — python-agent mints it from the chat
// turn's own validated organization — never a parameter.
@UseGuards(JwtAuthGuard, ServiceAuthGuard)
@PermissionExempt('not_grantable')
@Controller({ path: 'ai-configuration', version: '1' })
export class TenantAiRuntimeController {
  constructor(private readonly aiConfig: TenantAiConfigurationService) {}

  @Get('runtime')
  runtime(@CurrentUser() user: JwtPayload) {
    return this.aiConfig.runtime(user.organizationId);
  }
}
