import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { FiEye, FiX } from 'react-icons/fi';
import { useAuthStore } from '@/stores/authStore';
import { BRANDING_QUERY, brandingService } from '@/services/brandingService';
import { useBrandingApi } from './BrandingApiContext';
import { keepBrandText, loadBrandCopy, type BrandCopy } from './brandText';
import { applyBranding, assetSrc, isPrivateAssetPath } from './theme';
import type { EffectiveBranding } from './types';
import styles from './Branding.module.css';

// Which branding the app shows, and when:
//   signed out  → the branding of the hostname the browser is on (a verified
//                 custom domain), else HaiVE's — it only changes how the login
//                 page looks; signing in still decides access;
//   signed in   → the person's own organization's published branding, always,
//                 whatever the hostname;
//   previewing  → an administrator's draft, in this tab only, until they exit;
//   HaiVE admin → HaiVE's own look, whoever is signed in to the customer app in
//                 the same browser. The panel is HaiVE's: on an organization's or
//                 a partner's domain it doesn't exist (see AdminRoutes), and the
//                 page there keeps that domain's branding.
// The last branding seen for this hostname is remembered so a reload doesn't
// flash HaiVE's colours before the request returns.

interface BrandingContextValue {
  branding: EffectiveBranding | null;
  /** Whether this hostname is an organization's or a partner's own domain; undefined until known. Answered in the HaiVE admin area only. */
  onCustomDomain?: boolean;
  previewing: boolean;
  startPreview: (draft: EffectiveBranding) => void;
  stopPreview: () => void;
}

const BrandingContext = createContext<BrandingContextValue>({
  branding: null,
  previewing: false,
  startPreview: () => undefined,
  stopPreview: () => undefined,
});

const CACHE_KEY = 'haive:branding:';

function readCached(host: string): EffectiveBranding | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY + host);
    return raw ? (JSON.parse(raw) as EffectiveBranding) : null;
  } catch {
    return null;
  }
}

function writeCached(host: string, branding: EffectiveBranding) {
  try {
    localStorage.setItem(CACHE_KEY + host, JSON.stringify(branding));
  } catch {
    // Storage unavailable: the next load simply starts from HaiVE's look.
  }
}

/** HaiVE's own addresses: whatever isn't one may be an organization's domain. */
export function isPlatformHost(host: string): boolean {
  if (!host || host === 'localhost' || host.endsWith('.localhost') || /^[\d.]+$/.test(host)) return true;
  const own = import.meta.env.VITE_SITE_URL;
  if (!own) return true; // Not configured: never hold the page back.
  try {
    return host.replace(/^www\./, '') === new URL(own).hostname.replace(/^www\./, '');
  } catch {
    return true;
  }
}

/** How long a first visit to an organization's domain waits for its branding before showing HaiVE's. */
const FIRST_VISIT_WAIT_MS = 3000;

/** HaiVE's own admin area (routes match whatever the case). */
const ADMIN_AREA = /^\/admin-haive(\/|$)/i;

/** `apply` puts the branding's theme, title and icon on the page; the Dialer, with its own look, brings its own. */
export function BrandingProvider({ children, apply = applyBranding }: { children: ReactNode; apply?: (branding: EffectiveBranding | null) => void }) {
  const adminArea = ADMIN_AREA.test(useLocation().pathname);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  const [cached] = useState(() => readCached(host));
  const [preview, setPreview] = useState<EffectiveBranding | null>(null);

  const publicQuery = useQuery({
    queryKey: [BRANDING_QUERY, 'public', host],
    queryFn: () => brandingService.publicBranding(host),
    enabled: !isAuthenticated || adminArea,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const effectiveQuery = useQuery({
    queryKey: [BRANDING_QUERY, 'effective'],
    queryFn: () => brandingService.effective(),
    enabled: isAuthenticated && !adminArea,
    staleTime: 60_000,
    retry: 1,
  });

  // Unknown while loading. If the check fails, the panel opens as usual: a
  // branding fault must not lock HaiVE's own administrators out.
  const onCustomDomain = !adminArea || publicQuery.isPending ? undefined : publicQuery.data?.source === 'custom_domain';
  const live = adminArea
    ? onCustomDomain
      ? (publicQuery.data?.branding ?? null)
      : null
    : isAuthenticated
      ? (effectiveQuery.data ?? null)
      : (publicQuery.data?.branding ?? null);
  useEffect(() => {
    if (live) writeCached(host, live);
  }, [host, live]);

  // Signing out ends a preview: it belongs to the administrator's session.
  useEffect(() => {
    if (!isAuthenticated) setPreview(null);
  }, [isAuthenticated]);

  const branding = adminArea ? live : (preview ?? live ?? cached);
  // The first time a browser opens an organization's domain nothing is known yet:
  // a moment of blank page rather than a flash of HaiVE's name and colours.
  const [waited, setWaited] = useState(false);
  const holding = !branding && !adminArea && !waited && !isPlatformHost(host) && (isAuthenticated ? effectiveQuery : publicQuery).isPending;
  useEffect(() => {
    if (!holding) return undefined;
    const timer = window.setTimeout(() => setWaited(true), FIRST_VISIT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [holding]);
  // Nothing is put on the page until it is known whose it is, the tab's title included.
  const unknown = holding || (adminArea && onCustomDomain === undefined && !isPlatformHost(host));

  // The app's own sentences, fetched only where white label needs them.
  const [copy, setCopy] = useState<BrandCopy>();
  const whiteLabel = branding?.mode === 'white_label';
  useEffect(() => {
    if (whiteLabel && !copy) loadBrandCopy().then(setCopy, () => undefined);
  }, [whiteLabel, copy]);
  useLayoutEffect(() => {
    if (!unknown) apply(branding);
  }, [apply, branding, unknown]);
  useLayoutEffect(() => keepBrandText(branding, copy), [branding, copy]);

  const startPreview = useCallback((draft: EffectiveBranding) => setPreview(draft), []);
  const stopPreview = useCallback(() => setPreview(null), []);
  const value = useMemo(() => ({ branding, onCustomDomain, previewing: preview !== null, startPreview, stopPreview }), [branding, onCustomDomain, preview, startPreview, stopPreview]);

  return (
    <BrandingContext.Provider value={value}>
      {holding ? <div className={styles.holding} role="status" aria-label="Loading" /> : children}
      {preview && !adminArea && (
        <div className={styles.previewBanner} role="status">
          <FiEye aria-hidden />
          <span>
            Previewing your <strong>unpublished</strong> branding. Only you see this, in this tab.
          </span>
          <button type="button" className={styles.previewExit} onClick={stopPreview}>
            <FiX aria-hidden /> Exit preview
          </button>
        </div>
      )}
    </BrandingContext.Provider>
  );
}

export function useBranding(): BrandingContextValue {
  return useContext(BrandingContext);
}

/**
 * A branding image's src: published images load directly from the API; an
 * unpublished one (an administrator's preview) is fetched with the session and
 * shown from memory.
 */
export function useAssetSrc(path: string | undefined): string | undefined {
  const api = useBrandingApi();
  const privatePath = isPrivateAssetPath(path) ? path : undefined;
  const [objectUrl, setObjectUrl] = useState<string>();
  useEffect(() => {
    if (!privatePath) return undefined;
    let revoked = false;
    let url: string | undefined;
    const id = privatePath.split('/').slice(-2, -1)[0];
    api
      .assetObjectUrl(id)
      .then((u) => {
        if (revoked) URL.revokeObjectURL(u);
        else {
          url = u;
          setObjectUrl(u);
        }
      })
      .catch(() => setObjectUrl(undefined));
    return () => {
      revoked = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [privatePath, api]);
  if (!path) return undefined;
  return privatePath ? objectUrl : assetSrc(path);
}
