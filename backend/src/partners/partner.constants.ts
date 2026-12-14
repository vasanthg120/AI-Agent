// Vocabulary shared by the partner (reseller) modules and the branding module.
// Platform-owned: the Super Admin chooses among these values, nothing else adds to them.

export const PARTNER_TYPES = ['reseller', 'agency', 'technology_partner', 'enterprise_partner'] as const;
export type PartnerType = (typeof PARTNER_TYPES)[number];

export const PARTNER_STATUSES = ['pending', 'active', 'suspended', 'terminated'] as const;
export type PartnerStatus = (typeof PARTNER_STATUSES)[number];

export const PARTNER_BRANDING_MODELS = ['haive', 'co_branded', 'white_label'] as const;
export type PartnerBrandingModel = (typeof PARTNER_BRANDING_MODELS)[number];

export const COMMISSION_TYPES = ['none', 'fixed', 'percentage'] as const;
export type CommissionType = (typeof COMMISSION_TYPES)[number];

// What a percentage commission is a percentage OF. Explicit and configurable so a
// commission is never silently computed on gross revenue.
export const COMMISSION_BASES = ['gross', 'net_of_refunds', 'net_of_refunds_and_tax'] as const;
export type CommissionBasis = (typeof COMMISSION_BASES)[number];

export const COMMISSION_STATUSES = ['active', 'paused', 'ended'] as const;
export type CommissionStatus = (typeof COMMISSION_STATUSES)[number];

/**
 * A partner's branding lives in the existing organization_brandings /
 * organization_branding_versions / branding_assets / custom_domains collections,
 * keyed by this string in their `organizationId` field. Real organization ids are
 * 24-character hex ObjectIds, so a key with this prefix can never collide with a
 * tenant — and every existing unique index, publish and rollback path keeps working
 * unchanged. (The wallet migration uses the same "prefix:id" convention.)
 */
export const PARTNER_OWNER_PREFIX = 'partner:';

export const partnerOwnerKey = (partnerId: string): string => `${PARTNER_OWNER_PREFIX}${partnerId}`;
export const isPartnerOwnerKey = (key: string | null | undefined): key is string => typeof key === 'string' && key.startsWith(PARTNER_OWNER_PREFIX);
export const partnerIdFromOwnerKey = (key: string): string => key.slice(PARTNER_OWNER_PREFIX.length);
