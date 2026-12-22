import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HAIVE_THEME, contrastRatio } from '@/features/branding/theme';
import type { EffectiveBranding } from '@/features/branding/types';
import { applyDialerBranding, brandedManifest, dialerVariables } from './brand';

const ACME: EffectiveBranding = {
  mode: 'white_label',
  requestedMode: 'white_label',
  applicationName: 'Acme Assist',
  documentTitle: 'Acme Assist',
  companyName: 'Acme Partners',
  theme: { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette, primary: '#1d4ed8' } },
  customized: true,
  assets: {},
  attribution: { showPoweredBy: false, placement: 'sidebar' },
  navigation: { labels: {}, hidden: [] },
  welcome: {},
  version: 1,
  restricted: [],
};
const root = document.documentElement;
const href = (rel: string) => document.head.querySelector(`link[rel="${rel}"]`)?.getAttribute('href');

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, fillText() {}, drawImage() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,QQ==');
  URL.createObjectURL = vi.fn(() => 'blob:acme');
  URL.revokeObjectURL = vi.fn();
  document.head.innerHTML = '<link rel="manifest" href="/dialer/manifest.webmanifest"><link rel="icon" href="/dialer/icons/icon.svg"><link rel="apple-touch-icon" href="/dialer/icons/apple-touch-icon.png"><link rel="apple-touch-startup-image" href="/dialer/splash/x.png">';
});
afterEach(() => {
  applyDialerBranding(null);
  vi.restoreAllMocks();
});

describe('the Dialer’s branding', () => {
  it('white label: its name, colour, icons and install details, with nothing of HaiVE’s; then back', async () => {
    applyDialerBranding(ACME);
    expect(document.title).toBe('Acme Assist Dialer');
    expect(root.style.getPropertyValue('--dialer-brand')).toBe('#1d4ed8');
    await vi.waitFor(() => expect(href('manifest')).toBe('blob:acme'));
    expect(href('icon')).toMatch(/^data:image\/png/);
    expect(href('apple-touch-icon')).toMatch(/^data:image\/png/);
    expect(href('apple-touch-startup-image')).toBeUndefined();

    applyDialerBranding(null);
    expect(document.title).toBe('HaiVE Dialer');
    expect(root.hasAttribute('data-dialer-brand')).toBe(false);
    expect(root.style.getPropertyValue('--dialer-brand')).toBe('');
    expect([href('manifest'), href('icon'), href('apple-touch-icon'), href('apple-touch-startup-image')]).toEqual([
      '/dialer/manifest.webmanifest',
      '/dialer/icons/icon.svg',
      '/dialer/icons/apple-touch-icon.png',
      '/dialer/splash/x.png',
    ]);
    expect(document.head.querySelectorAll('link')).toHaveLength(4);
  });

  it('co-branding: the company’s name and colour, HaiVE’s install details', () => {
    applyDialerBranding({ ...ACME, mode: 'co_branded' });
    expect(document.title).toBe('Acme Partners Dialer');
    expect(root.hasAttribute('data-dialer-brand')).toBe(true);
    expect(href('manifest')).toBe('/dialer/manifest.webmanifest');
  });

  it('the installed app’s manifest has absolute addresses and no mention of HaiVE', () => {
    const manifest = brandedManifest(ACME, { 192: 'data:a', 512: 'data:b' }, 'https://calls.acme.test');
    expect(manifest).toMatchObject({ name: 'Acme Assist Dialer', start_url: 'https://calls.acme.test/dialer/?source=home-screen', scope: 'https://calls.acme.test/dialer/' });
    expect(JSON.stringify(manifest)).not.toMatch(/haive/i);
  });

  it.each(['#1d4ed8', '#facc15', '#0a0a0a', '#ffffff', '#0f766e'])('%s: small text reads on the light and the dark page', (primary) => {
    const v = dialerVariables(primary);
    expect(contrastRatio(v['--dialer-brand-ink'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(v['--dialer-brand-dark'], '#0b0b0c')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(v['--dialer-brand-dark-text'], v['--dialer-brand-dark'])).toBeGreaterThanOrEqual(4.5);
  });
});
