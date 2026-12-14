import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { Feature } from '../common/app-features';
import { Permission } from '../common/permissions/permission.decorator';
import { BusinessBriefService } from './business-brief.service';
import { UpdateBusinessBriefDto } from './dto/business-brief.dto';

// The business brief every AI agent of the organization receives (see
// BusinessBriefService). Read like the rest of Business Knowledge; changed by
// owners and admins only, since it is what every agent says about the business.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin', 'manager')
@Feature('business_knowledge')
@Permission('business_knowledge')
@Controller('business-knowledge/brief')
export class BusinessBriefController {
  constructor(private brief: BusinessBriefService) {}

  @Get()
  get(@CurrentUser() user: JwtPayload) {
    return this.brief.get(user.organizationId);
  }

  @Put()
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  update(@CurrentUser() user: JwtPayload, @Body() dto: UpdateBusinessBriefDto) {
    return this.brief.update(user.organizationId, user.sub, dto);
  }

  /** Rewrites it from the current knowledge (replacing an edited one). */
  @Post('regenerate')
  @Roles('owner', 'admin')
  @Permission('business_knowledge', 'edit')
  regenerate(@CurrentUser() user: JwtPayload) {
    return this.brief.regenerate(user.organizationId, user.sub);
  }
}
