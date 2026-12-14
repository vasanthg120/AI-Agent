import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { JwtPayload } from '../../auth/jwt-payload.interface';
import { CurrentAdmin } from '../../common/decorators/current-admin.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { NotDelegable, Permission, PermissionExempt } from '../../common/permissions/permission.decorator';
import { AdminJwtPayload } from '../../auth/admin-jwt-payload.interface';
import { CustomerBrandingEditGuard } from '../customer-branding-edit.guard';
import { CustomDomainService } from './custom-domain.service';

export class AddCustomDomainDto {
  @IsString() @MaxLength(300) domain: string;
}

// Custom domains decide which organization a hostname shows and which browser
// origins the API accepts, so changing them stays with owners and admins even
// for people who were given Branding.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
@Permission('branding', 'manage')
@NotDelegable()
@Controller({ path: 'branding/domains', version: '1' })
export class CustomDomainController {
  constructor(private readonly domains: CustomDomainService) {}

  @Get()
  @Permission('branding', 'view')
  list(@CurrentUser() user: JwtPayload) {
    return this.domains.list(user.organizationId);
  }

  @UseGuards(CustomerBrandingEditGuard)
  @Post()
  add(@CurrentUser() user: JwtPayload, @Body() dto: AddCustomDomainDto) {
    return this.domains.add(user.organizationId, user.sub, dto.domain);
  }

  @Post(':id/verify')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  verify(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.domains.verify(user.organizationId, user.sub, id);
  }

  @Post(':id/check-ssl')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  checkSsl(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.domains.checkSsl(user.organizationId, user.sub, id);
  }

  @Post(':id/retry-ssl')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  retrySsl(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.domains.retrySsl(user.organizationId, user.sub, id);
  }

  @Post(':id/primary')
  @UseGuards(CustomerBrandingEditGuard)
  @HttpCode(200)
  primary(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.domains.setPrimary(user.organizationId, user.sub, id);
  }

  @UseGuards(CustomerBrandingEditGuard)
  @Delete(':id')
  async remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    await this.domains.remove(user.organizationId, user.sub, id);
    return { deleted: true };
  }
}

// HaiVE's own administrators: every organization's domains, and releasing a
// name so another organization can claim it (disputes, abandoned domains).
@UseGuards(AdminJwtAuthGuard)
@PermissionExempt('platform')
@Controller({ path: 'admin/custom-domains', version: '1' })
export class AdminCustomDomainController {
  constructor(private readonly domains: CustomDomainService) {}

  @Get()
  list(@Query('domain') domain?: string, @Query('status') status?: string) {
    return this.domains.listAll({ domain, status });
  }

  @Delete(':id')
  async release(@CurrentAdmin() admin: AdminJwtPayload, @Param('id') id: string) {
    await this.domains.release(admin.sub, id);
    return { released: true };
  }
}
