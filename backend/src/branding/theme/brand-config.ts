import {
  AttributionPlacement,
  BrandingMode,
  ButtonStyle,
  FontFamilyId,
  RadiusScale,
  ShadowStyle,
  SidebarStyle,
} from '../branding.constants';

// The one shape of an organization's branding. Stored twice on
// OrganizationBranding (draft and published) and once per published version.
// Plain data, no Mongo types: the same object is validated, diffed, versioned
// and sent to the browser.

export interface BrandPalette {
  primary: string;
  secondary: string;
  accent: string;
  background: string;
  surface: string;
  text: string;
  border: string;
  /** Sidebar background. Unset: Haive's dark sidebar, or the surface colour for a light one. */
  sidebar?: string;
  /** Status colours. Unset: the platform's own green, amber, red and blue. */
  success?: string;
  warning?: string;
  danger?: string;
  info?: string;
}

export interface BrandTypography {
  fontFamily: FontFamilyId;
  headingFontFamily: FontFamilyId;
  baseFontSize: number;
}

export interface BrandTheme {
  palette: BrandPalette;
  typography: BrandTypography;
  buttonStyle: ButtonStyle;
  radius: RadiusScale;
  sidebarStyle: SidebarStyle;
  /** Depth of cards and menus. Unset: soft. */
  shadow?: ShadowStyle;
}

/** Asset ids (branding_assets) — never URLs: the resolver turns them into URLs. */
export interface BrandAssets {
  logo?: string;
  logoDark?: string;
  favicon?: string;
  loginImage?: string;
}

export interface BrandAttribution {
  showPoweredBy: boolean;
  placement: AttributionPlacement;
}

export interface BrandNavigation {
  /** Nav item id → the label this organization uses for it. */
  labels: Record<string, string>;
  /** Nav item ids this organization doesn't show. Cosmetic only — access is still decided by the server. */
  hidden: string[];
}

export interface BrandWelcome {
  title?: string;
  message?: string;
}

export interface BrandEmail {
  senderName?: string;
  replyTo?: string;
  footerText?: string;
  showLogo: boolean;
}

/** Where the brand's customers go for help and legal information. All optional. */
export interface BrandSupport {
  email?: string;
  website?: string;
  privacyUrl?: string;
  termsUrl?: string;
}

export interface BrandingConfig {
  mode: BrandingMode;
  companyName?: string;
  applicationName?: string;
  tagline?: string;
  description?: string;
  theme: BrandTheme;
  assets: BrandAssets;
  attribution: BrandAttribution;
  navigation: BrandNavigation;
  welcome: BrandWelcome;
  email: BrandEmail;
  support?: BrandSupport;
}

/** Haive's own look — exactly the values frontend/src/styles/variables.css ships with. */
export const HAIVE_PALETTE: BrandPalette = {
  primary: '#d96f1f',
  secondary: '#a85a1e',
  accent: '#ed7e2c',
  background: '#ffffff',
  surface: '#ffffff',
  text: '#070707',
  border: '#e6e6e6',
};

export const HAIVE_THEME: BrandTheme = {
  palette: HAIVE_PALETTE,
  typography: { fontFamily: 'inter', headingFontFamily: 'inter', baseFontSize: 14 },
  buttonStyle: 'rounded',
  radius: 'default',
  sidebarStyle: 'dark',
};

export const HAIVE_APP_NAME = 'HaiVE AI';

export function defaultBrandingConfig(companyName?: string): BrandingConfig {
  return {
    mode: 'haive',
    companyName: companyName?.trim() || undefined,
    theme: structuredClone(HAIVE_THEME),
    assets: {},
    attribution: { showPoweredBy: true, placement: 'both' },
    navigation: { labels: {}, hidden: [] },
    welcome: {},
    email: { showLogo: true },
    support: {},
  };
}

/**
 * A stored config with every section present. MongoDB drops empty objects on
 * save by default, so a config read back can lack `assets`, `welcome` or
 * `navigation.labels` (and an older document might lack more). Everything that
 * reads a stored config goes through this, so no reader has to guard each field.
 */
export function completeBrandingConfig(stored: Partial<BrandingConfig> | null | undefined, companyName?: string): BrandingConfig {
  const base = defaultBrandingConfig(companyName);
  if (!stored) return base;
  const theme: Partial<BrandTheme> = stored.theme ?? {};
  return {
    ...base,
    ...stored,
    theme: {
      ...base.theme,
      ...theme,
      palette: { ...base.theme.palette, ...(theme.palette ?? {}) },
      typography: { ...base.theme.typography, ...(theme.typography ?? {}) },
    },
    assets: { ...(stored.assets ?? {}) },
    attribution: { ...base.attribution, ...(stored.attribution ?? {}) },
    navigation: { labels: { ...(stored.navigation?.labels ?? {}) }, hidden: [...(stored.navigation?.hidden ?? [])] },
    welcome: { ...(stored.welcome ?? {}) },
    email: { ...base.email, ...(stored.email ?? {}) },
    support: { ...(stored.support ?? {}) },
  };
}

// ---- colour maths (WCAG 2.x) -------------------------------------------------------

const HEX = /^#[0-9a-f]{6}$/i;

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX.test(value);
}

function channel(hex: string, offset: number): number {
  const c = parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on this colour. Always ≥ 4.58:1. */
export function readableTextOn(hex: string): '#ffffff' | '#070707' {
  return contrastRatio(hex, '#ffffff') >= contrastRatio(hex, '#070707') ? '#ffffff' : '#070707';
}

export interface ContrastCheck {
  pair: string;
  ratio: number;
  minimum: number;
  passes: boolean;
}

/** WCAG AA for body text: 4.5:1. Text on the app background and on cards both need it. */
export const MIN_TEXT_CONTRAST = 4.5;

export function contrastChecks(palette: BrandPalette): ContrastCheck[] {
  const check = (pair: string, a: string, b: string, minimum: number): ContrastCheck => {
    const ratio = Math.round(contrastRatio(a, b) * 100) / 100;
    return { pair, ratio, minimum, passes: ratio >= minimum };
  };
  return [
    check('Text on background', palette.text, palette.background, MIN_TEXT_CONTRAST),
    check('Text on surface', palette.text, palette.surface, MIN_TEXT_CONTRAST),
    // Primary-coloured links and outline buttons sit on cards: 3:1 is AA for UI components.
    check('Primary on surface', palette.primary, palette.surface, 3),
    check('Button text on primary', readableTextOn(palette.primary), palette.primary, MIN_TEXT_CONTRAST),
  ];
}

/** The checks that block publishing — text that people must be able to read. */
export function blockingContrastFailures(palette: BrandPalette): ContrastCheck[] {
  return contrastChecks(palette).filter((c) => !c.passes && c.minimum >= MIN_TEXT_CONTRAST);
}

/** Every asset id a config points at. */
export function referencedAssetIds(config: Pick<BrandingConfig, 'assets'> | null | undefined): string[] {
  if (!config?.assets) return [];
  return [...new Set(Object.values(config.assets).filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

/** Mixes two #rrggbb colours: `weight` (0–1) of `a`, the rest of `b`. */
export function mixHex(a: string, b: string, weight: number): string {
  const x = parseInt(a.slice(1), 16);
  const y = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((x >> shift) & 255) * weight + ((y >> shift) & 255) * (1 - weight));
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}

/**
 * Haive's theme in an organization's primary colour (plans without a full custom
 * theme, and Haive mode). Accent and secondary follow the primary so highlights,
 * active menu items and gradients change with it, not only buttons. Mirrors the
 * frontend's limitedTheme (features/branding/theme.ts).
 */
export function limitedTheme(primary: string): BrandTheme {
  const theme = structuredClone(HAIVE_THEME);
  if (!isHexColor(primary) || primary.toLowerCase() === HAIVE_PALETTE.primary) return theme;
  theme.palette.primary = primary;
  theme.palette.accent = mixHex(primary, '#ffffff', 0.88);
  theme.palette.secondary = mixHex(primary, '#000000', 0.78);
  return theme;
}
