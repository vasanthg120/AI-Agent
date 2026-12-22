import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  FiBell,
  FiCheckCircle,
  FiChevronDown,
  FiGrid,
  FiInfo,
  FiLogIn,
  FiMaximize2,
  FiMenu,
  FiMonitor,
  FiSearch,
  FiSmartphone,
  FiTrendingDown,
  FiTrendingUp,
} from 'react-icons/fi';
import { Modal } from '@/components/ui';
import { useAssetSrc } from '@/features/branding/BrandingProvider';
import { NAV_GROUPS } from '@/constants/navigation';
import { brandText, previewTheme, readableTextOn, sidebarColor, themeVariables } from '@/features/branding/theme';
import type { BrandingCapabilities, BrandingConfig } from '@/features/branding/types';
import { Segmented } from './ThemeEditor';
import styles from './Preview.module.css';

export const draftAssetPath = (id?: string) => (id ? `/v1/branding/assets/${id}/preview` : undefined);

export type PreviewView = 'app' | 'signin' | 'components';
type Device = 'desktop' | 'mobile';

const DESIGN_WIDTH: Record<Device, number> = { desktop: 1120, mobile: 390 };

// The draft as people would see it, with the plan applied: a real-size mock of the
// app, the sign-in page and the component set, scaled to fit. The draft's theme is
// applied to this box only, as the same CSS variables the theme engine sets on the
// whole page when it is published, so every control reacts to the editor at once.
export function BrandPreview({ draft, caps, defaultView = 'app', large = false }: { draft: BrandingConfig; caps: BrandingCapabilities; defaultView?: PreviewView; large?: boolean }) {
  const [view, setView] = useState<PreviewView>(defaultView);
  const [device, setDevice] = useState<Device>('desktop');
  const [expanded, setExpanded] = useState(false);
  const model = usePreviewModel(draft, caps);

  return (
    <section className={clsx(styles.previewShell, large && styles.previewShellLarge)} data-brand-keep aria-label="Live preview of the draft branding">
      <div className={styles.toolbar}>
        <Segmented<PreviewView>
          label="What to preview"
          value={view}
          onChange={setView}
          options={[
            { value: 'app', label: 'App', icon: <FiGrid /> },
            { value: 'signin', label: 'Sign-in', icon: <FiLogIn /> },
            { value: 'components', label: 'Components', icon: <FiCheckCircle /> },
          ]}
        />
        <div className={styles.toolbarEnd}>
          <Segmented<Device>
            label="Screen size"
            value={device}
            onChange={setDevice}
            options={[
              { value: 'desktop', label: 'Desktop', icon: <FiMonitor /> },
              { value: 'mobile', label: 'Mobile', icon: <FiSmartphone /> },
            ]}
          />
          {!large && (
            <button type="button" className={styles.iconButton} onClick={() => setExpanded(true)} aria-label="Open a larger preview" title="Open a larger preview">
              <FiMaximize2 />
            </button>
          )}
        </div>
      </div>

      <ScaledStage width={DESIGN_WIDTH[device]} device={device}>
        <div className={styles.mockRoot} style={model.vars}>
          {view === 'app' && <AppMock model={model} mobile={device === 'mobile'} />}
          {view === 'signin' && <SignInMock model={model} mobile={device === 'mobile'} />}
          {view === 'components' && <ComponentsMock mobile={device === 'mobile'} />}
        </div>
      </ScaledStage>

      {model.notes.length > 0 && (
        <ul className={styles.notes}>
          {model.notes.map((n) => (
            <li key={n}>
              <FiInfo aria-hidden /> {n}
            </li>
          ))}
        </ul>
      )}

      {!large && (
        <Modal open={expanded} onClose={() => setExpanded(false)} title="Branding preview" description="The draft with your plan applied. Nothing here is live until you publish." maxWidth={1280}>
          <BrandPreview draft={draft} caps={caps} defaultView={view} large />
        </Modal>
      )}
    </section>
  );
}

// ---- what the preview shows -------------------------------------------------------------

interface PreviewModel {
  vars: CSSProperties;
  name: string;
  tagline?: string;
  logo?: string;
  logoOnDark?: string;
  sidebarDark: boolean;
  credit?: string;
  creditInSidebar: boolean;
  creditOnLogin: boolean;
  welcomeTitle: string;
  welcomeMessage: string;
  loginImage?: string;
  support: BrandingConfig['support'];
  nav: { id: string; label: string; items: { id: string; label: string; Icon: (props: { className?: string }) => ReactNode }[] }[];
  notes: string[];
}

function usePreviewModel(draft: BrandingConfig, caps: BrandingCapabilities): PreviewModel {
  const branded = draft.mode !== 'haive';
  const theme = useMemo(() => previewTheme(draft.theme, draft.mode, caps.customTheme), [draft.theme, draft.mode, caps.customTheme]);
  const vars = useMemo(() => themeVariables(theme) as CSSProperties, [theme]);
  const sidebarDark = readableTextOn(sidebarColor(theme)) === '#ffffff';
  const logo = useAssetSrc(draftAssetPath(branded ? draft.assets.logo : undefined));
  const logoDark = useAssetSrc(draftAssetPath(branded ? draft.assets.logoDark : undefined));
  const loginImage = useAssetSrc(draftAssetPath(branded && caps.customOnboarding ? draft.assets.loginImage : undefined));

  const name = draft.mode === 'haive' ? 'HaiVE AI' : (draft.mode === 'white_label' ? draft.applicationName || draft.companyName : draft.companyName || draft.applicationName) || 'Your brand';
  const showPowered = draft.mode === 'white_label' && (draft.attribution.showPoweredBy || !caps.removeAttribution);
  const credit = draft.mode === 'co_branded' ? 'with HaiVE' : showPowered ? 'Powered by HaiVE' : undefined;
  const placement = draft.attribution.placement;

  const nav = useMemo(() => {
    const hidden = new Set(draft.navigation.hidden);
    // White label puts the product name where the menu says Haive, as the app does.
    const label = (id: string, fallback: string) => draft.navigation.labels[id]?.trim() || brandText(fallback, { mode: draft.mode, applicationName: name });
    return NAV_GROUPS.slice(0, 3)
      .map((g) => ({
        id: g.id,
        label: label(g.id, g.label ?? ''),
        items: g.items
          .filter((i) => !hidden.has(i.id))
          .slice(0, 4)
          .map((i) => ({ id: i.id, label: label(i.id, i.label), Icon: i.icon as PreviewModel['nav'][number]['items'][number]['Icon'] })),
      }))
      .filter((g) => g.items.length > 0);
  }, [draft.navigation, draft.mode, name]);

  const notes: string[] = [];
  if (draft.mode === 'haive') notes.push('HaiVE-branded mode shows HaiVE’s look with your primary colour. Choose Co-branded or White label to use your own name, logo and theme.');
  else if (!caps.customTheme) notes.push('Your plan applies the primary colour only, so other theme settings are shown with HaiVE’s values.');
  if (branded && !draft.assets.logo) notes.push('No logo uploaded yet: your initial is shown instead.');

  const onboarding = branded && caps.customOnboarding;
  return {
    vars,
    name,
    tagline: branded ? draft.tagline : undefined,
    logo: draft.mode === 'haive' ? '/haive-logo.png' : logo,
    logoOnDark: draft.mode === 'haive' ? '/haive-logo.png' : (logoDark ?? logo),
    sidebarDark,
    credit,
    creditInSidebar: !!credit && placement !== 'login',
    creditOnLogin: !!credit && placement !== 'sidebar',
    welcomeTitle: (onboarding && draft.welcome.title) || (branded ? name : `Welcome to ${name}`),
    welcomeMessage: (onboarding && draft.welcome.message) || draft.tagline || 'Your AI workforce for sales, service and operations.',
    loginImage,
    support: branded ? draft.support : undefined,
    nav,
    notes,
  };
}

// ---- scaling ------------------------------------------------------------------------------

/** Lays the mock out at its real width and scales it down to the space available. */
function ScaledStage({ width, device, children }: { width: number; device: Device; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ available: width, height: 0 });

  useLayoutEffect(() => {
    const measure = () => setSize({ available: outer.current?.clientWidth ?? width, height: inner.current?.offsetHeight ?? 0 });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    if (outer.current) observer.observe(outer.current);
    if (inner.current) observer.observe(inner.current);
    return () => observer.disconnect();
  }, [width]);

  // A phone gets a 6px bezel on each side.
  const bezel = device === 'mobile' ? 12 : 0;
  const scale = Math.min(1, Math.max(0.1, (size.available - bezel) / width));
  return (
    <div ref={outer} className={clsx(styles.stage, device === 'mobile' && styles.stageMobile)}>
      <div
        className={clsx(styles.frame, device === 'mobile' && styles.phone)}
        style={{ width: width * scale + bezel, height: size.height ? size.height * scale + bezel : undefined }}
      >
        <div ref={inner} style={{ width, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
          {children}
        </div>
      </div>
    </div>
  );
}

// ---- the mocks -----------------------------------------------------------------------------

function BrandMark({ model, dark, size = 30 }: { model: PreviewModel; dark: boolean; size?: number }) {
  const src = dark ? model.logoOnDark : model.logo;
  if (src) return <img className={styles.logoImg} src={src} alt="" style={{ maxHeight: size }} />;
  return (
    <span className={styles.initial} style={{ width: size, height: size }}>
      {model.name.charAt(0).toUpperCase()}
    </span>
  );
}

function AppMock({ model, mobile }: { model: PreviewModel; mobile: boolean }) {
  const firstItem = model.nav[0]?.items[0];
  return (
    <div className={clsx(styles.app, mobile && styles.appMobile)}>
      {!mobile && (
        <aside className={styles.sidebar}>
          <div className={styles.sidebarBrand}>
            <BrandMark model={model} dark={model.sidebarDark} />
            {!model.logo && <strong>{model.name}</strong>}
          </div>
          <nav className={styles.nav}>
            {model.nav.map((group) => (
              <div key={group.id} className={styles.navGroup}>
                {group.label && (
                  <span className={styles.navGroupLabel}>
                    {group.label} <FiChevronDown aria-hidden />
                  </span>
                )}
                {group.items.map((item) => (
                  <span key={item.id} className={clsx(styles.navItem, item.id === firstItem?.id && styles.navItemActive)}>
                    <item.Icon className={styles.navIcon} />
                    {item.label}
                  </span>
                ))}
              </div>
            ))}
          </nav>
          <div className={styles.sidebarFoot}>
            <span className={styles.userChip}>
              <span className={styles.avatar}>AM</span>
              <span>
                <strong>Alex Morgan</strong>
                <small>Admin</small>
              </span>
            </span>
            {model.creditInSidebar && <span className={styles.credit}>{model.credit}</span>}
          </div>
        </aside>
      )}
      <div className={styles.main}>
        <header className={styles.topbar}>
          {mobile ? (
            <>
              <FiMenu className={styles.topIcon} />
              <BrandMark model={model} dark={false} size={24} />
              <span className={styles.avatar}>AM</span>
            </>
          ) : (
            <>
              <span className={styles.pageTitle}>{firstItem?.label ?? 'Home'}</span>
              <span className={styles.search}>
                <FiSearch /> Search customers, deals, tasks…
              </span>
              <FiBell className={styles.topIcon} />
              <span className={styles.avatar}>AM</span>
            </>
          )}
        </header>
        <div className={styles.content}>
          <div>
            <h1 className={styles.h1}>Good morning, Alex</h1>
            <p className={styles.muted}>{model.tagline || 'Here’s what your AI agents did overnight.'}</p>
          </div>
          <div className={styles.kpis}>
            <Kpi label="Revenue this month" value="$48,200" trend="+12.4%" up />
            <Kpi label="Open deals" value="36" trend="+4" up />
            <Kpi label="Overdue tasks" value="3" trend="-2" />
          </div>
          <section className={styles.card}>
            <div className={styles.cardHead}>
              <strong className={styles.h2}>Follow-ups for today</strong>
              <span className={styles.link}>View all →</span>
            </div>
            <div className={styles.table}>
              {[
                ['Northwind Traders', 'Proposal', 'warning', '$12,400'],
                ['Contoso Ltd', 'Won', 'success', '$8,900'],
                ['Fabrikam Inc', 'At risk', 'danger', '$15,750'],
              ].map(([who, stage, tone, amount]) => (
                <div key={who} className={styles.tableRow}>
                  <span className={styles.cellStrong}>{who}</span>
                  <span className={clsx(styles.badge, styles[`badge_${tone}`])}>{stage}</span>
                  <span className={styles.cellNum}>{amount}</span>
                </div>
              ))}
            </div>
            <div className={styles.alert}>
              <FiInfo aria-hidden /> Your AI agents drafted 3 replies. Review them before they’re sent.
            </div>
            <div className={styles.buttons}>
              <span className={clsx(styles.btn, styles.btnPrimary)}>Review drafts</span>
              <span className={clsx(styles.btn, styles.btnSecondary)}>Assign</span>
              <span className={clsx(styles.btn, styles.btnGhost)}>Later</span>
            </div>
          </section>
          {mobile && model.creditInSidebar && <span className={styles.credit}>{model.credit}</span>}
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, value, trend, up }: { label: string; value: string; trend: string; up?: boolean }) {
  return (
    <div className={styles.kpi}>
      <span className={styles.muted}>{label}</span>
      <strong className={styles.kpiValue}>{value}</strong>
      <span className={clsx(styles.trend, up ? styles.trendUp : styles.trendDown)}>
        {up ? <FiTrendingUp aria-hidden /> : <FiTrendingDown aria-hidden />} {trend}
      </span>
    </div>
  );
}

function SignInMock({ model, mobile }: { model: PreviewModel; mobile: boolean }) {
  const legal = model.support?.privacyUrl || model.support?.termsUrl;
  return (
    <div className={clsx(styles.signin, mobile && styles.signinMobile)}>
      {!mobile && (
        <div className={styles.authPanel} style={model.loginImage ? { backgroundImage: `linear-gradient(rgba(0,0,0,.45), rgba(0,0,0,.55)), url(${model.loginImage})` } : undefined}>
          <BrandMark model={model} dark size={38} />
          <div className={styles.authCopy}>
            <h2 className={styles.authTitle}>{model.welcomeTitle}</h2>
            <p>{model.welcomeMessage}</p>
          </div>
          <ul className={styles.authPoints}>
            <li>AI agents that follow up for you</li>
            <li>Every customer conversation in one place</li>
          </ul>
        </div>
      )}
      <div className={styles.authForm}>
        {mobile && <BrandMark model={model} dark={false} size={34} />}
        <h2 className={styles.h1}>Sign in to {model.name}</h2>
        <p className={styles.muted}>Use your work email to continue.</p>
        <label className={styles.field}>
          <span>Email</span>
          <span className={clsx(styles.input, styles.inputFocus)}>alex@northwind.com</span>
        </label>
        <label className={styles.field}>
          <span>Password</span>
          <span className={styles.input}>••••••••••</span>
        </label>
        <span className={styles.linkRight}>Forgot password?</span>
        <span className={clsx(styles.btn, styles.btnPrimary, styles.btnBlock)}>Sign in</span>
        {model.creditOnLogin && <span className={styles.creditCenter}>{model.credit}</span>}
        {legal && (
          <span className={styles.legal}>
            {model.support?.privacyUrl && <span>Privacy</span>}
            {model.support?.termsUrl && <span>Terms</span>}
          </span>
        )}
      </div>
    </div>
  );
}

function ComponentsMock({ mobile }: { mobile: boolean }) {
  return (
    <div className={clsx(styles.components, mobile && styles.componentsMobile)}>
      <section className={styles.card}>
        <strong className={styles.h2}>Buttons</strong>
        <div className={styles.buttons}>
          <span className={clsx(styles.btn, styles.btnPrimary)}>Primary</span>
          <span className={clsx(styles.btn, styles.btnSecondary)}>Secondary</span>
          <span className={clsx(styles.btn, styles.btnGhost)}>Ghost</span>
          <span className={clsx(styles.btn, styles.btnDanger)}>Delete</span>
        </div>
      </section>
      <section className={styles.card}>
        <strong className={styles.h2}>Badges & status</strong>
        <div className={styles.buttons}>
          {['neutral', 'accent', 'success', 'warning', 'danger', 'info'].map((tone) => (
            <span key={tone} className={clsx(styles.badge, styles[`badge_${tone}`])}>
              {tone[0].toUpperCase() + tone.slice(1)}
            </span>
          ))}
        </div>
      </section>
      <section className={styles.card}>
        <strong className={styles.h2}>Form</strong>
        <label className={styles.field}>
          <span>Company</span>
          <span className={styles.input}>Northwind Traders</span>
        </label>
        <label className={styles.field}>
          <span>Work email</span>
          <span className={clsx(styles.input, styles.inputFocus)}>alex@northwind</span>
        </label>
        <label className={styles.field}>
          <span>Phone</span>
          <span className={clsx(styles.input, styles.inputError)}>12</span>
          <small className={styles.errorText}>Enter a full phone number.</small>
        </label>
        <span className={styles.switchRow}>
          <span className={clsx(styles.switch, styles.switchOn)} /> Email me a daily summary
        </span>
      </section>
      <section className={styles.card}>
        <strong className={styles.h2}>Tabs & alerts</strong>
        <div className={styles.tabs}>
          <span className={clsx(styles.tab, styles.tabActive)}>Overview</span>
          <span className={styles.tab}>Activity</span>
          <span className={styles.tab}>Files</span>
        </div>
        <div className={clsx(styles.alert, styles.alertSuccess)}>
          <FiCheckCircle aria-hidden /> Branding published to everyone.
        </div>
        <div className={clsx(styles.alert, styles.alertDanger)}>
          <FiInfo aria-hidden /> The payment failed. Update the card on file.
        </div>
      </section>
      <section className={clsx(styles.card, styles.typeScale)}>
        <strong className={styles.h2}>Typography</strong>
        <span className={styles.h1}>Heading one</span>
        <span className={styles.h2}>Heading two</span>
        <span>Body text reads like this, at your base size.</span>
        <span className={styles.muted}>Secondary text for hints and timestamps.</span>
        <span className={styles.link}>A link to somewhere</span>
      </section>
    </div>
  );
}
