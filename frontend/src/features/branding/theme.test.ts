import { afterEach, describe, expect, it } from 'vitest';
import { HAIVE_THEME, applyBranding, brandText, contrastRatio, isPrivateAssetPath, previewTheme, readableTextOn, themeVariables } from './theme';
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

  it('keeps the dark sidebar tokens unless the theme asks for a light sidebar', () => {
    expect(themeVariables({ ...ACME, sidebarStyle: 'dark' })['--sidebar-bg']).toBeUndefined();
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
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute('href')).toBe('/haive-logo.png');
  });
});

describe('isPrivateAssetPath', () => {
  it('recognises draft image paths', () => {
    expect(isPrivateAssetPath('/v1/branding/assets/abc123/preview')).toBe(true);
    expect(isPrivateAssetPath('/v1/branding/assets/abc123')).toBe(false);
    expect(isPrivateAssetPath(undefined)).toBe(false);
  });
});
