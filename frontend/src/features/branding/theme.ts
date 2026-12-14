import { env } from '@/config/env';
import type { BrandTheme, BrandingConfig, EffectiveBranding, FontFamilyId, RadiusScale } from './types';

// The dynamic theme engine: an organization's published theme becomes CSS
// custom properties on <html>. Every component already styles itself from the
// tokens in styles/variables.css, so setting them here re-themes the whole app
// with no per-component code — and removing them restores HaiVE's own look.
// Values arrive validated by the server (#rrggbb only, fixed option lists), and
// are checked again here before they touch the DOM.

const HEX = /^#[0-9a-f]{6}$/i;

const FONT_STACKS: Record<FontFamilyId, string> = {
  inter: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
  system: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, system-ui, sans-serif",
  helvetica: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  segoe: "'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif",
  georgia: "Georgia, 'Times New Roman', serif",
  mono: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};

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

/** The CSS custom properties for a theme. Pure, so it can be tested and previewed. */
export function themeVariables(theme: BrandTheme): Record<string, string> {
  const p = theme.palette;
  if (![p.primary, p.secondary, p.accent, p.background, p.surface, p.text, p.border].every((c) => HEX.test(c))) return {};
  const [sm, md, lg, xl] = RADII[theme.radius] ?? RADII.default;
  const vars: Record<string, string> = {
    // The brand tokens the specification names.
    '--brand-primary': p.primary,
    '--brand-secondary': p.secondary,
    '--brand-accent': p.accent,
    '--brand-background': p.background,
    '--brand-surface': p.surface,
    '--brand-text': p.text,
    '--brand-border': p.border,
    // The tokens every component already reads.
    '--brand-accent-primary': p.accent,
    '--brand-accent-secondary': p.secondary,
    '--color-accent': p.primary,
    '--color-accent-hover': `color-mix(in srgb, ${p.primary} 86%, #000000)`,
    '--color-accent-muted': `color-mix(in srgb, ${p.primary} 22%, ${p.surface})`,
    '--color-accent-contrast': readableTextOn(p.primary),
    '--color-bg-app': p.background,
    '--color-bg-sidebar': p.surface,
    '--color-bg-surface': p.surface,
    '--color-bg-surface-elevated': p.surface,
    '--color-bg-input': p.surface,
    '--color-text-primary': p.text,
    '--color-text-secondary': `color-mix(in srgb, ${p.text} 74%, ${p.background})`,
    '--color-text-muted': `color-mix(in srgb, ${p.text} 52%, ${p.background})`,
    '--color-border': p.border,
    '--color-border-strong': `color-mix(in srgb, ${p.border} 70%, ${p.text})`,
    '--radius-sm': sm,
    '--radius-md': md,
    '--radius-lg': lg,
    '--radius-xl': xl,
    '--button-radius': theme.buttonStyle === 'pill' ? '999px' : theme.buttonStyle === 'square' ? sm : md,
    '--font-sans': FONT_STACKS[theme.typography.fontFamily] ?? FONT_STACKS.inter,
    '--font-heading': FONT_STACKS[theme.typography.headingFontFamily] ?? FONT_STACKS.inter,
    '--text-md': `${Math.min(16, Math.max(13, Math.round(theme.typography.baseFontSize)))}px`,
    // The sign-in panel: a deep tint of the brand instead of HaiVE's ember.
    '--auth-panel-bg': `linear-gradient(155deg, color-mix(in srgb, ${p.primary} 14%, #0c0c0c) 0%, color-mix(in srgb, ${p.primary} 24%, #0c0c0c) 45%, color-mix(in srgb, ${p.primary} 8%, #090909) 100%)`,
  };
  if (theme.sidebarStyle === 'light') {
    Object.assign(vars, {
      '--sidebar-bg': p.surface,
      '--sidebar-surface-elevated': `color-mix(in srgb, ${p.text} 6%, ${p.surface})`,
      '--sidebar-text': p.text,
      '--sidebar-text-secondary': `color-mix(in srgb, ${p.text} 74%, ${p.surface})`,
      '--sidebar-text-muted': `color-mix(in srgb, ${p.text} 50%, ${p.surface})`,
      '--sidebar-border': p.border,
      '--sidebar-border-strong': `color-mix(in srgb, ${p.border} 70%, ${p.text})`,
      '--sidebar-active-text': p.primary,
    });
  }
  return vars;
}

let applied: string[] = [];

/** Puts the branding on the page; null (or Haive's own theme) puts HaiVE's back. */
export function applyBranding(branding: EffectiveBranding | null, root: HTMLElement = document.documentElement): void {
  for (const name of applied) root.style.removeProperty(name);
  applied = [];
  if (branding?.customized) {
    const vars = themeVariables(branding.theme);
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    applied = Object.keys(vars);
  }
  root.dataset.brandMode = branding?.mode ?? 'haive';
  root.dataset.sidebarStyle = branding?.customized ? branding.theme.sidebarStyle : 'dark';
  if (typeof document !== 'undefined') {
    document.title = branding?.documentTitle ?? DEFAULT_TITLE;
    const favicon = branding?.assets.faviconUrl;
    // A draft's favicon needs the session; browsers fetch favicons without it.
    setFavicon(favicon && !isPrivateAssetPath(favicon) ? assetSrc(favicon) : DEFAULT_FAVICON);
  }
}

const DEFAULT_TITLE = 'HaiVE AI — Enterprise AI Agent Platform';
const DEFAULT_FAVICON = '/haive-logo.png';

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
export function brandText(text: string, branding: EffectiveBranding | null): string {
  if (!branding || branding.mode !== 'white_label') return text;
  return text.replace(/\bHai[vV][eE](?: AI)?\b/g, branding.applicationName);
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
  return { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette, primary: theme.palette.primary } };
}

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
