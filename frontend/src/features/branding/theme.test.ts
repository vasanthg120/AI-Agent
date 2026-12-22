import { afterEach, describe, expect, it } from 'vitest';
import {
  HAIVE_THEME,
  applyBranding,
  brandText,
  contrastRatio,
  isPrivateAssetPath,
  limitedTheme,
  mixHex,
  previewTheme,
  readableTextOn,
  readableTextOnGradient,
  themeVariables,
} from './theme';
import type { BrandTheme, EffectiveBranding } from './types';

const ACME: BrandTheme = {
  palette: { primary: '#1d4ed8', secondary: '#1e3a8a', accent: '#2563eb', background: '#f8fafc', surface: '#ffffff', text: '#0f172a', border: '#e2e8f0' },
  typography: { fontFamily: 'georgia', headingFontFamily: 'helvetica', baseFontSize: 15 },
  buttonStyle: 'pill',
  radius: 'soft',
  sidebarStyle: 'light',
};

function branding(overrides: Partial<EffectiveBranding> = {}): EffectiveBranding {
  return {
    mode: 'white_label',
    requestedMode: 'white_label',
    applicationName: 'Acme Assist',
    documentTitle: 'Acme Assist',
    theme: ACME,
    customized: true,
    assets: {},
    attribution: { showPoweredBy: false, placement: 'sidebar' },
    navigation: { labels: {}, hidden: [] },
    welcome: {},
    version: 1,
    restricted: [],
    ...overrides,
  };
}

describe('contrast', () => {
  it('measures WCAG contrast ratios', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
    // Order doesn't matter.
    expect(contrastRatio('#1d4ed8', '#ffffff')).toBeCloseTo(contrastRatio('#ffffff', '#1d4ed8'), 10);
  });

  it('picks the readable text colour for a background', () => {
    expect(readableTextOn('#1d4ed8')).toBe('#ffffff');
    expect(readableTextOn('#fde047')).toBe('#070707');
  });
});

describe('themeVariables', () => {
  it('sets the brand tokens and the tokens components already read', () => {
    const vars = themeVariables(ACME);
    expect(vars['--brand-primary']).toBe('#1d4ed8');
    expect(vars['--brand-border']).toBe('#e2e8f0');
    expect(vars['--color-accent']).toBe('#1d4ed8');
    expect(vars['--color-accent-contrast']).toBe('#ffffff');
    expect(vars['--button-radius']).toBe('999px');
    expect(vars['--radius-md']).toBe('14px');
    expect(vars['--font-sans']).toContain('Georgia');
    expect(vars['--font-heading']).toContain('Helvetica');
    expect(vars['--text-md']).toBe('15px');
    expect(vars['--sidebar-bg']).toBe('#ffffff');
  });

  it('gives a dark sidebar HaiVE’s colour by default, with light text', () => {
    const vars = themeVariables({ ...ACME, sidebarStyle: 'dark' });
    expect(vars['--sidebar-bg']).toBe('#0a0a0a');
    expect(readableTextOn(vars['--sidebar-text'])).toBe('#070707');
  });

  it('uses the palette’s own sidebar colour, with text that stays readable on it', () => {
    const navy = themeVariables({ ...ACME, palette: { ...ACME.palette, sidebar: '#0b1f4d' } });
    expect(navy['--sidebar-bg']).toBe('#0b1f4d');
    expect(contrastRatio(navy['--sidebar-text'], '#0b1f4d')).toBeGreaterThan(7);
    // A dark sidebar colour also becomes the dark panels' colour.
    expect(navy['--brand-bg-primary']).toBe('#0b1f4d');
    const mint = themeVariables({ ...ACME, sidebarStyle: 'dark', palette: { ...ACME.palette, sidebar: '#d1fae5' } });
    expect(contrastRatio(mint['--sidebar-text'], '#d1fae5')).toBeGreaterThan(7);
    expect(mint['--sidebar-active-text']).toBe(ACME.palette.primary);
  });

  it('keeps the chat panel on the surface colour, not the sidebar’s', () => {
    expect(themeVariables({ ...ACME, palette: { ...ACME.palette, sidebar: '#0b1f4d' } })['--color-bg-sidebar']).toBe('#ffffff');
  });

  it('refuses an invalid sidebar colour', () => {
    expect(themeVariables({ ...ACME, palette: { ...ACME.palette, sidebar: 'red;x' } })).toEqual({});
  });

  it('mixes colours', () => {
    expect(mixHex('#ffffff', '#000000', 0.5)).toBe('#808080');
    expect(mixHex('#1d4ed8', '#ffffff', 1)).toBe('#1d4ed8');
  });

  it('refuses a palette with anything but #rrggbb colours', () => {
    const hostile = { ...ACME, palette: { ...ACME.palette, primary: 'red; background: url(https://x)' } };
    expect(themeVariables(hostile)).toEqual({});
  });

  it('clamps the base font size', () => {
    expect(themeVariables({ ...ACME, typography: { ...ACME.typography, baseFontSize: 40 } })['--text-md']).toBe('16px');
    expect(themeVariables({ ...ACME, typography: { ...ACME.typography, baseFontSize: 2 } })['--text-md']).toBe('13px');
  });
});

describe('previewTheme', () => {
  it('shows the full theme only when the plan includes it and the mode is branded', () => {
    expect(previewTheme(ACME, 'white_label', true)).toBe(ACME);
    const limited = previewTheme(ACME, 'white_label', false);
    expect(limited.palette.primary).toBe('#1d4ed8');
    expect(limited.palette.background).toBe(HAIVE_THEME.palette.background);
    expect(limited.typography).toEqual(HAIVE_THEME.typography);
    expect(previewTheme(ACME, 'haive', true).sidebarStyle).toBe('dark');
  });

  it('lets accent and secondary follow the primary in the limited theme', () => {
    const limited = limitedTheme('#1d4ed8');
    expect(limited.palette.accent).not.toBe(HAIVE_THEME.palette.accent);
    expect(limited.palette.secondary).not.toBe(HAIVE_THEME.palette.secondary);
    expect(limitedTheme('#d96f1f')).toEqual(HAIVE_THEME);
    // Same colour, same object: previews memoised on the theme stay cached.
    expect(limitedTheme('#1d4ed8')).toBe(limited);
  });
});

describe('brandText', () => {
  it('replaces the platform name only in white-label mode', () => {
    expect(brandText('Ask HaiVE AI anything', branding())).toBe('Ask Acme Assist anything');
    expect(brandText('Haive at Work', branding())).toBe('Acme Assist at Work');
    expect(brandText('Ask HaiVE AI anything', branding({ mode: 'co_branded' }))).toBe('Ask HaiVE AI anything');
    expect(brandText('Ask HaiVE AI anything', null)).toBe('Ask HaiVE AI anything');
    // Not part of another word.
    expect(brandText('Haiven', branding())).toBe('Haiven');
  });
});

describe('applyBranding', () => {
  afterEach(() => applyBranding(null));

  it('puts a customized theme on the page and takes it off again', () => {
    const root = document.documentElement;
    applyBranding(branding());
    expect(root.style.getPropertyValue('--brand-primary')).toBe('#1d4ed8');
    expect(root.dataset.brandMode).toBe('white_label');
    expect(root.dataset.sidebarStyle).toBe('light');
    expect(document.title).toBe('Acme Assist');

    applyBranding(null);
    expect(root.style.getPropertyValue('--brand-primary')).toBe('');
    expect(root.dataset.brandMode).toBe('haive');
    expect(root.dataset.sidebarStyle).toBe('dark');
    expect(document.title).toMatch(/HaiVE/);
  });

  it('leaves the stylesheet alone when the organization has not customized the theme', () => {
    applyBranding(branding({ mode: 'haive', customized: false }));
    expect(document.documentElement.style.getPropertyValue('--brand-primary')).toBe('');
  });

  it('never points the favicon at a private draft image', () => {
    applyBranding(branding({ assets: { faviconUrl: '/v1/branding/assets/abc/preview' } }));
    // Its initial instead, in the brand's colour.
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute('href')).toMatch(/^data:image\/svg/);
  });
});

describe('isPrivateAssetPath', () => {
  it('recognises draft image paths', () => {
    expect(isPrivateAssetPath('/v1/branding/assets/abc123/preview')).toBe(true);
    expect(isPrivateAssetPath('/v1/branding/assets/abc123')).toBe(false);
    expect(isPrivateAssetPath(undefined)).toBe(false);
  });
});

describe('theme tokens beyond the palette', () => {
  it('applies status colours with readable ink, and the platform defaults otherwise', () => {
    const custom = themeVariables({ ...ACME, palette: { ...ACME.palette, success: '#059669' } });
    expect(custom['--color-success']).toBe('#059669');
    expect(custom['--color-danger']).toBe('#f87171');
    expect(contrastRatio(custom['--color-success-ink'], '#ffffff')).toBeGreaterThan(3);
  });

  it('sets the shadow depth', () => {
    expect(themeVariables({ ...ACME, shadow: 'flat' })['--shadow-sm']).toBe('none');
    expect(themeVariables(ACME)['--shadow-md']).toContain('16px');
  });

  it('sets the derived tokens a scoped preview would otherwise miss', () => {
    const vars = themeVariables(ACME);
    expect(vars['--gradient-accent']).toContain(ACME.palette.accent);
    expect(vars['--color-bg-hover']).toContain(ACME.palette.accent);
  });
});

describe('readableTextOnGradient', () => {
  it('is white on mid and dark brand gradients, dark only where white would be lost', () => {
    expect(readableTextOnGradient('#0d9488', '#134e4a')).toBe('#ffffff');
    expect(readableTextOnGradient('#ed7e2c', '#a85a1e')).toBe('#ffffff');
    expect(readableTextOnGradient('#fde047', '#facc15')).toBe('#070707');
  });
});
