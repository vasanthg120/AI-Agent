import { Suspense } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError, AxiosHeaders } from 'axios';

// ---- the outside world --------------------------------------------------------

const auth = { isAuthenticated: false, user: null as null | { role: string } };
vi.mock('@/stores/authStore', () => ({
  useAuthStore: Object.assign((sel: (s: typeof auth) => unknown) => sel(auth), { getState: () => auth }),
}));

const brandingState = { branding: null as null | { mode: string } };
vi.mock('@/features/branding/BrandingProvider', () => ({ useBranding: () => brandingState }));
vi.mock('@/utils/access', () => ({ homePath: () => '/command-center' }));

vi.mock('@/services/contactService', () => ({ contactService: { submit: vi.fn() } }));

import { contactService } from '@/services/contactService';
import { MarketingGate } from './MarketingGate';
import { MarketingLayout } from './components/MarketingLayout';
import { SiteHeader } from './components/SiteHeader';
import { ContactPage } from './pages/ContactPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { HomePage } from './pages/HomePage';
import { ProductPage } from './pages/ProductPage';
import { FOOTER_COLUMNS, MARKETING_ROUTES, PRIMARY_NAV, PRODUCT_MODULES } from './content/site';
import { LEGAL_DETAILS, PRIVACY_POLICY, TERMS } from './content/legal';
import { EMPLOYEE_RANGES, INDUSTRIES } from './content/contact';

// jsdom has neither; framer-motion's in-view reveals and the header need them.
beforeAll(() => {
  class IO {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', IO);
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })),
  );
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  auth.isAuthenticated = false;
  auth.user = null;
  brandingState.branding = null;
  vi.mocked(contactService.submit).mockReset();
});

afterEach(() => vi.useRealTimers());

function renderAt(path: string, ui: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Suspense fallback={null}>{ui}</Suspense>
    </MemoryRouter>,
  );
}

function gateRoutes() {
  return (
    <Routes>
      <Route element={<MarketingGate />}>
        <Route index element={<p>website home</p>} />
        <Route path="/product" element={<p>website product</p>} />
      </Route>
      <Route path="/command-center" element={<p>app home</p>} />
      <Route path="/login" element={<p>sign in page</p>} />
    </Routes>
  );
}

// ---- routing ------------------------------------------------------------------

describe('the "/" gate', () => {
  it('shows the website to a signed-out visitor', async () => {
    renderAt('/', gateRoutes());
    expect(await screen.findByText('website home')).toBeInTheDocument();
  });

  it('still sends someone signed in to their home', async () => {
    auth.isAuthenticated = true;
    auth.user = { role: 'owner' };
    renderAt('/', gateRoutes());
    expect(await screen.findByText('app home')).toBeInTheDocument();
  });

  it('opens an organization’s own branded domain on its sign-in page', async () => {
    brandingState.branding = { mode: 'white_label' };
    renderAt('/', gateRoutes());
    expect(await screen.findByText('sign in page')).toBeInTheDocument();
  });

  it('leaves the other website pages open to someone signed in', async () => {
    auth.isAuthenticated = true;
    renderAt('/product', gateRoutes());
    expect(await screen.findByText('website product')).toBeInTheDocument();
  });
});

// ---- header -------------------------------------------------------------------

describe('SiteHeader', () => {
  it('links Sign In to the existing sign-in page', () => {
    renderAt('/', <SiteHeader />);
    expect(screen.getByRole('link', { name: 'Sign In' })).toHaveAttribute('href', '/login');
  });

  it('offers a way back into the app when already signed in', () => {
    auth.isAuthenticated = true;
    renderAt('/', <SiteHeader />);
    expect(screen.getByRole('link', { name: 'Open Haive' })).toHaveAttribute('href', '/command-center');
    expect(screen.queryByRole('link', { name: 'Sign In' })).not.toBeInTheDocument();
  });

  it('opens the Product menu with every module, and Escape closes it', async () => {
    const user = userEvent.setup();
    renderAt('/', <SiteHeader />);
    const button = screen.getByRole('button', { name: 'Product' });
    expect(button).toHaveAttribute('aria-expanded', 'false');

    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const menu = document.getElementById(button.getAttribute('aria-controls')!)!;
    for (const m of PRODUCT_MODULES) {
      expect(within(menu).getByRole('link', { name: new RegExp(m.name) })).toHaveAttribute('href', `/product#${m.id}`);
    }

    await user.keyboard('{Escape}');
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
    expect(button).toHaveFocus();
  });

  it('opens the Product menu from the keyboard with the down arrow', async () => {
    const user = userEvent.setup();
    renderAt('/', <SiteHeader />);
    screen.getByRole('button', { name: 'Product' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('button', { name: 'Product' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('has a working mobile menu', async () => {
    const user = userEvent.setup();
    renderAt('/', <SiteHeader />);
    await user.click(screen.getByRole('button', { name: 'Open menu' }));
    const mobile = screen.getByRole('navigation', { name: 'Mobile' });
    expect(within(mobile).getByRole('link', { name: 'Contact Us' })).toHaveAttribute('href', '/contact');
    await user.click(within(mobile).getByRole('button', { name: /Product/ }));
    expect(within(mobile).getByRole('link', { name: /Call Copilot/ })).toHaveAttribute('href', '/product#call-copilot');
    await user.click(screen.getByRole('button', { name: 'Close menu' }));
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Mobile' })).not.toBeInTheDocument());
  });
});

// ---- links ----------------------------------------------------------------------

describe('site links', () => {
  const known = new Set<string>([...Object.values(MARKETING_ROUTES), '/login', '/register']);
  const sectionIds = new Set(['solutions', 'how-it-works', 'about', ...PRODUCT_MODULES.map((m) => m.id)]);

  it('every header and footer link goes to a page (and section) that exists', () => {
    const links = [
      ...PRIMARY_NAV.filter((i): i is { label: string; to: string } => 'to' in i).map((i) => i.to),
      ...FOOTER_COLUMNS.flatMap((c) => c.links.map((l) => l.to)),
    ];
    for (const to of links) {
      const [pathWithQuery, hash] = to.split('#');
      const path = pathWithQuery.split('?')[0] || '/';
      expect(known, to).toContain(path);
      if (hash) expect(sectionIds, to).toContain(hash);
    }
  });

  it('the footer links to the Privacy Policy and the Terms', () => {
    renderAt('/', <MarketingLayout><p>page</p></MarketingLayout>);
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getAllByRole('link', { name: 'Privacy Policy' })[0]).toHaveAttribute('href', '/privacy');
    expect(within(footer).getAllByRole('link', { name: 'Terms and Conditions' })[0]).toHaveAttribute('href', '/terms');
    expect(within(footer).getByText(new RegExp(`© ${new Date().getFullYear()}`))).toBeInTheDocument();
  });
});

// ---- contact form ---------------------------------------------------------------

async function fillValid(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Full name'), 'Asha Rao');
  await user.type(screen.getByLabelText('Business email'), 'asha@example.com');
  await user.type(screen.getByLabelText('Company name'), 'Example Pty Ltd');
  await user.type(screen.getByLabelText('Phone number'), '+61 2 9876 5432');
  await user.selectOptions(screen.getByLabelText('Industry'), INDUSTRIES[0]);
  await user.selectOptions(screen.getByLabelText('Number of employees (optional)'), EMPLOYEE_RANGES[1]);
  await user.type(screen.getByLabelText('Subject'), 'Demo request');
  await user.type(screen.getByLabelText('Message'), 'We would like to see Haive on our sales follow-ups.');
}

describe('ContactPage', () => {
  it('shows what is wrong instead of sending an incomplete form', async () => {
    const user = userEvent.setup();
    renderAt('/contact', <ContactPage />);
    await user.click(screen.getByRole('button', { name: /Send message/ }));
    expect(await screen.findByText('Please enter your full name.')).toBeInTheDocument();
    expect(screen.getByText('Please enter your business email.')).toBeInTheDocument();
    expect(screen.getByText('Please choose your industry.')).toBeInTheDocument();
    expect(contactService.submit).not.toHaveBeenCalled();
  });

  it('checks the email and phone formats', async () => {
    const user = userEvent.setup();
    renderAt('/contact', <ContactPage />);
    await user.type(screen.getByLabelText('Business email'), 'not-an-email');
    await user.type(screen.getByLabelText('Phone number'), 'call me');
    await user.click(screen.getByRole('button', { name: /Send message/ }));
    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(screen.getByText(/Enter a valid phone number/)).toBeInTheDocument();
  });

  it('prefills the subject for a demo request', () => {
    renderAt('/contact?topic=demo', <ContactPage />);
    expect(screen.getByLabelText('Subject')).toHaveValue('Book a demo');
  });

  it('sends a valid enquiry and confirms it with a reference', async () => {
    vi.mocked(contactService.submit).mockResolvedValue({ ok: true, reference: 'B8C9D0E1' });
    const user = userEvent.setup();
    renderAt('/contact', <ContactPage />);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: /Send message/ }));

    expect(await screen.findByText(/your message is on its way/)).toBeInTheDocument();
    expect(screen.getByText('B8C9D0E1')).toBeInTheDocument();
    const payload = vi.mocked(contactService.submit).mock.calls[0][0];
    expect(payload).toMatchObject({
      fullName: 'Asha Rao',
      email: 'asha@example.com',
      industry: INDUSTRIES[0],
      employees: EMPLOYEE_RANGES[1],
      companyWebsite: undefined,
      nickname: '',
    });
    expect(payload.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('explains a rate limit without losing what was typed', async () => {
    const headers = new AxiosHeaders();
    vi.mocked(contactService.submit).mockRejectedValue(
      new AxiosError('Too Many Requests', '429', undefined, undefined, { status: 429, data: {}, statusText: '', headers, config: { headers } }),
    );
    const user = userEvent.setup();
    renderAt('/contact', <ContactPage />);
    await fillValid(user);
    await user.click(screen.getByRole('button', { name: /Send message/ }));
    expect(await screen.findByText(/sent several messages in a short time/)).toBeInTheDocument();
    expect(screen.getByLabelText('Full name')).toHaveValue('Asha Rao');
  });

  it('hides the spam trap from people and assistive technology', () => {
    renderAt('/contact', <ContactPage />);
    const trap = document.querySelector('input[name="nickname"]')!;
    expect(trap).toHaveAttribute('tabindex', '-1');
    expect(trap.closest('[aria-hidden="true"]')).not.toBeNull();
  });
});

// ---- legal pages ------------------------------------------------------------------

describe('legal pages', () => {
  it('show unfilled legal details as clearly marked placeholders', () => {
    renderAt('/privacy', <PrivacyPage />);
    if (LEGAL_DETAILS.COMPANY_LEGAL_NAME === null) {
      expect(screen.getAllByText('[Company legal name]').length).toBeGreaterThan(0);
    }
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeInTheDocument();
    for (const s of PRIVACY_POLICY.sections) expect(document.getElementById(s.id)).not.toBeNull();
  });

  it('cover the topics they must', () => {
    const privacy = PRIVACY_POLICY.sections.map((s) => s.id);
    expect(privacy).toEqual(
      expect.arrayContaining(['information-we-collect', 'ai-processing', 'third-party-integrations', 'storage-and-security', 'cookies', 'retention', 'your-rights', 'contact']),
    );
    const terms = TERMS.sections.map((s) => s.id);
    expect(terms).toEqual(
      expect.arrayContaining(['acceptance', 'accounts', 'responsibilities', 'acceptable-use', 'ai-outputs', 'third-party', 'ip', 'payment', 'availability', 'liability', 'termination', 'changes', 'contact']),
    );
  });

  it('never claim a certification', () => {
    const text = JSON.stringify([PRIVACY_POLICY, TERMS]);
    expect(text).not.toMatch(/SOC ?2|ISO ?27001|certified|GDPR[- ]compliant|HIPAA/i);
  });
});


// ---- pages render -------------------------------------------------------------------

describe('pages', () => {
  it('the home page tells the story, section by section', () => {
    renderAt('/', <HomePage />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Your business deserves more than an AI assistant.');
    for (const id of ['meet-haive', 'how-it-works', 'product', 'solutions', 'integrations', 'about']) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    expect(screen.getByRole('tablist', { name: 'How Haive works' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(5);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Explore Haive AI/ })).toHaveAttribute('href', '/product');
    expect(screen.getByRole('link', { name: 'Get Started' })).toHaveAttribute('href', '/register');
    expect(document.title).toContain('Haive AI');
  });

  it('the five steps can be chosen with the arrow keys', async () => {
    const user = userEvent.setup();
    renderAt('/', <HomePage />);
    const tabs = screen.getAllByRole('tab');
    tabs[0].focus();
    await user.keyboard('{ArrowRight}');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveFocus();
  });

  it('the product page has a section for every module', () => {
    renderAt('/product', <ProductPage />);
    for (const m of PRODUCT_MODULES) expect(document.getElementById(m.id), m.id).not.toBeNull();
    for (const id of ['architecture', 'voice', 'governance', 'security', 'faq']) expect(document.getElementById(id), id).not.toBeNull();
    expect(document.head.querySelector('link[rel="canonical"]')).toHaveAttribute('href', expect.stringMatching(/\/product$/));
  });
});
