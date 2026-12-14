import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import {
  COMMISSION_BASES,
  COMMISSION_STATUSES,
  COMMISSION_TYPES,
  CommissionBasis,
  CommissionStatus,
  CommissionType,
  PARTNER_BRANDING_MODELS,
  PARTNER_STATUSES,
  PARTNER_TYPES,
  PartnerBrandingModel,
  PartnerStatus,
  PartnerType,
} from '../partner.constants';

export type PartnerDocument = Partner & Document<Types.ObjectId>;

/** What the Super Admin has explicitly granted this partner's branding. These replace plan entitlements for partner-managed branding. */
export interface PartnerBrandingGrants {
  coBranding: boolean;
  whiteLabel: boolean;
  removeAttribution: boolean;
  customTheme: boolean;
  customEmail: boolean;
  customOnboarding: boolean;
  customDomains: boolean;
  maxCustomDomains: number;
}

/** The commercial terms between HaiVE and the partner (not the partner's customers' own subscriptions). */
export interface PartnerCommercial {
  // An existing billing_plans id the partner's own commercial subscription refers to. Reference only.
  planId?: string;
  monthlyFee?: number;
  annualFee?: number;
  currency?: string;
  // The existing plan new customers of this partner are suggested.
  defaultCustomerPlanId?: string;
  // Limits the Super Admin configures. maxCustomerOrganizations is enforced when
  // customers are created or assigned; the others are recorded targets that
  // existing entitlement/budget systems apply per organization.
  maxCustomerOrganizations?: number;
  includedAiCredits?: number;
  maxUsersPerOrganization?: number;
  maxAgentsPerOrganization?: number;
  allowedFeatures: string[];
}

export interface PartnerCommission {
  type: CommissionType;
  // percentage: 0–100; fixed: an amount per commissionable payment.
  value: number;
  basis: CommissionBasis;
  status: CommissionStatus;
  startDate?: Date;
  endDate?: Date;
}

// A reseller / agency / technology partner. Partners have no login: the HaiVE
// Super Admin manages them. A partner owns branding and domains (as an owner key
// in the existing branding collections) and a set of organizations (partnerId on
// Organization). Money never moves through this document.
@Schema({ timestamps: true, collection: 'partners' })
export class Partner {
  @Prop({ required: true, trim: true })
  companyName: string;

  @Prop({ required: true, unique: true, index: true, lowercase: true, trim: true })
  slug: string;

  @Prop({ trim: true })
  contactPerson?: string;

  @Prop({ required: true, lowercase: true, trim: true })
  contactEmail: string;

  @Prop({ trim: true })
  contactPhone?: string;

  @Prop({ trim: true })
  website?: string;

  @Prop({ trim: true })
  country?: string;

  @Prop({ required: true, enum: PARTNER_TYPES, default: 'reseller' })
  type: PartnerType;

  @Prop({ required: true, enum: PARTNER_BRANDING_MODELS, default: 'co_branded' })
  brandingModel: PartnerBrandingModel;

  @Prop({ required: true, enum: PARTNER_STATUSES, default: 'pending', index: true })
  status: PartnerStatus;

  @Prop({ type: Object, required: true })
  grants: PartnerBrandingGrants;

  @Prop({ type: Object, default: { allowedFeatures: [] } })
  commercial: PartnerCommercial;

  @Prop({ type: Object, default: { type: 'none', value: 0, basis: 'net_of_refunds_and_tax', status: 'active' } })
  commission: PartnerCommission;

  @Prop({ default: '' })
  notes: string;

  @Prop()
  suspendedAt?: Date;

  @Prop()
  suspendedReason?: string;

  @Prop({ required: true })
  createdBy: string;

  @Prop()
  updatedBy?: string;
}

export const PartnerSchema = SchemaFactory.createForClass(Partner);
