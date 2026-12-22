import { Suspense, type ReactNode } from 'react';
import { Link, Outlet } from 'react-router-dom';
import { MotionConfig } from 'framer-motion';
import clsx from 'clsx';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { MARKETING_ROUTES } from '../content/site';
import { ScrollManager } from './ScrollManager';
import { SiteFooter } from './SiteFooter';
import { SiteHeader } from './SiteHeader';
import mk from '../marketing.module.css';

function PageError(retry: () => void) {
  return (
    <section className={mk.pageHero}>
      <div className={clsx(mk.container, mk.pageHeroInner)}>
        <h1 className={mk.h2}>Something went wrong on this page.</h1>
        <p className={mk.lead}>Please try again, or head back to the home page.</p>
        <div className={mk.ctaRow}>
          <button type="button" className={clsx(mk.btn, mk.btnPrimary)} onClick={retry}>
            Try again
          </button>
          <Link to={MARKETING_ROUTES.home} className={clsx(mk.btn, mk.btnGhostDark)}>
            Go home
          </Link>
        </div>
      </div>
    </section>
  );
}

/**
 * The public website's frame: header, page, footer. Entirely separate from the
 * signed-in AppLayout; it never needs a session.
 */
export function MarketingLayout({ children }: { children?: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <div className={mk.root}>
        <a href="#main" className={mk.skip}>
          Skip to content
        </a>
        <ScrollManager />
        <SiteHeader />
        <main id="main" className={mk.main} tabIndex={-1}>
          <ErrorBoundary fallback={PageError}>
            {/* A page still loading keeps the header and footer in place. */}
            <Suspense fallback={<div className={mk.pageHero} style={{ minHeight: '70vh' }} aria-busy="true" />}>
              {children ?? <Outlet />}
            </Suspense>
          </ErrorBoundary>
        </main>
        <SiteFooter />
      </div>
    </MotionConfig>
  );
}
