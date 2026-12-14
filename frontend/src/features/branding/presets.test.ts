import { describe, expect, it } from 'vitest';
import { THEME_PRESETS, matchingPreset, paletteFromPrimary } from './presets';
import { HAIVE_THEME, contrastRatio } from './theme';

describe('theme presets', () => {
  it('every preset keeps body text readable', () => {
    for (const p of THEME_PRESETS) {
      expect(contrastRatio(p.palette.text, p.palette.background), p.id).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p.palette.primary, p.palette.surface), p.id).toBeGreaterThanOrEqual(3);
    }
  });

  it('recognises the preset a theme uses', () => {
    expect(matchingPreset(HAIVE_THEME)).toBe('haive');
    const ocean = THEME_PRESETS.find((p) => p.id === 'ocean')!;
    expect(matchingPreset({ ...HAIVE_THEME, palette: ocean.palette, sidebarStyle: 'dark' })).toBe('ocean');
  });

  it('generates a readable palette from one colour', () => {
    const p = paletteFromPrimary('#0e7490', HAIVE_THEME.palette);
    expect(p.primary).toBe('#0e7490');
    expect(contrastRatio(p.text, p.background)).toBeGreaterThanOrEqual(4.5);
  });
});
