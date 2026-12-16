import { lazy } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ROUTES } from '@/constants/routes';
import { useBranding } from '@/features/branding/BrandingProvider';
import { useAuthStore } from '@/stores/authStore';
import { homePath } from '@/utils/access';
import { MARKETING_ROUTES } from './content/site';

const MarketingLayout = lazy(() => import('./components/MarketingLayout').then((m) => ({ default: m.MarketingLayout })));

/**
 * The public website's route. At "/": someone signed in lands on their home,
 * as always (Haive's Home; an AI-role account: its chat), and an
 * organization's own white-label or co-branded domain opens on its sign-in
 * page, never on HaiVE's website. Everyone else, and every other website page,
 * gets the website.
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
  return <MarketingLayout />;
}
