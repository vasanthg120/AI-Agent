import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { Organization, OrganizationSchema } from '../organizations/schemas/organization.schema';
import { PartnersService } from './partners.service';
import { Partner, PartnerSchema } from './schemas/partner.schema';

// The partner (reseller) records. No controllers here: partners are managed only by
// HaiVE's own administrators, through partner-admin. BrandingModule is global, so
// the branding resolver/entitlements/domain caches PartnersService clears need no import.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Partner.name, schema: PartnerSchema },
      { name: Organization.name, schema: OrganizationSchema },
    ]),
    AuditModule,
  ],
  providers: [PartnersService],
  exports: [PartnersService, MongooseModule],
})
export class PartnersModule {}
