import { assetSrc, contrastRatio, isPrivateAssetPath, mixHex, readableTextOn } from '@/features/branding/theme';
import type { EffectiveBranding } from '@/features/branding/types';

// The organization's branding on the Dialer. It keeps the Dialer's own look (its
// light and dark sets follow the phone) and takes the brand's colour, name and icon:
// on the page, in the browser tab, and in what gets installed on the home screen.

const DARK_PAGE = '#0b0b0c';

/** The colour moved towards black or white until text in it reads (AA) on the page. */
function readableShade(color: string, page: string, towards: string): string {
  let shade = color;
  for (let weight = 0.9; contrastRatio(shade, page) < 4.5 && weight > 0; weight -= 0.1) shade = mixHex(color, towards, weight);
  return shade;
}

/** The variables dialer.css reads under :root[data-dialer-brand]. */
export function dialerVariables(primary: string): Record<string, string> {
  const dark = readableShade(primary, DARK_PAGE, '#ffffff');
  return {
    '--dialer-brand': primary,
    '--dialer-brand-text': readableTextOn(primary),
    '--dialer-brand-ink': readableShade(primary, '#ffffff', '#000000'),
    '--dialer-brand-dark': dark,
    '--dialer-brand-dark-text': readableTextOn(dark),
  };
}

const HEX = /^#[0-9a-f]{6}$/i;
const VARIABLES = Object.keys(dialerVariables('#000000'));

export function applyDialerBranding(branding: EffectiveBranding | null): void {
  const root = document.documentElement;
  const primary = branding?.theme.palette.primary;
  if (branding?.customized && primary && HEX.test(primary)) {
    for (const [name, value] of Object.entries(dialerVariables(primary))) root.style.setProperty(name, value);
    root.dataset.dialerBrand = '';
  } else {
    for (const name of VARIABLES) root.style.removeProperty(name);
    delete root.dataset.dialerBrand;
  }
  root.dataset.brandMode = branding?.mode ?? 'haive';

  document.title = `${dialerBrandName(branding)} Dialer`;
  void brandInstall(branding?.mode === 'white_label' ? branding : null);
}

export function dialerBrandName(branding: EffectiveBranding | null): string {
  if (branding?.mode === 'white_label') return branding.applicationName;
  return (branding?.mode === 'co_branded' && branding.companyName) || 'HaiVE';
}

// ---- the home screen: icons, name and launch screen ------------------------------------

/** The page's own <head> entries, put back when white label ends. */
let platformHead: { icons: HTMLLinkElement[]; manifest: string; splash: HTMLLinkElement[] } | undefined;
let latest = 0;
let manifestUrl: string | undefined;

const links = (rel: string) => [...document.head.querySelectorAll<HTMLLinkElement>(`link[rel="${rel}"]`)];

async function brandInstall(branding: EffectiveBranding | null): Promise<void> {
  const turn = ++latest;
  const manifest = links('manifest')[0];
  if (!manifest) return;
  if (!branding && !platformHead) return; // HaiVE's own, as the page came.
  platformHead ??= { icons: [...links('icon'), ...links('apple-touch-icon')], manifest: manifest.getAttribute('href')!, splash: links('apple-touch-startup-image') };
  const { icons, splash } = platformHead;
  // HaiVE's icon is drawn on its launch screens: without them a phone shows a plain one.
  for (const link of splash) if (branding) link.remove();
  else document.head.append(link);

  if (!branding) {
    document.head.querySelectorAll('[data-dialer-brand-icon]').forEach((el) => el.remove());
    document.head.append(...icons);
    manifest.href = platformHead.manifest;
    return;
  }

  for (const link of icons) link.remove();
  const drawn = await drawIcons(branding);
  if (turn !== latest || !drawn) return;
  document.head.querySelectorAll('[data-dialer-brand-icon]').forEach((el) => el.remove());
  for (const [rel, href] of [['icon', drawn[192]], ['apple-touch-icon', drawn[192]]]) {
    const link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    link.dataset.dialerBrandIcon = '';
    document.head.append(link);
  }
  if (manifestUrl) URL.revokeObjectURL(manifestUrl);
  manifestUrl = URL.createObjectURL(new Blob([JSON.stringify(brandedManifest(branding, drawn, window.location.origin))], { type: 'application/manifest+json' }));
  manifest.href = manifestUrl;
}

/** What installing the Dialer adds to the home screen. Addresses are absolute: the manifest is made in the page, and has none of its own to resolve against. */
export function brandedManifest(branding: EffectiveBranding, icons: Record<192 | 512, string>, origin: string) {
  return {
    id: `${origin}/dialer/`,
    name: `${branding.applicationName} Dialer`,
    short_name: 'Dialer',
    description: 'Place recorded calls that are transcribed, scored and summarised.',
    lang: 'en',
    start_url: `${origin}/dialer/?source=home-screen`,
    scope: `${origin}/dialer/`,
    display: 'standalone',
    orientation: 'portrait',
    theme_color: '#ffffff',
    background_color: '#ffffff',
    icons: ([192, 512] as const).flatMap((size) => ['any', 'maskable'].map((purpose) => ({ src: icons[size], sizes: `${size}x${size}`, type: 'image/png', purpose }))),
    shortcuts: [{ name: 'New call', short_name: 'New call', url: `${origin}/dialer/?action=new-call` }],
  };
}

/** The brand's icon (its favicon, else its initial in its colour) at the sizes phones ask for; null where nothing can be drawn. */
async function drawIcons(branding: EffectiveBranding): Promise<Record<192 | 512, string> | null> {
  const path = branding.assets.faviconUrl;
  const picture = path && !isPrivateAssetPath(path) ? await loadImage(assetSrc(path)) : null;
  try {
    return { 192: drawIcon(192, branding, picture), 512: drawIcon(512, branding, picture) };
  } catch {
    return null;
  }
}

function drawIcon(size: number, branding: EffectiveBranding, picture: HTMLImageElement | null): string {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const draw = canvas.getContext('2d')!;
  const { primary } = branding.theme.palette;
  draw.fillStyle = picture ? '#ffffff' : primary;
  draw.fillRect(0, 0, size, size);
  if (picture) {
    // Inside the middle 72%: phones crop icons to a circle or a rounded square.
    const scale = (size * 0.72) / Math.max(picture.naturalWidth, picture.naturalHeight, 1);
    const [w, h] = [picture.naturalWidth * scale, picture.naturalHeight * scale];
    draw.drawImage(picture, (size - w) / 2, (size - h) / 2, w, h);
  } else {
    draw.fillStyle = readableTextOn(primary);
    draw.font = `800 ${Math.round(size * 0.5)}px system-ui, sans-serif`;
    draw.textAlign = 'center';
    draw.textBaseline = 'middle';
    draw.fillText(branding.applicationName.trim().charAt(0).toUpperCase(), size / 2, size * 0.53);
  }
  return canvas.toDataURL('image/png');
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    // Drawn on a canvas that is then read back, which needs the API's permission (CORS).
    image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image.naturalWidth ? image : null);
    image.onerror = () => resolve(null);
    image.src = src;
  });
}
