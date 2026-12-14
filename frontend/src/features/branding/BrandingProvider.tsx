import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FiEye, FiX } from 'react-icons/fi';
import { useAuthStore } from '@/stores/authStore';
import { BRANDING_QUERY, brandingService } from '@/services/brandingService';
import { useBrandingApi } from './BrandingApiContext';
import { applyBranding, assetSrc, isPrivateAssetPath } from './theme';
import type { EffectiveBranding } from './types';
import styles from './Branding.module.css';

// Which branding the app shows, and when:
//   signed out  → the branding of the hostname the browser is on (a verified
//                 custom domain), else HaiVE's — it only changes how the login
//                 page looks; signing in still decides access;
//   signed in   → the person's own organization's published branding, always,
//                 whatever the hostname;
//   previewing  → an administrator's draft, in this tab only, until they exit.
// The last branding seen for this hostname is remembered so a reload doesn't
// flash HaiVE's colours before the request returns.

interface BrandingContextValue {
  branding: EffectiveBranding | null;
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

export function BrandingProvider({ children }: { children: ReactNode }) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  const [cached] = useState(() => readCached(host));
  const [preview, setPreview] = useState<EffectiveBranding | null>(null);

  const publicQuery = useQuery({
    queryKey: [BRANDING_QUERY, 'public', host],
    queryFn: () => brandingService.publicBranding(host),
    enabled: !isAuthenticated,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const effectiveQuery = useQuery({
    queryKey: [BRANDING_QUERY, 'effective'],
    queryFn: () => brandingService.effective(),
    enabled: isAuthenticated,
    staleTime: 60_000,
    retry: 1,
  });

  const live = isAuthenticated ? (effectiveQuery.data ?? null) : (publicQuery.data?.branding ?? null);
  useEffect(() => {
    if (live) writeCached(host, live);
  }, [host, live]);

  // Signing out ends a preview: it belongs to the administrator's session.
  useEffect(() => {
    if (!isAuthenticated) setPreview(null);
  }, [isAuthenticated]);

  const branding = preview ?? live ?? cached;
  useLayoutEffect(() => {
    applyBranding(branding);
  }, [branding]);

  const startPreview = useCallback((draft: EffectiveBranding) => setPreview(draft), []);
  const stopPreview = useCallback(() => setPreview(null), []);
  const value = useMemo(() => ({ branding, previewing: preview !== null, startPreview, stopPreview }), [branding, preview, startPreview, stopPreview]);

  return (
    <BrandingContext.Provider value={value}>
      {children}
      {preview && (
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
