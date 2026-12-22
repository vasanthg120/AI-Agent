import clsx from 'clsx';
import { useAssetSrc, useBranding } from '@/features/branding/BrandingProvider';
import { useLoadedImage } from '@/features/branding/useLoadedImage';
import styles from './Logo.module.css';

export interface LogoProps {
  className?: string;
  /** What the logo sits on: a dark surface uses the organization's logo for dark backgrounds, when it has one. */
  surface?: 'light' | 'dark';
  /** Where it is shown, for "Powered by HaiVE" placement (sidebar or login). */
  placement?: 'sidebar' | 'login';
}

// The product mark everywhere it appears. HaiVE's own unless the organization
// has published branding: co-branded shows the organization's identity with
// HaiVE credited; white-label shows only the organization's (with "Powered by
// HaiVE" where its plan or choice keeps it).
export function Logo({ className, surface = 'light', placement }: LogoProps) {
  const { branding } = useBranding();
  const mode = branding?.mode ?? 'haive';
  const orgLogoPath = surface === 'dark' ? (branding?.assets.logoDarkUrl ?? branding?.assets.logoUrl) : branding?.assets.logoUrl;
  const { src: orgLogo, onError } = useLoadedImage(useAssetSrc(orgLogoPath));
  const showPoweredBy =
    !!branding?.attribution.showPoweredBy &&
    mode === 'white_label' &&
    (!placement || branding.attribution.placement === 'both' || branding.attribution.placement === placement);

  if (mode === 'haive' || !branding) {
    return (
      <span className={clsx(styles.logo, className)}>
        <img src="/haive-logo.png" alt="" className={styles.mark} />
        <span className={styles.wordmark}>HaiVE</span>
        {/* HaiVE-branded organizations may still show their own logo beside HaiVE's. */}
        {orgLogo && <img src={orgLogo} alt={branding?.companyName ?? ''} onError={onError} className={clsx(styles.orgLogo, styles.besideLogo)} />}
      </span>
    );
  }

  // Co-branding names the company next to HaiVE; white label names its product.
  const name = mode === 'co_branded' ? (branding.companyName ?? branding.applicationName) : branding.applicationName;
  const identity = orgLogo ? (
    <img src={orgLogo} alt={name} onError={onError} className={styles.orgLogo} />
  ) : (
    <>
      <span className={styles.initial} aria-hidden>
        {name.trim().charAt(0).toUpperCase()}
      </span>
      <span className={styles.wordmark}>{name}</span>
    </>
  );

  return (
    <span className={clsx(styles.logo, styles.branded, surface === 'dark' && styles.onDark, className)}>
      <span className={styles.identity}>{identity}</span>
      {mode === 'co_branded' && (
        <span className={styles.coBrand} data-brand-keep>
          <span className={styles.coBrandWith}>with</span>
          <img src="/haive-logo.png" alt="" className={styles.coBrandMark} />
          <span className={styles.coBrandName}>HaiVE</span>
        </span>
      )}
      {showPoweredBy && <span className={styles.poweredBy} data-brand-keep>Powered by HaiVE</span>}
    </span>
  );
}
