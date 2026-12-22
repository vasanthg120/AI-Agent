import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { brandingService } from '@/services/brandingService';
import { AdminRoutes } from '@/features/admin-haive/AdminRoutes';
import { MarketingGate } from '@/features/marketing/MarketingGate';
import { BrandingProvider, isPlatformHost } from './BrandingProvider';
import { Logo } from '@/components/common/Logo';
import { BrandSymbol } from './BrandSymbol';
import { brandedCopy, keepBrandText, loadBrandCopy } from './brandText';
import { brandedNavGroups } from './navigation';
import { HAIVE_THEME, applyBranding, legalLinks } from './theme';
import type { EffectiveBranding } from './types';

vi.mock('@/services/brandingService', () => ({
  BRANDING_QUERY: 'branding',
  brandingService: { publicBranding: vi.fn(), effective: vi.fn() },
}));
vi.mock('@/features/admin-haive/AdminProtectedRoute', async () => {
  const { Outlet } = await import('react-router-dom');
  return { AdminProtectedRoute: () => <Outlet />, AdminPublicOnlyRoute: () => <Outlet /> };
});
vi.mock('@/features/admin-haive/AdminSignInPage', () => ({ AdminSignInPage: () => <p>admin sign in</p> }));
vi.mock('@/pages/NotFoundPage', () => ({ NotFoundPage: () => <p>missing page</p> }));
vi.mock('@/features/marketing/components/MarketingLayout', () => ({ MarketingLayout: () => <p>website</p> }));

const ACME: EffectiveBranding = {
  mode: 'white_label',
  requestedMode: 'white_label',
  applicationName: 'Acme Assist',
  documentTitle: 'Acme Assist',
  theme: { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette, primary: '#1d4ed8' } },
  customized: true,
  assets: {},
  attribution: { showPoweredBy: false, placement: 'sidebar' },
  navigation: { labels: {}, hidden: [] },
  welcome: {},
  version: 1,
  restricted: [],
};
const HAIVE: EffectiveBranding = { ...ACME, mode: 'haive', requestedMode: 'haive', applicationName: 'HaiVE AI', theme: HAIVE_THEME, customized: false };

const publicBranding = vi.mocked(brandingService.publicBranding);
const serve = (branding: EffectiveBranding, source: string) => publicBranding.mockResolvedValue({ branding, source } as never);

function open(path: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <BrandingProvider>
          <Routes>
            <Route path="/Admin-haive/*" element={<AdminRoutes />} />
            <Route path="/login" element={<p>login</p>} />
            <Route path="*" element={<MarketingGate />} />
          </Routes>
        </BrandingProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const accent = () => document.documentElement.style.getPropertyValue('--color-accent');

// Braces: a returned function would be run as the test's cleanup.
beforeEach(() => {
  publicBranding.mockReset();
});
afterEach(() => {
  applyBranding(null);
  document.body.innerHTML = '';
  localStorage.clear(); // the branding last seen here
});

describe('the HaiVE admin panel', () => {
  it.each(['white_label', 'co_branded'] as const)('does not exist on a %s domain, sign-in included', async (mode) => {
    serve({ ...ACME, mode }, 'custom_domain');
    open('/admin-haive/signin');
    expect(await screen.findByText('missing page')).toBeInTheDocument();
    expect(screen.queryByText('admin sign in')).toBeNull();
    expect(accent()).toBe('#1d4ed8');
  });

  it('opens on the platform’s address in HaiVE’s look, even if an organization’s branding comes back', async () => {
    serve(ACME, 'platform');
    open('/Admin-haive/signin');
    expect(await screen.findByText('admin sign in')).toBeInTheDocument();
    expect(accent()).toBe('');
  });

  it('still opens when the branding check fails', async () => {
    publicBranding.mockRejectedValue(new Error('down'));
    open('/Admin-haive/signin');
    expect(await screen.findByText('admin sign in', undefined, { timeout: 5000 })).toBeInTheDocument();
  });
});

describe('HaiVE’s website', () => {
  it('is never shown on a white-label domain', async () => {
    serve(ACME, 'custom_domain');
    open('/product');
    expect(await screen.findByText('login')).toBeInTheDocument();
  });

  it('is shown on the platform’s address', async () => {
    serve(HAIVE, 'platform');
    open('/product');
    expect(await screen.findByText('website')).toBeInTheDocument();
  });
});

describe('keepBrandText', () => {
  it('replaces the name on the page and in new content, then puts it back', async () => {
    document.body.innerHTML = '<p>Ask Haive</p><button aria-label="Open HaiVE AI"></button><small data-brand-keep>Powered by HaiVE</small><code>haive Haive</code>';
    const stop = keepBrandText(ACME);
    expect(document.querySelector('p')).toHaveTextContent('Ask Acme Assist');
    expect(document.querySelector('button')).toHaveAttribute('aria-label', 'Open Acme Assist');
    expect(document.querySelector('small')).toHaveTextContent('Powered by HaiVE');
    expect(document.querySelector('code')).toHaveTextContent('haive Haive');

    const later = document.createElement('div');
    later.textContent = 'Haive is thinking';
    document.body.append(later);
    await waitFor(() => expect(later).toHaveTextContent('Acme Assist is thinking'));

    stop();
    expect(document.querySelector('p')).toHaveTextContent('Ask Haive');
    expect(later).toHaveTextContent('Haive is thinking');
  });

  it('leaves co-branded and HaiVE pages alone', () => {
    document.body.innerHTML = '<p>Ask Haive</p>';
    keepBrandText({ ...ACME, mode: 'co_branded' })();
    keepBrandText(HAIVE)();
    const stop = keepBrandText({ ...ACME, mode: 'co_branded' });
    expect(document.querySelector('p')).toHaveTextContent('Ask Haive');
    stop();
  });
});

describe('the app’s copy and customers’ data', async () => {
  const say = brandedCopy(await loadBrandCopy(), ACME);

  it('renames the app’s own sentences, the server’s, and those built around a value', () => {
    expect(say('Ask Haive')).toBe('Ask Acme Assist');
    expect(say('Open HaiVE')).toBe('Open Acme Assist');
    expect(say('  HaiVE  ')).toBe('  Acme Assist  ');
    expect(say('Couldn’t reach HaiVE. Check your connection and try again.')).toBe('Couldn’t reach Acme Assist. Check your connection and try again.');
    expect(say('The Box app keys for HaiVE aren’t set up yet, so nobody can connect it. Your HaiVE administrator adds them.')).not.toMatch(/haive/i);
  });

  it('never changes what customers, staff or other systems wrote', () => {
    for (const text of ['Haive Motors Pty Ltd', 'Lunch with HaiVE reseller', 'Re: our Haive renewal quote', 'haive.solar@example.com', 'Deal: HaiVE AI rollout for Contoso', 'Ask Haive Motors about the deposit']) {
      expect(say(text)).toBe(text);
    }
  });

  it('renames the sentence around a customer’s name, not the name', () => {
    expect(say('Haive reached out: Haive Motors')).toBe('Acme Assist reached out: Haive Motors');
  });

  it('on the page: data stays as written, also after it changes', async () => {
    document.body.innerHTML = '<h1>Haive Motors</h1><button>Ask Haive</button>';
    const copy = await loadBrandCopy();
    // Before the copy arrives every mention is swapped; then data comes back as it was.
    keepBrandText(ACME)();
    const stop = keepBrandText(ACME, copy);
    expect(document.querySelector('h1')).toHaveTextContent('Haive Motors');
    expect(document.querySelector('button')).toHaveTextContent('Ask Acme Assist');
    const heading = document.querySelector('h1')!.firstChild as Text;
    heading.data = 'Haive Boats';
    document.querySelector('button')!.firstChild!.nodeValue = 'Open HaiVE';
    await waitFor(() => expect(document.querySelector('button')).toHaveTextContent('Open Acme Assist'));
    expect(heading.data).toBe('Haive Boats');
    stop();
  });
});

describe('logos, and what is shown without them', () => {
  const withBrand = async (branding: EffectiveBranding, ui: React.ReactNode) => {
    applyBranding(null);
    localStorage.clear();
    serve(branding, 'custom_domain');
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <BrandingProvider>{ui}</BrandingProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.documentElement.dataset.brandMode).toBe(branding.mode));
    return view;
  };
  const ASSETS = { logoUrl: '/v1/branding/assets/logo', logoDarkUrl: '/v1/branding/assets/dark', faviconUrl: '/v1/branding/assets/fav' };

  it('white label: the logo for the surface, and nothing of HaiVE’s', async () => {
    const { container } = await withBrand({ ...ACME, assets: ASSETS }, <Logo surface="dark" />);
    expect(screen.getByAltText('Acme Assist')).toHaveAttribute('src', expect.stringContaining('/assets/dark'));
    expect(container.innerHTML).not.toMatch(/haive/i);
  });

  it('white label: “Powered by HaiVE” only when it is configured', async () => {
    await withBrand({ ...ACME, attribution: { showPoweredBy: true, placement: 'login' } }, <><Logo placement="login" /><Logo placement="sidebar" /></>);
    expect(screen.getAllByText('Powered by HaiVE')).toHaveLength(1);
  });

  it('co-branding: the company with its logo, and HaiVE credited', async () => {
    await withBrand({ ...ACME, mode: 'co_branded', applicationName: 'HaiVE AI', companyName: 'Acme Partners', assets: ASSETS }, <Logo />);
    expect(screen.getByAltText('Acme Partners')).toHaveAttribute('src', expect.stringContaining('/assets/logo'));
    expect(screen.getByText('HaiVE')).toBeInTheDocument();
  });

  it.each([
    ['co_branded', 'Acme Partners'],
    ['white_label', 'Acme Assist'],
  ] as const)('%s: the name and initial when a logo is missing or doesn’t load', async (mode, name) => {
    const first = await withBrand({ ...ACME, mode, companyName: 'Acme Partners', assets: {} }, <Logo />);
    expect(screen.getByText(name)).toBeInTheDocument();
    first.unmount();
    await withBrand({ ...ACME, mode, companyName: 'Acme Partners', assets: ASSETS }, <Logo />);
    fireEvent.error(screen.getByAltText(name));
    expect(screen.queryByAltText(name)).toBeNull();
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  it('the small mark falls back to the initial, never to HaiVE’s, in white label', async () => {
    const { container } = await withBrand({ ...ACME, assets: ASSETS }, <BrandSymbol />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg text')).toHaveTextContent('A');
  });
});

describe('switching between brandings', () => {
  it('leaves nothing of one in the next', () => {
    const root = document.documentElement;
    const partner: EffectiveBranding = { ...ACME, mode: 'co_branded', documentTitle: 'Partner × HaiVE', theme: { ...HAIVE_THEME, palette: { ...HAIVE_THEME.palette, primary: '#0f766e' } } };
    applyBranding(null);
    const platform = root.getAttribute('style');
    applyBranding(ACME);
    expect([accent(), document.title, root.dataset.brandMode]).toEqual(['#1d4ed8', 'Acme Assist', 'white_label']);
    // No icon of its own: its initial, not HaiVE's logo.
    expect(document.querySelector('link[rel="icon"]')!.getAttribute('href')).toMatch(/^data:image\/svg/);
    applyBranding(partner);
    expect([accent(), document.title, root.dataset.brandMode]).toEqual(['#0f766e', 'Partner × HaiVE', 'co_branded']);
    expect(document.querySelector('link[rel="icon"]')).toHaveAttribute('href', '/haive-logo.png');
    applyBranding(null);
    expect(root.getAttribute('style') || null).toBe(platform || null);
    expect(document.title).toMatch(/HaiVE/);
  });
});

describe('HaiVE’s own addresses', () => {
  it('are known when the site address is configured; nothing is held back when it isn’t', () => {
    expect(isPlatformHost('portal.acme.test')).toBe(true);
    vi.stubEnv('VITE_SITE_URL', 'https://www.haive.example');
    expect(['localhost', '10.0.0.2', 'haive.example', 'www.haive.example', 'portal.acme.test'].map(isPlatformHost)).toEqual([true, true, true, true, false]);
    vi.unstubAllEnvs();
  });
});

describe('navigation and legal links', () => {
  it('uses the organization’s labels, and drops hidden pages only when asked', () => {
    const navigation = { labels: { customers: 'Clients' }, hidden: ['customers'] };
    const items = (groups: ReturnType<typeof brandedNavGroups>) => groups.flatMap((g) => g.items);
    expect(items(brandedNavGroups({ ...ACME, navigation })).find((i) => i.id === 'customers')?.label).toBe('Clients');
    expect(items(brandedNavGroups({ ...ACME, navigation }, { withoutHidden: true })).some((i) => i.id === 'customers')).toBe(false);
    expect(JSON.stringify(brandedNavGroups(ACME).map((g) => [g.label, g.items.map((i) => [i.label, i.hint])]))).not.toMatch(/haive/i);
  });

  it('never points a white-label page at HaiVE’s legal pages', () => {
    expect(legalLinks(null).map((l) => l.href)).toEqual(['/terms', '/privacy']);
    expect(legalLinks(ACME)).toEqual([]);
    expect(legalLinks({ ...ACME, support: { termsUrl: 'https://acme.test/terms', privacyUrl: 'javascript:alert(1)' } })).toEqual([{ label: 'Terms', href: 'https://acme.test/terms' }]);
  });
});
