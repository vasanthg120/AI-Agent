import { Body, Controller, Get, HttpCode, Param, Post, Put, UseGuards } from '@nestjs/common';
import { JwtPayload } from '../../auth/jwt-payload.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { NotDelegable, Permission } from '../../common/permissions/permission.decorator';
import { ApplyIndustryTemplateDto, SaveIndustryConfigurationDto } from '../dto/industry.dto';
import { IndustryTemplateService } from './industry-template.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('branding')
@Controller({ path: 'industry', version: '1' })
export class IndustryController {
  constructor(private readonly industry: IndustryTemplateService) {}

  @Get('templates')
  @Permission('branding', 'view')
  catalog() {
    return this.industry.catalog();
  }

  @Get('templates/:id')
  @Permission('branding', 'view')
  template(@Param('id') id: string) {
    return this.industry.template(id);
  }

  @Get('configuration')
  @Permission('branding', 'view')
  configuration(@CurrentUser() user: JwtPayload) {
    return this.industry.getConfiguration(user.organizationId);
  }

  @Put('configuration')
  @Permission('branding', 'edit')
  save(@CurrentUser() user: JwtPayload, @Body() dto: SaveIndustryConfigurationDto) {
    return this.industry.save(user.organizationId, user.sub, dto);
  }

  // Creates AI roles and can switch on plan review: owners and admins only.
  @Post('apply')
  @HttpCode(200)
  @Permission('branding', 'manage')
  @NotDelegable()
  apply(@CurrentUser() user: JwtPayload, @Body() dto: ApplyIndustryTemplateDto) {
    return this.industry.apply(user.organizationId, user.sub, dto.industryId, dto.createAgents);
  }
}
