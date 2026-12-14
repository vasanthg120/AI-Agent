// Shared vocabulary for the white-label / co-branding platform (see
// branding.module.ts). Everything here is platform-owned: tenants choose among
// these values, they never add to them.

export const BRANDING_MODES = ['haive', 'co_branded', 'white_label'] as const;
export type BrandingMode = (typeof BRANDING_MODES)[number];

/**
 * Entitlement keys in the existing billing catalog (billing_entitlements).
 * A plan grants them like any other entitlement (Admin-haive → Billing →
 * Plans), so which tier gets what is configuration, not code. Seeded into the
 * catalog by BrandingEntitlementsSeed if missing.
 */
export const BRANDING_ENTITLEMENTS = {
  coBrand: 'branding.co_brand',
  whiteLabel: 'branding.white_label',
  removeAttribution: 'branding.remove_attribution',
  customTheme: 'branding.custom_theme',
  // Numeric: how many custom domains the organization may connect (no value = unlimited).
  customDomain: 'branding.custom_domain',
  customEmail: 'branding.custom_email',
  customOnboarding: 'branding.custom_onboarding',
  customAi: 'ai.custom_configuration',
  modelSelection: 'ai.model_selection',
} as const;
export type BrandingEntitlementKey = (typeof BRANDING_ENTITLEMENTS)[keyof typeof BRANDING_ENTITLEMENTS];

export const BRANDING_ENTITLEMENT_CATALOG: { key: BrandingEntitlementKey; name: string; type: 'boolean' | 'numeric'; description: string }[] = [
  { key: BRANDING_ENTITLEMENTS.coBrand, name: 'Co-branded experience', type: 'boolean', description: 'Customer logo and identity shown alongside Haive attribution.' },
  { key: BRANDING_ENTITLEMENTS.whiteLabel, name: 'White-label experience', type: 'boolean', description: 'Customer application name, favicon and identity in place of Haive.' },
  { key: BRANDING_ENTITLEMENTS.removeAttribution, name: 'Hide Haive attribution', type: 'boolean', description: 'White-label organizations may hide "Powered by Haive".' },
  { key: BRANDING_ENTITLEMENTS.customTheme, name: 'Full custom theme', type: 'boolean', description: 'Full palette, typography, radius and sidebar styling. Without it only the primary colour is applied.' },
  { key: BRANDING_ENTITLEMENTS.customDomain, name: 'Custom domains', type: 'numeric', description: 'Number of verified custom domains an organization may serve Haive on.' },
  { key: BRANDING_ENTITLEMENTS.customEmail, name: 'Email branding', type: 'boolean', description: 'Custom sender display name, reply-to address and email footer.' },
  { key: BRANDING_ENTITLEMENTS.customOnboarding, name: 'Custom onboarding', type: 'boolean', description: 'Organization welcome message and login imagery.' },
  { key: BRANDING_ENTITLEMENTS.customAi, name: 'Custom AI configuration', type: 'boolean', description: 'Organization AI personality and custom instructions.' },
  { key: BRANDING_ENTITLEMENTS.modelSelection, name: 'AI model selection', type: 'boolean', description: 'Organization default model tier for its AI agents.' },
];

/** The audit action prefixes the Branding audit history shows. */
export const BRANDING_AUDIT_PREFIXES = ['branding.', 'industry.', 'ai_config.', 'domain.'] as const;

export const FONT_FAMILIES = ['inter', 'system', 'helvetica', 'segoe', 'roboto', 'verdana', 'trebuchet', 'georgia', 'palatino', 'mono'] as const;
export type FontFamilyId = (typeof FONT_FAMILIES)[number];

export const BUTTON_STYLES = ['rounded', 'pill', 'square'] as const;
export type ButtonStyle = (typeof BUTTON_STYLES)[number];

export const RADIUS_SCALES = ['compact', 'default', 'soft'] as const;
export type RadiusScale = (typeof RADIUS_SCALES)[number];

export const SIDEBAR_STYLES = ['dark', 'light'] as const;
export type SidebarStyle = (typeof SIDEBAR_STYLES)[number];

export const SHADOW_STYLES = ['flat', 'soft', 'elevated'] as const;
export type ShadowStyle = (typeof SHADOW_STYLES)[number];

export const ATTRIBUTION_PLACEMENTS = ['sidebar', 'login', 'both'] as const;
export type AttributionPlacement = (typeof ATTRIBUTION_PLACEMENTS)[number];

export const ASSET_KINDS = ['logo', 'logo_dark', 'favicon', 'login_image'] as const;
export type BrandingAssetKind = (typeof ASSET_KINDS)[number];

/** Upper bound per kind, in bytes. Logos are shown small; nothing here needs to be big. */
export const ASSET_MAX_BYTES: Record<BrandingAssetKind, number> = {
  logo: 1024 * 1024,
  logo_dark: 1024 * 1024,
  favicon: 256 * 1024,
  login_image: 2 * 1024 * 1024,
};

/** Hard cap on the upload interceptor — the largest kind above. */
export const ASSET_UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024;

// Identifiers the tenant can type for navigation overrides: the frontend's nav
// ids (kebab-case). Anything else is refused rather than stored.
export const NAV_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const MAX_NAV_OVERRIDES = 40;
