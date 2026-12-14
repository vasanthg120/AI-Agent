import { EmailBrand, HAIVE_EMAIL_BRAND } from '../../mail/email-brand';
import { BrandingMode } from '../branding.constants';
import {
  BrandAttribution,
  BrandingConfig,
  BrandNavigation,
  BrandSupport,
  BrandTheme,
  BrandWelcome,
  HAIVE_APP_NAME,
  HAIVE_PALETTE,
  HAIVE_THEME,
  completeBrandingConfig,
  limitedTheme,
} from './brand-config';

// What an organization is allowed to show is decided twice: when it publishes
// (BrandingService refuses what the plan doesn't include) and every time the
// branding is served (here). The second is the one that matters — a plan can
// lapse or change after publishing, and the served experience must follow it
// without anyone republishing. Pure functions, so both paths and the tests
// share exactly one set of rules.

export interface BrandingCapabilities {
  /** False when the deployment runs with BRANDING_ENTITLEMENTS_ENFORCED=false (everything allowed). */
  enforced: boolean;
  modes: BrandingMode[];
  customTheme: boolean;
  removeAttribution: boolean;
  customDomains: { allowed: boolean; limit: number | null };
  customEmail: boolean;
  customOnboarding: boolean;
  customAi: boolean;
  modelSelection: boolean;
}

export const UNRESTRICTED_CAPABILITIES: BrandingCapabilities = {
  enforced: false,
  modes: ['haive', 'co_branded', 'white_label'],
  customTheme: true,
  removeAttribution: true,
  customDomains: { allowed: true, limit: null },
  customEmail: true,
  customOnboarding: true,
  customAi: true,
  modelSelection: true,
};

export interface EffectiveAssets {
  logoUrl?: string;
  logoDarkUrl?: string;
  faviconUrl?: string;
  loginImageUrl?: string;
}

export interface EffectiveBranding {
  mode: BrandingMode;
  /** What the organization asked for; differs from `mode` when the plan doesn't include it. */
  requestedMode: BrandingMode;
  applicationName: string;
  documentTitle: string;
  companyName?: string;
  tagline?: string;
  description?: string;
  theme: BrandTheme;
  /** Whether `theme` differs from Haive's own (the browser applies nothing when it doesn't). */
  customized: boolean;
  assets: EffectiveAssets;
  attribution: BrandAttribution;
  navigation: BrandNavigation;
  welcome: BrandWelcome;
  /** Support and legal links the brand published. Only shown for branded modes. */
  support: BrandSupport;
  /** Published version served; 0 = never published (Haive defaults). */
  version: number;
  /** Plain-language notes on what wasn't applied because of the plan. */
  restricted: string[];
}

export function effectiveMode(requested: BrandingMode, caps: BrandingCapabilities): BrandingMode {
  if (caps.modes.includes(requested)) return requested;
  if (requested === 'white_label' && caps.modes.includes('co_branded')) return 'co_branded';
  return 'haive';
}

const MODE_LABEL: Record<BrandingMode, string> = {
  haive: 'Haive branding',
  co_branded: 'Co-branded',
  white_label: 'White-label',
};

export function computeEffectiveBranding(
  stored: BrandingConfig | null | undefined,
  caps: BrandingCapabilities,
  opts: { version: number; organizationName?: string; assetUrl: (assetId: string) => string },
): EffectiveBranding {
  const config = completeBrandingConfig(stored, opts.organizationName);
  const restricted: string[] = [];
  const mode = effectiveMode(config.mode, caps);
  if (mode !== config.mode) {
    restricted.push(`${MODE_LABEL[config.mode]} isn’t included in the current plan, so ${MODE_LABEL[mode]} is shown.`);
  }
  const branded = mode !== 'haive';
  const companyName = config.companyName?.trim() || opts.organizationName?.trim() || undefined;

  // Theme: Haive mode and plans without a full custom theme get Haive's theme
  // in the organization's primary colour (the "limited" theme).
  let theme: BrandTheme;
  if (branded && caps.customTheme) {
    theme = structuredClone(config.theme);
  } else {
    theme = limitedTheme(config.theme.palette.primary);
    const asked = { ...HAIVE_THEME, palette: { ...HAIVE_PALETTE, primary: config.theme.palette.primary } };
    if (branded && !caps.customTheme && !sameTheme(config.theme, asked)) {
      restricted.push('The full custom theme isn’t included in the current plan: only the primary colour is applied.');
    }
  }

  const url = (id?: string) => (id ? opts.assetUrl(id) : undefined);
  const assets: EffectiveAssets = {
    // The organization's logo is shown in every mode — beside Haive's in Haive mode.
    logoUrl: url(config.assets.logo),
    logoDarkUrl: branded ? url(config.assets.logoDark) : undefined,
    faviconUrl: mode === 'white_label' ? url(config.assets.favicon) : undefined,
    loginImageUrl: branded && caps.customOnboarding ? url(config.assets.loginImage) : undefined,
  };

  let showPoweredBy: boolean;
  if (mode === 'haive') showPoweredBy = false; // the product already is Haive
  else if (mode === 'co_branded') showPoweredBy = true; // co-branding always credits Haive
  else showPoweredBy = config.attribution.showPoweredBy || !caps.removeAttribution;
  if (mode === 'white_label' && !config.attribution.showPoweredBy && !caps.removeAttribution) {
    restricted.push('Hiding “Powered by Haive” isn’t included in the current plan.');
  }

  const welcome = branded && caps.customOnboarding ? { ...config.welcome } : {};
  if (branded && !caps.customOnboarding && (config.welcome.title || config.welcome.message || config.assets.loginImage)) {
    restricted.push('Custom onboarding (welcome message and login image) isn’t included in the current plan.');
  }

  const name =
    mode === 'haive' ? HAIVE_APP_NAME : config.applicationName?.trim() || companyName || HAIVE_APP_NAME;
  const documentTitle = mode === 'co_branded' ? `${name} | ${HAIVE_APP_NAME}` : name;

  return {
    mode,
    requestedMode: config.mode,
    applicationName: name,
    documentTitle,
    companyName,
    tagline: branded ? config.tagline : undefined,
    description: branded ? config.description : undefined,
    theme,
    customized: !sameTheme(theme, HAIVE_THEME),
    assets,
    attribution: { showPoweredBy, placement: config.attribution.placement },
    navigation: { labels: { ...config.navigation.labels }, hidden: [...config.navigation.hidden] },
    welcome,
    support: branded ? { ...(config.support ?? {}) } : {},
    version: opts.version,
    restricted,
  };
}

function sameTheme(a: BrandTheme, b: BrandTheme): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- email -----------------------------------------------------------------------------

/** What an email from this organization looks like. Haive's own when nothing is branded. */
export function computeEmailBrand(
  effective: EffectiveBranding,
  email: BrandingConfig['email'] | undefined,
  caps: BrandingCapabilities,
  publicAssetUrl?: (path: string) => string | undefined,
  appUrl?: string,
): EmailBrand {
  if (effective.mode === 'haive') return { ...HAIVE_EMAIL_BRAND, appUrl };
  const name = effective.applicationName;
  const logo = email?.showLogo !== false && effective.assets.logoUrl ? publicAssetUrl?.(effective.assets.logoUrl) : undefined;
  const custom = caps.customEmail;
  return {
    name,
    accent: effective.theme.palette.primary,
    logoUrl: logo,
    senderName: custom ? email?.senderName?.trim() || name : `${name} via HaiVE`,
    replyTo: custom ? email?.replyTo || undefined : undefined,
    footerText: custom ? email?.footerText?.trim() || undefined : undefined,
    showPoweredBy: effective.attribution.showPoweredBy,
    appUrl,
  };
}
