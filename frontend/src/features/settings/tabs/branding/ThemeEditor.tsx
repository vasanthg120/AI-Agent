import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { FiCheck, FiLayout, FiRotateCcw, FiX, FiZap } from 'react-icons/fi';
import { Button } from '@/components/ui';
import { THEME_PRESETS, matchingPreset, paletteFromPrimary } from '@/features/branding/presets';
import { FONT_STACKS, HAIVE_THEME, STATUS_DEFAULTS, contrastRatio, readableTextOn, sidebarColor } from '@/features/branding/theme';
import type { BrandPalette, BrandTheme, ButtonStyle, FontFamilyId, RadiusScale, ShadowStyle, SidebarStyle } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote } from './shared';
import styles from './Studio.module.css';

// The theme half of the branding editor: presets, every colour, type, shape and
// depth. Each control changes the draft at once, so the preview beside it follows
// every click. Without a full custom theme only the primary colour can change.

const HEX = /^#[0-9a-f]{6}$/i;

export const FONTS: { value: FontFamilyId; label: string }[] = [
  { value: 'inter', label: 'Inter' },
  { value: 'system', label: 'System UI' },
  { value: 'helvetica', label: 'Helvetica' },
  { value: 'segoe', label: 'Segoe UI' },
  { value: 'roboto', label: 'Roboto' },
  { value: 'verdana', label: 'Verdana' },
  { value: 'trebuchet', label: 'Trebuchet' },
  { value: 'georgia', label: 'Georgia (serif)' },
  { value: 'palatino', label: 'Palatino (serif)' },
  { value: 'mono', label: 'Monospace' },
];

type ColorKey = keyof BrandPalette;

interface ColorSpec {
  key: ColorKey;
  label: string;
  hint: string;
  /** For a contrast chip: the colour it sits on, and the minimum ratio. */
  against?: (p: BrandPalette, theme: BrandTheme) => string;
  minimum?: number;
  optional?: boolean;
}

const GROUPS: { title: string; colors: ColorSpec[] }[] = [
  {
    title: 'Brand',
    colors: [
      { key: 'primary', label: 'Primary', hint: 'Buttons, links, focus rings', against: (p) => p.surface, minimum: 3 },
      { key: 'secondary', label: 'Secondary', hint: 'Gradients, deep accents' },
      { key: 'accent', label: 'Accent', hint: 'Highlights, active menu items' },
    ],
  },
  {
    title: 'Surfaces',
    colors: [
      { key: 'background', label: 'Background', hint: 'Behind every page' },
      { key: 'surface', label: 'Surface', hint: 'Cards, panels, inputs' },
      { key: 'sidebar', label: 'Sidebar', hint: 'Menu background; text adapts', optional: true },
    ],
  },
  {
    title: 'Text & lines',
    colors: [
      { key: 'text', label: 'Text', hint: 'Headings and body copy', against: (p) => p.background, minimum: 4.5 },
      { key: 'border', label: 'Border', hint: 'Dividers, card and input edges' },
    ],
  },
  {
    title: 'Status',
    colors: [
      { key: 'success', label: 'Success', hint: 'Done, paid, healthy', optional: true },
      { key: 'warning', label: 'Warning', hint: 'Needs attention', optional: true },
      { key: 'danger', label: 'Danger', hint: 'Errors, overdue, delete', optional: true },
      { key: 'info', label: 'Info', hint: 'Tips and neutral notices', optional: true },
    ],
  },
];

function defaultFor(key: ColorKey, theme: BrandTheme): string {
  if (key === 'sidebar') return sidebarColor({ ...theme, palette: { ...theme.palette, sidebar: undefined } });
  if (key in STATUS_DEFAULTS) return STATUS_DEFAULTS[key as keyof typeof STATUS_DEFAULTS];
  return HAIVE_THEME.palette[key as keyof typeof HAIVE_THEME.palette] ?? '#000000';
}

export function ThemeEditor({ theme, fullTheme, onChange }: { theme: BrandTheme; fullTheme: boolean; onChange: (theme: BrandTheme) => void }) {
  const set = (patch: Partial<BrandTheme>) => onChange({ ...theme, ...patch });
  const setColor = (key: ColorKey, value: string | undefined) => {
    const palette = { ...theme.palette, [key]: value };
    if (value === undefined) delete palette[key];
    set({ palette });
  };
  const selectedPreset = matchingPreset(theme);
  const locked = !fullTheme;

  return (
    <SettingsSection
      icon={<FiLayout />}
      title="Theme"
      description="Every colour, font, shape and shadow in the app. Changes show in the preview straight away; contrast is checked so text stays readable."
      actions={
        <div className={styles.inlineActions}>
          <Button size="sm" variant="secondary" leftIcon={<FiZap />} disabled={locked} onClick={() => set({ palette: paletteFromPrimary(theme.palette.primary, theme.palette) })} title="Builds a matching palette from your primary colour">
            Generate from primary
          </Button>
          <Button size="sm" variant="ghost" leftIcon={<FiRotateCcw />} title="Back to HaiVE’s theme" onClick={() => onChange(structuredClone(HAIVE_THEME))}>
            Reset
          </Button>
        </div>
      }
    >
      {locked && <PlanNote>Your plan includes the primary colour only: highlights and gradients follow it automatically. The other settings show HaiVE’s values until your plan includes a full custom theme.</PlanNote>}

      <div className={styles.block}>
        <span className={styles.blockTitle}>Start from a preset</span>
        <div className={styles.presets} role="radiogroup" aria-label="Theme presets">
          {THEME_PRESETS.map((preset) => {
            const sb = preset.palette.sidebar ?? (preset.sidebarStyle === 'light' ? preset.palette.surface : '#0a0a0a');
            const active = selectedPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={locked}
                className={clsx(styles.preset, active && styles.presetActive)}
                onClick={() => set({ palette: { ...preset.palette }, sidebarStyle: preset.sidebarStyle })}
              >
                <span className={styles.presetMock} style={{ background: preset.palette.background, borderColor: preset.palette.border }}>
                  <span className={styles.presetSide} style={{ background: sb }}>
                    <span style={{ background: preset.palette.accent }} />
                  </span>
                  <span className={styles.presetBody}>
                    <span className={styles.presetLine} style={{ background: preset.palette.text }} />
                    <span className={styles.presetCard} style={{ background: preset.palette.surface, borderColor: preset.palette.border }}>
                      <span className={styles.presetBtn} style={{ background: preset.palette.primary }} />
                    </span>
                  </span>
                </span>
                <span className={styles.presetName}>
                  {preset.name}
                  {active && <FiCheck aria-hidden />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {GROUPS.map((group) => (
        <div key={group.title} className={styles.block}>
          <span className={styles.blockTitle}>{group.title}</span>
          <div className={styles.colorGrid}>
            {group.colors.map((spec) => {
              const own = theme.palette[spec.key];
              const value = own && HEX.test(own) ? own : defaultFor(spec.key, theme);
              const against = spec.against?.(theme.palette, theme);
              const ratio = against ? contrastRatio(value, against) : undefined;
              return (
                <ColorField
                  key={spec.key}
                  label={spec.label}
                  hint={spec.hint}
                  value={value}
                  isDefault={spec.optional && !own}
                  disabled={spec.key !== 'primary' && locked}
                  contrast={ratio !== undefined && spec.minimum ? { ratio, minimum: spec.minimum } : undefined}
                  onChange={(v) => setColor(spec.key, v)}
                  onClear={spec.optional && own ? () => setColor(spec.key, undefined) : undefined}
                />
              );
            })}
          </div>
        </div>
      ))}

      <div className={styles.block}>
        <span className={styles.blockTitle}>Typography</span>
        <div className={styles.fontGrid}>
          <FontPicker label="Body font" value={theme.typography.fontFamily} disabled={locked} onChange={(v) => set({ typography: { ...theme.typography, fontFamily: v } })} sample="Your AI agents drafted three replies." />
          <FontPicker label="Heading font" value={theme.typography.headingFontFamily} disabled={locked} heading onChange={(v) => set({ typography: { ...theme.typography, headingFontFamily: v } })} sample="Revenue this month" />
        </div>
        <ChoiceGroup
          label="Base text size"
          value={String(theme.typography.baseFontSize)}
          disabled={locked}
          options={[13, 14, 15, 16].map((n) => ({ value: String(n), label: `${n}px`, preview: <span style={{ fontSize: n }}>Aa</span> }))}
          onChange={(v) => set({ typography: { ...theme.typography, baseFontSize: Number(v) } })}
        />
      </div>

      <div className={styles.block}>
        <span className={styles.blockTitle}>Shape & depth</span>
        <div className={styles.choiceRows}>
          <ChoiceGroup<ButtonStyle>
            label="Buttons"
            value={theme.buttonStyle}
            disabled={locked}
            options={(['rounded', 'pill', 'square'] as const).map((v) => ({
              value: v,
              label: v[0].toUpperCase() + v.slice(1),
              preview: <span className={styles.sampleButton} style={{ borderRadius: v === 'pill' ? 999 : v === 'square' ? 3 : 8 }} />,
            }))}
            onChange={(v) => set({ buttonStyle: v })}
          />
          <ChoiceGroup<RadiusScale>
            label="Corners"
            value={theme.radius}
            disabled={locked}
            options={[
              { value: 'compact', label: 'Compact', preview: <span className={styles.sampleCorner} style={{ borderTopLeftRadius: 4 }} /> },
              { value: 'default', label: 'Default', preview: <span className={styles.sampleCorner} style={{ borderTopLeftRadius: 10 }} /> },
              { value: 'soft', label: 'Soft', preview: <span className={styles.sampleCorner} style={{ borderTopLeftRadius: 18 }} /> },
            ]}
            onChange={(v) => set({ radius: v })}
          />
          <ChoiceGroup<ShadowStyle>
            label="Shadows"
            value={theme.shadow ?? 'soft'}
            disabled={locked}
            options={[
              { value: 'flat', label: 'Flat', preview: <span className={styles.sampleCard} style={{ boxShadow: '0 0 0 1px rgba(7,7,7,.12)' }} /> },
              { value: 'soft', label: 'Soft', preview: <span className={styles.sampleCard} style={{ boxShadow: '0 4px 12px rgba(7,7,7,.12)' }} /> },
              { value: 'elevated', label: 'Elevated', preview: <span className={styles.sampleCard} style={{ boxShadow: '0 10px 22px rgba(7,7,7,.22)' }} /> },
            ]}
            onChange={(v) => set({ shadow: v })}
          />
          <ChoiceGroup<SidebarStyle>
            label="Sidebar"
            value={theme.sidebarStyle}
            disabled={locked}
            options={[
              { value: 'dark', label: 'Dark', preview: <span className={styles.sampleSidebar} style={{ background: '#0a0a0a' }} /> },
              { value: 'light', label: 'Light', preview: <span className={styles.sampleSidebar} style={{ background: theme.palette.surface, boxShadow: `inset 0 0 0 1px ${theme.palette.border}` }} /> },
            ]}
            onChange={(v) => {
              // Picking a style starts from that style's colour.
              const { sidebar: _custom, ...palette } = theme.palette;
              set({ sidebarStyle: v, palette });
            }}
          />
        </div>
      </div>
    </SettingsSection>
  );
}

function ColorField({
  label,
  hint,
  value,
  isDefault,
  disabled,
  contrast,
  onChange,
  onClear,
}: {
  label: string;
  hint: string;
  value: string;
  isDefault?: boolean;
  disabled?: boolean;
  contrast?: { ratio: number; minimum: number };
  onChange: (v: string) => void;
  onClear?: () => void;
}) {
  const [text, setText] = useState(value);
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    setText(value);
  }
  const valid = HEX.test(text);
  const passes = contrast ? contrast.ratio >= contrast.minimum : true;
  return (
    <div className={clsx(styles.colorField, disabled && styles.colorFieldDisabled)}>
      <label className={styles.colorSwatchWrap} style={{ background: value, color: readableTextOn(value) }}>
        <input
          type="color"
          className={styles.colorNative}
          value={value}
          disabled={disabled}
          aria-label={`${label} colour`}
          onChange={(e) => onChange(e.target.value.toLowerCase())}
        />
        <span aria-hidden>Aa</span>
      </label>
      <span className={styles.colorBody}>
        <span className={styles.colorHead}>
          <span className={styles.colorLabel}>{label}</span>
          {isDefault && <span className={styles.colorTag}>Default</span>}
          {contrast && (
            <span className={clsx(styles.colorTag, passes ? styles.tagPass : styles.tagFail)} title={`Contrast ${contrast.ratio.toFixed(2)}:1 — needs ${contrast.minimum}:1`}>
              {contrast.ratio.toFixed(1)}:1
            </span>
          )}
        </span>
        <span className={styles.colorRow}>
          <input
            className={clsx(styles.hexInput, !valid && styles.hexInvalid)}
            value={text}
            disabled={disabled}
            maxLength={7}
            spellCheck={false}
            aria-label={`${label} hex value`}
            aria-invalid={!valid}
            onChange={(e) => {
              let next = e.target.value.trim();
              if (next && !next.startsWith('#')) next = `#${next}`;
              setText(next);
              if (HEX.test(next)) onChange(next.toLowerCase());
            }}
          />
          {onClear && !disabled && (
            <button type="button" className={styles.clearColor} onClick={onClear} aria-label={`Use the default ${label.toLowerCase()} colour`} title="Use the default">
              <FiX />
            </button>
          )}
        </span>
        <span className={styles.colorHint}>{hint}</span>
      </span>
    </div>
  );
}

function FontPicker({
  label,
  value,
  sample,
  heading,
  disabled,
  onChange,
}: {
  label: string;
  value: FontFamilyId;
  sample: string;
  heading?: boolean;
  disabled?: boolean;
  onChange: (v: FontFamilyId) => void;
}) {
  return (
    <label className={styles.fontPicker}>
      <span className={styles.choiceLabel}>{label}</span>
      <select className={styles.fontSelect} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as FontFamilyId)}>
        {FONTS.map((f) => (
          <option key={f.value} value={f.value}>
            {f.label}
          </option>
        ))}
      </select>
      <span className={clsx(styles.fontSample, heading && styles.fontSampleHeading)} style={{ fontFamily: FONT_STACKS[value] }}>
        {sample}
      </span>
    </label>
  );
}

/** A row of mutually exclusive choices, each with a small visual. */
export function ChoiceGroup<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; preview?: ReactNode }[];
  disabled?: boolean;
  onChange: (v: T) => void;
}) {
  return (
    <div className={styles.choiceGroup}>
      <span className={styles.choiceLabel}>{label}</span>
      <div className={styles.choices} role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={value === o.value}
            disabled={disabled}
            className={clsx(styles.choice, value === o.value && styles.choiceActive)}
            onClick={() => onChange(o.value)}
          >
            {o.preview && <span className={styles.choicePreview}>{o.preview}</span>}
            <span>{o.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** A compact segmented control for toolbars (view, device, template). */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; icon?: ReactNode }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className={styles.segmented} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={clsx(styles.segment, value === o.value && styles.segmentActive)}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          <span>{o.label}</span>
        </button>
      ))}
    </div>
  );
}
