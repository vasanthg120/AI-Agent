import { env } from '@/config/env';
import type { BrandTheme, BrandingConfig, EffectiveBranding, FontFamilyId, RadiusScale, ShadowStyle } from './types';

// The dynamic theme engine: an organization's published theme becomes CSS
// custom properties on <html>. Every component already styles itself from the
// tokens in styles/variables.css, so setting them here re-themes the whole app
// with no per-component code — and removing them restores HaiVE's own look.
// Values arrive validated by the server (#rrggbb only, fixed option lists), and
// are checked again here before they touch the DOM.

const HEX = /^#[0-9a-f]{6}$/i;

export const FONT_STACKS: Record<FontFamilyId, string> = {
  inter: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
  system: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, system-ui, sans-serif",
  helvetica: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  segoe: "'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif",
  roboto: "Roboto, 'Helvetica Neue', Arial, sans-serif",
  verdana: 'Verdana, Geneva, Tahoma, sans-serif',
  trebuchet: "'Trebuchet MS', 'Lucida Grande', 'Lucida Sans Unicode', sans-serif",
  georgia: "Georgia, 'Times New Roman', serif",
  palatino: "'Palatino Linotype', Palatino, 'Book Antiqua', serif",
  mono: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};

/** Card, menu and dialog shadows for each depth. */
const SHADOWS: Record<ShadowStyle, [string, string, string]> = {
  flat: ['none', '0 0 0 1px rgba(7, 7, 7, 0.06)', '0 0 0 1px rgba(7, 7, 7, 0.08), 0 8px 20px rgba(7, 7, 7, 0.08)'],
  soft: ['0 1px 2px rgba(7, 7, 7, 0.06)', '0 4px 16px rgba(7, 7, 7, 0.08)', '0 12px 32px rgba(7, 7, 7, 0.12)'],
  elevated: ['0 2px 6px rgba(7, 7, 7, 0.1)', '0 10px 28px rgba(7, 7, 7, 0.14)', '0 22px 48px rgba(7, 7, 7, 0.2)'],
};

/** The optional palette colours, and the platform's value used when one is unset. */
export const STATUS_DEFAULTS = { success: '#4ade80', warning: '#fbbf24', danger: '#f87171', info: '#60a5fa' } as const;
const OPTIONAL_COLORS = ['sidebar', 'success', 'warning', 'danger', 'info'] as const;

const RADII: Record<RadiusScale, [string, string, string, string]> = {
  compact: ['4px', '6px', '10px', '14px'],
  default: ['6px', '10px', '16px', '22px'],
  soft: ['8px', '14px', '20px', '28px'],
};

/** WCAG relative luminance of #rrggbb. */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** White or near-black text, whichever reads better on the colour. */
export function readableTextOn(hex: string): '#ffffff' | '#070707' {
  return contrastRatio('#ffffff', hex) >= contrastRatio('#070707', hex) ? '#ffffff' : '#070707';
}

/**
 * Text on a gradient between two colours: white, as the app's buttons are drawn,
 * unless an end is too light for it; then whichever reads better at the worse end.
 */
export function readableTextOnGradient(from: string, to: string): '#ffffff' | '#070707' {
  const worst = (text: string) => Math.min(contrastRatio(text, from), contrastRatio(text, to));
  return worst('#ffffff') >= 2.5 || worst('#ffffff') >= worst('#070707') ? '#ffffff' : '#070707';
}

/** Mixes two #rrggbb colours: `weight` (0–1) of `a`, the rest of `b`. Returns #rrggbb. */
export function mixHex(a: string, b: string, weight: number): string {
  const x = parseInt(a.slice(1), 16);
  const y = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((x >> shift) & 255) * weight + ((y >> shift) & 255) * (1 - weight));
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}

/** HaiVE's dark sidebar: the default when a theme names no sidebar colour. */
export const DEFAULT_DARK_SIDEBAR = '#0a0a0a';

/** The sidebar colour a theme shows: its own, else the default for its sidebar style. */
export function sidebarColor(theme: BrandTheme): string {
  const own = theme.palette.sidebar;
  if (own && HEX.test(own)) return own;
  return theme.sidebarStyle === 'light' ? theme.palette.surface : DEFAULT_DARK_SIDEBAR;
}

/** Whether the sidebar a branding shows is light or dark (picks the logo variant). */
export function sidebarSurface(branding: EffectiveBranding | null): 'light' | 'dark' {
  if (!branding?.customized) return 'dark';
  return readableTextOn(sidebarColor(branding.theme)) === '#ffffff' ? 'dark' : 'light';
}

/**
 * The CSS custom properties for a theme. Pure, so it can be tested and previewed.
 * Every colour token in styles/variables.css is derived from the palette here
 * (sidebar, dark panels, hover/active states and inverse text included), so no
 * part of the app keeps HaiVE's colours once a theme is published.
 */
export function themeVariables(theme: BrandTheme): Record<string, string> {
  const p = theme.palette;
  if (![p.primary, p.secondary, p.accent, p.background, p.surface, p.text, p.border].every((c) => HEX.test(c))) return {};
  if (OPTIONAL_COLORS.some((k) => p[k] && !HEX.test(p[k]!))) return {};
  const [shadowSm, shadowMd, shadowLg] = SHADOWS[theme.shadow ?? 'soft'] ?? SHADOWS.soft;
  const [sm, md, lg, xl] = RADII[theme.radius] ?? RADII.default;

  // Sidebar: any colour, with its text picked to stay readable on it.
  const sb = sidebarColor(theme);
  const sbDark = readableTextOn(sb) === '#ffffff';
  const sbInk = sbDark ? '#ffffff' : p.text;
  const sbActive = sbDark ? (contrastRatio(p.accent, sb) >= 3 ? p.accent : mixHex(p.accent, '#ffffff', 0.55)) : p.primary;
  // Dark panels (call console, transcript bubbles, hero cards…): the sidebar when
  // it is dark, otherwise a deep shade of the primary colour.
  const deep = sbDark ? sb : mixHex(p.primary, '#0a0a0a', 0.18);

  return {
    // The brand tokens the specification names.
    '--brand-primary': p.primary,
    '--brand-secondary': p.secondary,
    '--brand-accent': p.accent,
    '--brand-background': p.background,
    '--brand-surface': p.surface,
    '--brand-text': p.text,
    '--brand-border': p.border,
    '--brand-sidebar': sb,
    // The tokens every component already reads.
    '--brand-accent-primary': p.accent,
    '--brand-accent-secondary': p.secondary,
    '--brand-bg-primary': deep,
    '--brand-bg-secondary': mixHex(deep, '#ffffff', 0.86),
    '--brand-surface-light': mixHex('#ffffff', deep, 0.9),
    '--color-accent': p.primary,
    '--color-accent-hover': mixHex(p.primary, '#000000', 0.86),
    '--color-accent-muted': mixHex(p.primary, p.surface, 0.22),
    '--color-accent-contrast': readableTextOn(p.primary),
    '--color-text-inverse': readableTextOn(p.accent),
    '--color-gradient-contrast': readableTextOnGradient(p.accent, p.secondary),
    '--color-bg-app': p.background,
    // Despite the name, the chat's right panel: it stays on the surface colour.
    '--color-bg-sidebar': p.surface,
    '--color-bg-surface': p.surface,
    '--color-bg-surface-elevated': p.surface,
    '--color-bg-input': p.surface,
    '--color-text-primary': p.text,
    '--color-text-secondary': mixHex(p.text, p.background, 0.74),
    '--color-text-muted': mixHex(p.text, p.background, 0.52),
    '--color-border': p.border,
    '--color-border-strong': mixHex(p.border, p.text, 0.7),
    // The sidebar (the app's and the Super Admin panel's).
    '--sidebar-bg': sb,
    '--sidebar-surface-elevated': mixHex(sbInk, sb, sbDark ? 0.12 : 0.06),
    '--sidebar-text': mixHex(sbInk, sb, 0.92),
    '--sidebar-text-secondary': mixHex(sbInk, sb, 0.74),
    '--sidebar-text-muted': mixHex(sbInk, sb, 0.5),
    '--sidebar-border': mixHex(sbInk, sb, sbDark ? 0.1 : 0.12),
    '--sidebar-border-strong': mixHex(sbInk, sb, sbDark ? 0.18 : 0.22),
    '--sidebar-hover-bg': `color-mix(in srgb, ${sbActive} 12%, transparent)`,
    '--sidebar-active-bg': `color-mix(in srgb, ${sbActive} 18%, transparent)`,
    '--sidebar-active-text': sbActive,
    // Tokens built from others in variables.css. A var() inside a custom property is
    // resolved where it is declared (:root), so a preview box that sets only the
    // palette would keep HaiVE's here: they are set explicitly.
    '--color-bg-hover': `color-mix(in srgb, ${p.accent} 8%, transparent)`,
    '--color-bg-active': `color-mix(in srgb, ${p.accent} 14%, transparent)`,
    '--gradient-accent': `linear-gradient(135deg, ${p.accent} 0%, ${p.secondary} 100%)`,
    '--gradient-surface': `linear-gradient(180deg, color-mix(in srgb, ${p.accent} 6%, transparent) 0%, transparent 60%)`,
    '--shadow-glow': `0 0 0 1px color-mix(in srgb, ${p.primary} 25%, transparent), 0 8px 24px color-mix(in srgb, ${p.primary} 15%, transparent)`,
    '--shadow-sm': shadowSm,
    '--shadow-md': shadowMd,
    '--shadow-lg': shadowLg,
    ...statusVariables(p),
    '--radius-sm': sm,
    '--radius-md': md,
    '--radius-lg': lg,
    '--radius-xl': xl,
    '--button-radius': theme.buttonStyle === 'pill' ? '999px' : theme.buttonStyle === 'square' ? sm : md,
    '--font-sans': FONT_STACKS[theme.typography.fontFamily] ?? FONT_STACKS.inter,
    '--font-heading': FONT_STACKS[theme.typography.headingFontFamily] ?? FONT_STACKS.inter,
    '--text-md': `${Math.min(16, Math.max(13, Math.round(theme.typography.baseFontSize)))}px`,
    // The sign-in panel: a deep tint of the brand instead of HaiVE's ember.
    '--auth-panel-bg': `linear-gradient(155deg, ${mixHex(p.primary, '#0c0c0c', 0.14)} 0%, ${mixHex(p.primary, '#0c0c0c', 0.24)} 45%, ${mixHex(p.primary, '#090909', 0.08)} 100%)`,
  };
}

/** Status colours with their text ("-ink") and fill ("-soft") shades, as variables.css derives them. */
function statusVariables(p: BrandTheme['palette']): Record<string, string> {
  const vars: Record<string, string> = {};
  const ink = { success: 0.52, warning: 0.5, danger: 0.62, info: 0.58 } as const;
  const soft = { success: 14, warning: 16, danger: 13, info: 13 } as const;
  for (const key of ['success', 'warning', 'danger', 'info'] as const) {
    const color = p[key] && HEX.test(p[key]!) ? p[key]! : STATUS_DEFAULTS[key];
    vars[`--color-${key}`] = color;
    vars[`--color-${key}-ink`] = mixHex(color, '#070707', ink[key]);
    vars[`--color-${key}-soft`] = `color-mix(in srgb, ${color} ${soft[key]}%, transparent)`;
  }
  return vars;
}

let applied: Record<string, string> = {};

/** Puts the branding on the page; null (or Haive's own theme) puts HaiVE's back. */
export function applyBranding(branding: EffectiveBranding | null, root: HTMLElement = document.documentElement): void {
  const next = branding?.customized ? themeVariables(branding.theme) : {};
  // Only what changed is touched, so switching themes restyles the page once.
  for (const name of Object.keys(applied)) if (!(name in next)) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(next)) if (applied[name] !== value) root.style.setProperty(name, value);
  applied = next;
  root.dataset.brandMode = branding?.mode ?? 'haive';
  root.dataset.sidebarStyle = sidebarSurface(branding);
  if (typeof document !== 'undefined') {
    document.title = branding?.documentTitle ?? DEFAULT_TITLE;
    const favicon = branding?.assets.faviconUrl;
    // A draft's favicon needs the session; browsers fetch favicons without it.
    setFavicon(favicon && !isPrivateAssetPath(favicon) ? assetSrc(favicon) : branding?.mode === 'white_label' ? initialIcon(branding) : DEFAULT_FAVICON);
  }
}

const DEFAULT_TITLE = 'HaiVE AI — Enterprise AI Agent Platform';
const DEFAULT_FAVICON = '/haive-logo.png';

/** The product's initial in its colour, as a tab icon for white label without one of its own. */
function initialIcon({ applicationName, theme }: EffectiveBranding): string {
  const { accent } = theme.palette;
  if (!HEX.test(accent)) return 'data:,';
  const initial = applicationName.trim().charAt(0).toUpperCase().replace(/[<>&]/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${accent}"/><text x="16" y="23" text-anchor="middle" font-family="system-ui,sans-serif" font-size="19" font-weight="800" fill="${readableTextOn(accent)}">${initial}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function setFavicon(href: string) {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  if (link.getAttribute('href') !== href) {
    link.removeAttribute('type');
    link.href = href;
  }
}

/** Branding image paths come relative to the API; images load from there. */
export function assetSrc(path: string): string {
  if (/^(https?:|blob:|data:)/i.test(path)) return path;
  return `${env.apiUrl.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`;
}

/** An unpublished image can only be fetched with the session (see useAssetSrc). */
export function isPrivateAssetPath(path: string | undefined): boolean {
  return !!path && /\/v1\/branding\/assets\/[^/]+\/preview$/.test(path);
}

/**
 * Product words in white-label mode: "Haive at Work" becomes "Acme AI at Work".
 * Only the platform's own name is replaced, and only where the organization
 * has asked to stand alone.
 */
export function brandText(text: string, branding: Pick<EffectiveBranding, 'mode' | 'applicationName'> | null): string {
  if (!branding || branding.mode !== 'white_label') return text;
  // A function, so a name containing "$&" is inserted as written.
  return text.replace(/\bHai[vV][eE](?: AI)?\b/g, () => branding.applicationName);
}

/**
 * The legal pages to link to: the organization's own where it published them.
 * Otherwise HaiVE's, except in white label, which never points at HaiVE's website.
 */
export function legalLinks(branding: EffectiveBranding | null): { label: 'Terms' | 'Privacy'; href: string }[] {
  const own = branding && branding.mode !== 'haive' ? branding.support : undefined;
  const fallback = branding?.mode !== 'white_label';
  const href = (url: string | undefined, page: string) => (url && /^https:\/\//i.test(url) ? url : fallback ? page : undefined);
  const links = [
    { label: 'Terms' as const, href: href(own?.termsUrl, '/terms') },
    { label: 'Privacy' as const, href: href(own?.privacyUrl, '/privacy') },
  ];
  return links.filter((l): l is { label: 'Terms' | 'Privacy'; href: string } => !!l.href);
}

/** HaiVE's own theme — exactly styles/variables.css (and the server's HAIVE_THEME). */
export const HAIVE_THEME: BrandTheme = {
  palette: { primary: '#d96f1f', secondary: '#a85a1e', accent: '#ed7e2c', background: '#ffffff', surface: '#ffffff', text: '#070707', border: '#e6e6e6' },
  typography: { fontFamily: 'inter', headingFontFamily: 'inter', baseFontSize: 14 },
  buttonStyle: 'rounded',
  radius: 'default',
  sidebarStyle: 'dark',
};

/**
 * The theme a draft would show with this plan — for the editor's live preview.
 * Same rule the server applies when serving: without a full custom theme (or in
 * HaiVE mode) only the primary colour changes.
 */
export function previewTheme(theme: BrandTheme, mode: EffectiveBranding['mode'], customTheme: boolean): BrandTheme {
  if (mode !== 'haive' && customTheme) return theme;
  return limitedTheme(theme.palette.primary);
}

/**
 * HaiVE's theme in someone else's primary colour. Accent and secondary follow
 * the primary, so highlights, active menu items and gradients change with it,
 * not only buttons. Mirrors the server's limitedTheme.
 */
export function limitedTheme(primary: string): BrandTheme {
  // Cached per colour: the same primary gives the same object, so previews
  // memoised on the theme don't recompute on every render. Treat as read-only.
  const cached = limitedCache.get(primary);
  if (cached) return cached;
  const base: BrandTheme = { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette }, typography: { ...HAIVE_THEME.typography } };
  if (HEX.test(primary) && primary.toLowerCase() !== HAIVE_THEME.palette.primary) {
    base.palette.primary = primary;
    base.palette.accent = mixHex(primary, '#ffffff', 0.88);
    base.palette.secondary = mixHex(primary, '#000000', 0.78);
  }
  if (limitedCache.size > 64) limitedCache.clear();
  limitedCache.set(primary, base);
  return base;
}
const limitedCache = new Map<string, BrandTheme>();

/**
 * A branding config with every section present, whatever the server sent:
 * the editor reads `assets`, `welcome`, `navigation.labels`… directly, and a
 * missing section must not take the page down. Mirrors the server's
 * completeBrandingConfig.
 */
export function completeConfig(config: Partial<BrandingConfig> | null | undefined): BrandingConfig {
  const c = config ?? {};
  const theme: Partial<BrandTheme> = c.theme ?? {};
  return {
    ...c,
    mode: c.mode ?? 'haive',
    theme: {
      ...HAIVE_THEME,
      ...theme,
      palette: { ...HAIVE_THEME.palette, ...(theme.palette ?? {}) },
      typography: { ...HAIVE_THEME.typography, ...(theme.typography ?? {}) },
    },
    assets: { ...(c.assets ?? {}) },
    attribution: { showPoweredBy: true, placement: 'both', ...(c.attribution ?? {}) },
    navigation: { labels: { ...(c.navigation?.labels ?? {}) }, hidden: [...(c.navigation?.hidden ?? [])] },
    welcome: { ...(c.welcome ?? {}) },
    email: { showLogo: true, ...(c.email ?? {}) },
    support: { ...(c.support ?? {}) },
  };
}
