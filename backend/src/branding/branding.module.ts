import { BusinessBrief, BusinessBriefSchema } from '../business-knowledge/schemas/business-brief.schema';
import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { AgentRolesModule } from '../agent-roles/agent-roles.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { EntitlementsService } from '../billing/entitlements.service';
import { BillingPlan, BillingPlanSchema } from '../billing/schemas/billing-plan.schema';
import { BillingSubscription, BillingSubscriptionSchema } from '../billing/schemas/billing-subscription.schema';
import { Entitlement, EntitlementSchema } from '../billing/schemas/entitlement.schema';
import { UsageRecord, UsageRecordSchema } from '../billing/schemas/usage-record.schema';
import { GridFsService } from '../common/gridfs/gridfs.service';
import { EMAIL_BRAND_RESOLVER } from '../mail/email-brand';
import { OrganizationsModule } from '../organizations/organizations.module';
import { Organization, OrganizationSchema } from '../organizations/schemas/organization.schema';
import { AdminAccount, AdminAccountSchema } from '../auth/schemas/admin-account.schema';
import { Partner, PartnerSchema } from '../partners/schemas/partner.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { CustomerBrandingEditGuard } from './customer-branding-edit.guard';
import { TenantAiConfigurationController, TenantAiRuntimeController } from './ai-config/tenant-ai-configuration.controller';
import { TenantAiConfigurationService } from './ai-config/tenant-ai-configuration.service';
import { BrandingAssetsService } from './branding-assets.service';
import { BrandingAuditService } from './branding-audit.service';
import { BrandingEntitlementService } from './branding-entitlement.service';
import { BrandingEntitlementsSeed } from './branding-entitlements.seed';
import { BrandingAdminController, BrandingPublicController, BrandingSessionController } from './branding.controller';
import { BrandingService } from './branding.service';
import { AdminHostGuard } from './domains/admin-host.guard';
import { AdminCustomDomainController, CustomDomainController } from './domains/custom-domain.controller';
import { CustomDomainService, DNS_ADDRESS_RESOLVER, DNS_TXT_RESOLVER, TLS_PROBER, systemAddressResolver, systemDnsResolver, systemTlsProber } from './domains/custom-domain.service';
import { CertificateMonitorService } from './domains/certificate-monitor.service';
import { BrandingEmailPreviewService } from './email/branding-email-preview.service';
import { IndustryTemplateService } from './industry/industry-template.service';
import { IndustryController } from './industry/industry.controller';
import { BrandingAsset, BrandingAssetSchema } from './schemas/branding-asset.schema';
import { CustomDomain, CustomDomainSchema } from './schemas/custom-domain.schema';
import { IndustryConfiguration, IndustryConfigurationSchema } from './schemas/industry-configuration.schema';
import { OrganizationBrandingVersion, OrganizationBrandingVersionSchema } from './schemas/organization-branding-version.schema';
import { OrganizationBranding, OrganizationBrandingSchema } from './schemas/organization-branding.schema';
import { TenantAiConfiguration, TenantAiConfigurationSchema } from './schemas/tenant-ai-configuration.schema';
import { TenantBrandingResolver } from './tenant-branding.resolver';

// White-label and co-branding: organization branding (draft → publish →
// rollback), industry templates, the organization's AI configuration, custom
// domains and branded email.
//
// Global so the mail layer can brand every email without importing this module
// (MailService takes EMAIL_BRAND_RESOLVER optionally) and so bootstrap can ask
// CustomDomainService which browser origins are allowed.
//
// EntitlementsService is provided here, over the billing collections it reads,
// rather than importing BillingModule: that module is large and pulls in
// payment gateways; this only needs the read path.
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: OrganizationBranding.name, schema: OrganizationBrandingSchema },
      { name: OrganizationBrandingVersion.name, schema: OrganizationBrandingVersionSchema },
      { name: BrandingAsset.name, schema: BrandingAssetSchema },
      { name: CustomDomain.name, schema: CustomDomainSchema },
      { name: IndustryConfiguration.name, schema: IndustryConfigurationSchema },
      { name: TenantAiConfiguration.name, schema: TenantAiConfigurationSchema },
      // Read-only here: the business brief is written by business-knowledge (BusinessBriefService).
      { name: BusinessBrief.name, schema: BusinessBriefSchema },
      { name: Organization.name, schema: OrganizationSchema },
      { name: User.name, schema: UserSchema },
      { name: Partner.name, schema: PartnerSchema },
      { name: AdminAccount.name, schema: AdminAccountSchema },
      { name: Entitlement.name, schema: EntitlementSchema },
      { name: BillingPlan.name, schema: BillingPlanSchema },
      { name: BillingSubscription.name, schema: BillingSubscriptionSchema },
      { name: UsageRecord.name, schema: UsageRecordSchema },
    ]),
    AuthModule,
    AuditModule,
    OrganizationsModule,
    AgentRolesModule,
  ],
  controllers: [
    BrandingPublicController,
    BrandingSessionController,
    BrandingAdminController,
    CustomDomainController,
    AdminCustomDomainController,
    IndustryController,
    TenantAiConfigurationController,
    TenantAiRuntimeController,
  ],
  providers: [
    EntitlementsService,
    GridFsService,
    BrandingEntitlementService,
    BrandingAuditService,
    BrandingAssetsService,
    CustomDomainService,
    TenantBrandingResolver,
    BrandingService,
    BrandingEmailPreviewService,
    IndustryTemplateService,
    TenantAiConfigurationService,
    BrandingEntitlementsSeed,
    CustomerBrandingEditGuard,
    { provide: DNS_TXT_RESOLVER, useFactory: systemDnsResolver },
    { provide: TLS_PROBER, useFactory: () => systemTlsProber() },
    { provide: DNS_ADDRESS_RESOLVER, useFactory: systemAddressResolver },
    CertificateMonitorService,
    // Global: HaiVE's admin APIs don't answer on customers' domains, whichever module they are in.
    { provide: APP_GUARD, useClass: AdminHostGuard },
    { provide: EMAIL_BRAND_RESOLVER, useExisting: TenantBrandingResolver },
  ],
  exports: [TenantBrandingResolver, CustomDomainService, BrandingEntitlementService, BrandingService, BrandingAssetsService, BrandingAuditService, BrandingEmailPreviewService, EMAIL_BRAND_RESOLVER, MongooseModule],
})
export class BrandingModule {}
