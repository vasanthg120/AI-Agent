import { HAIVE_THEME, mixHex } from './theme';
import type { BrandPalette, BrandTheme } from './types';

// Ready-made starting points for the theme editor. A preset sets colours and the
// sidebar only: fonts, shapes and depth stay as the administrator chose them.

export interface ThemePreset {
  id: string;
  name: string;
  palette: BrandPalette;
  sidebarStyle: BrandTheme['sidebarStyle'];
}

const light = { background: '#ffffff', surface: '#ffffff' };

export const THEME_PRESETS: ThemePreset[] = [
  { id: 'haive', name: 'HaiVE', palette: { ...HAIVE_THEME.palette }, sidebarStyle: 'dark' },
  {
    id: 'ocean',
    name: 'Ocean',
    palette: { primary: '#1d4ed8', secondary: '#1e3a8a', accent: '#2563eb', background: '#f8fafc', surface: '#ffffff', text: '#0f172a', border: '#e2e8f0', sidebar: '#0b1f4d' },
    sidebarStyle: 'dark',
  },
  {
    id: 'forest',
    name: 'Forest',
    palette: { primary: '#15803d', secondary: '#14532d', accent: '#16a34a', background: '#f7faf8', surface: '#ffffff', text: '#0c1a12', border: '#dfe9e2', sidebar: '#0f2a1c' },
    sidebarStyle: 'dark',
  },
  {
    id: 'royal',
    name: 'Royal',
    palette: { primary: '#6d28d9', secondary: '#4c1d95', accent: '#7c3aed', background: '#faf9fe', surface: '#ffffff', text: '#1a1033', border: '#e7e3f3', sidebar: '#1e1038' },
    sidebarStyle: 'dark',
  },
  {
    id: 'teal',
    name: 'Teal',
    palette: { primary: '#0f766e', secondary: '#134e4a', accent: '#0d9488', background: '#f6fbfa', surface: '#ffffff', text: '#0b1f1d', border: '#dcebe8', sidebar: '#082f2c' },
    sidebarStyle: 'dark',
  },
  {
    id: 'rose',
    name: 'Rose',
    palette: { primary: '#be123c', secondary: '#881337', accent: '#e11d48', ...light, text: '#1f0a10', border: '#f1dde2' },
    sidebarStyle: 'light',
  },
  {
    id: 'slate',
    name: 'Slate',
    palette: { primary: '#334155', secondary: '#1e293b', accent: '#0284c7', background: '#f8fafc', surface: '#ffffff', text: '#0f172a', border: '#e2e8f0' },
    sidebarStyle: 'light',
  },
  {
    id: 'graphite',
    name: 'Graphite',
    palette: { primary: '#111827', secondary: '#374151', accent: '#f59e0b', background: '#f9fafb', surface: '#ffffff', text: '#111827', border: '#e5e7eb', sidebar: '#111827' },
    sidebarStyle: 'dark',
  },
];

/** A whole, readable palette from one brand colour: shades of it for every role. */
export function paletteFromPrimary(primary: string, base: BrandPalette): BrandPalette {
  return {
    ...base,
    primary,
    secondary: mixHex(primary, '#000000', 0.72),
    accent: mixHex(primary, '#ffffff', 0.86),
    background: mixHex(primary, '#ffffff', 0.025),
    surface: '#ffffff',
    text: mixHex(primary, '#0a0a0a', 0.1),
    border: mixHex(primary, '#e6e6e6', 0.1),
    sidebar: mixHex(primary, '#070707', 0.22),
  };
}

/** The preset a palette currently matches, if any (the editor marks it as selected). */
export function matchingPreset(theme: BrandTheme): string | undefined {
  const key = (p: BrandPalette) => JSON.stringify([p.primary, p.secondary, p.accent, p.background, p.surface, p.text, p.border, p.sidebar ?? null]);
  const current = key(theme.palette);
  return THEME_PRESETS.find((p) => key(p.palette) === current && p.sidebarStyle === theme.sidebarStyle)?.id;
}
