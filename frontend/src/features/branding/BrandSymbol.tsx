import { useAssetSrc, useBranding } from './BrandingProvider';
import { useLoadedImage } from './useLoadedImage';

/**
 * The small square mark for buttons and the assistant's avatar: HaiVE's, or in
 * white label the organization's favicon, else its initial in its own colour.
 * (The full logo is usually too wide to read at this size.)
 */
export function BrandSymbol({ className, size, platformSrc = '/haive-logo.png' }: { className?: string; size?: number; platformSrc?: string }) {
  const { branding } = useBranding();
  const whiteLabel = branding?.mode === 'white_label';
  const favicon = useLoadedImage(useAssetSrc(whiteLabel ? branding.assets.faviconUrl : undefined));
  const shared = { className, width: size, height: size };
  if (!whiteLabel) return <img src={platformSrc} alt="" draggable={false} {...shared} />;
  if (favicon.src) return <img src={favicon.src} alt="" draggable={false} onError={favicon.onError} {...shared} style={{ objectFit: 'contain' }} />;
  return (
    <svg viewBox="0 0 32 32" aria-hidden focusable="false" {...shared}>
      <rect width="32" height="32" rx="8" fill="var(--brand-accent-primary)" />
      <text x="16" y="17" textAnchor="middle" dominantBaseline="central" fontSize="19" fontWeight="800" fill="var(--color-text-inverse)">
        {branding.applicationName.trim().charAt(0).toUpperCase()}
      </text>
    </svg>
  );
}
