import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { Organization, OrganizationSchema } from '../organizations/schemas/organization.schema';
import { PartnersModule } from '../partners/partners.module';
import { UsersModule } from '../users/users.module';
import { AdminBrandingService } from './admin-branding.service';
import { AdminBrandingController, AdminDomainsController, PartnersAdminController } from './partner-admin.controller';
import { PartnerAdminService } from './partner-admin.service';
import { SuperAdminGuard } from './super-admin.guard';
import { SupportAdminReadOnlyInterceptor } from './support-admin-readonly.interceptor';

// HaiVE Super Admin's partner and white-label management. Additive: it composes the
// existing branding, domain, billing and AI-usage data and adds no engine of its own
// (BrandingModule is global and supplies the branding services).
@Module({
  imports: [
    MongooseModule.forFeature([{ name: Organization.name, schema: OrganizationSchema }]),
    AuthModule,
    AuditModule,
    OrganizationsModule,
    UsersModule,
    PartnersModule,
  ],
  controllers: [PartnersAdminController, AdminBrandingController, AdminDomainsController],
  providers: [
    PartnerAdminService,
    AdminBrandingService,
    SuperAdminGuard,
    // Global: a Support Admin can read every admin screen and change none of them.
    { provide: APP_INTERCEPTOR, useClass: SupportAdminReadOnlyInterceptor },
  ],
})
export class PartnerAdminModule {}
