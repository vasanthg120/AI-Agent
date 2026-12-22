import { lazy, useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ROUTES } from '@/constants/routes';
import { useBranding } from '@/features/branding/BrandingProvider';
import { legalLinks } from '@/features/branding/theme';
import { useAuthStore } from '@/stores/authStore';
import { homePath } from '@/utils/access';
import { MARKETING_ROUTES } from './content/site';

const MarketingLayout = lazy(() => import('./components/MarketingLayout').then((m) => ({ default: m.MarketingLayout })));

/**
 * The public website's route. At "/": someone signed in lands on their home,
 * as always (Haive's Home; an AI-role account: its chat), and an
 * organization's own white-label or co-branded domain opens on its sign-in
 * page, never on HaiVE's website. White label shows none of the website's other
 * pages either: its legal pages are the organization's own. Everyone else, and
 * every other website page, gets the website.
 */
export function MarketingGate() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const user = useAuthStore((state) => state.user);
  const { branding } = useBranding();
  const { pathname } = useLocation();
  if (pathname === MARKETING_ROUTES.home) {
    if (isAuthenticated) return <Navigate to={homePath(user)} replace />;
    if (branding && branding.mode !== 'haive') return <Navigate to={ROUTES.login} replace />;
  }
  if (branding?.mode === 'white_label') {
    const page = pathname === MARKETING_ROUTES.privacy ? 'Privacy' : pathname === MARKETING_ROUTES.terms ? 'Terms' : null;
    const own = legalLinks(branding).find((l) => l.label === page);
    if (own) return <LeaveTo href={own.href} />;
    return <Navigate to={isAuthenticated ? homePath(user) : ROUTES.login} replace />;
  }
  return <MarketingLayout />;
}

function LeaveTo({ href }: { href: string }) {
  useEffect(() => window.location.replace(href), [href]);
  return null;
}
