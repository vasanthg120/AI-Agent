import type { CSSProperties } from 'react';
import { useAssetSrc } from '@/features/branding/BrandingProvider';
import { themeVariables } from '@/features/branding/theme';
import type { BrandTheme, BrandingMode } from '@/features/branding/types';
import styles from './Branding.module.css';

export const draftAssetPath = (id?: string) => (id ? `/v1/branding/assets/${id}/preview` : undefined);

// A miniature of the app with the draft's theme applied to this box only (the
// same CSS variables the theme engine sets on the whole page when published).
export function BrandPreview({
  theme,
  mode,
  name,
  tagline,
  logoId,
  logoDarkId,
  showPoweredBy,
}: {
  theme: BrandTheme;
  mode: BrandingMode;
  name: string;
  tagline?: string;
  logoId?: string;
  logoDarkId?: string;
  showPoweredBy: boolean;
}) {
  const vars = themeVariables(theme) as CSSProperties;
  const sidebarDark = theme.sidebarStyle === 'dark';
  const logo = useAssetSrc(draftAssetPath(mode === 'haive' ? undefined : sidebarDark ? (logoDarkId ?? logoId) : logoId));
  const label = mode === 'haive' ? 'HaiVE' : name || 'Your company';

  return (
    <div className={styles.preview} style={vars} aria-label="Live preview of the draft branding">
      <div
        className={styles.previewSidebar}
        style={sidebarDark ? { background: '#0a0a0a', color: '#e1ded4' } : { background: theme.palette.surface, color: theme.palette.text, borderRight: `1px solid ${theme.palette.border}` }}
      >
        <div className={styles.previewLogo}>
          {mode === 'haive' ? (
            <img src="/haive-logo.png" alt="" />
          ) : logo ? (
            <img src={logo} alt="" />
          ) : (
            <span className={styles.previewInitial}>{label.charAt(0).toUpperCase()}</span>
          )}
        </div>
        <span className={`${styles.previewNav} ${styles.previewNavActive}`} />
        <span className={styles.previewNav} />
        <span className={styles.previewNav} />
        <span className={styles.previewNav} style={{ width: '70%' }} />
      </div>
      <div className={styles.previewMain}>
        <div>
          <p className={styles.previewTitle}>{mode === 'haive' ? 'HaiVE AI' : label}</p>
          {mode !== 'haive' && tagline && <p className={styles.previewTagline}>{tagline}</p>}
        </div>
        <div className={styles.previewCard}>
          <span className={styles.previewCardText}>3 deals need a follow-up today. Your AI agents drafted the replies.</span>
          <div className={styles.previewButtons}>
            <span className={styles.previewButton}>Review drafts</span>
            <span className={`${styles.previewButton} ${styles.previewButtonGhost}`}>Later</span>
          </div>
          <span className={styles.previewLink}>Open pipeline →</span>
        </div>
        <div className={styles.previewCard}>
          <span className={styles.previewCardText}>Revenue this month</span>
          <strong style={{ fontSize: 18 }}>$48,200</strong>
        </div>
        <span className={styles.previewFooter}>
          {mode === 'co_branded' ? 'with HaiVE' : mode === 'white_label' && showPoweredBy ? 'Powered by HaiVE' : ' '}
        </span>
      </div>
    </div>
  );
}
