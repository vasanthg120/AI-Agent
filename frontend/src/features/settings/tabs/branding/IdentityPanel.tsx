import { useRef, useState } from 'react';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { FiImage, FiLayout, FiLifeBuoy, FiLock, FiNavigation, FiType, FiUploadCloud, FiAward, FiSmile } from 'react-icons/fi';
import { Button, Input, Switch } from '@/components/ui';
import { NAV_GROUPS } from '@/constants/navigation';
import { useAssetSrc } from '@/features/branding/BrandingProvider';
import { brandingError } from '@/services/brandingService';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type {
  AssetKind,
  BrandingCapabilities,
  BrandingConfig,
  BrandingMode,
  BrandPalette,
  ButtonStyle,
  FontFamilyId,
  RadiusScale,
  SidebarStyle,
  AttributionPlacement,
} from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { draftAssetPath } from './BrandPreview';
import { FieldGrid, PlanNote, Select, TextArea } from './shared';
import styles from './Branding.module.css';

const MODES: { id: BrandingMode; title: string; text: string }[] = [
  { id: 'haive', title: 'HaiVE-branded', text: 'HaiVE’s look, with your logo beside it and your primary colour.' },
  { id: 'co_branded', title: 'Co-branded', text: 'Your name and logo lead, credited “with HaiVE”.' },
  { id: 'white_label', title: 'White label', text: 'Your product name, logo, favicon and theme throughout.' },
];

const SLOTS: { kind: AssetKind; slot: keyof BrandingConfig['assets']; label: string; hint: string; dark?: boolean }[] = [
  { kind: 'logo', slot: 'logo', label: 'Logo', hint: 'PNG, JPEG or WebP, up to 1 MB. Shown on light backgrounds.' },
  { kind: 'logo_dark', slot: 'logoDark', label: 'Logo for dark backgrounds', hint: 'Used in a dark sidebar and on the sign-in panel.', dark: true },
  { kind: 'favicon', slot: 'favicon', label: 'Favicon', hint: 'Square PNG or ICO, up to 256 KB. White label only.' },
  { kind: 'login_image', slot: 'loginImage', label: 'Sign-in image', hint: 'Behind the sign-in panel, up to 2 MB. Needs custom onboarding.', dark: true },
];

const PALETTE_FIELDS: { key: keyof BrandPalette; label: string }[] = [
  { key: 'primary', label: 'Primary' },
  { key: 'secondary', label: 'Secondary' },
  { key: 'accent', label: 'Accent' },
  { key: 'background', label: 'Background' },
  { key: 'surface', label: 'Surface' },
  { key: 'text', label: 'Text' },
  { key: 'border', label: 'Border' },
];

const FONTS: { value: FontFamilyId; label: string }[] = [
  { value: 'inter', label: 'Inter' },
  { value: 'system', label: 'System UI' },
  { value: 'helvetica', label: 'Helvetica' },
  { value: 'segoe', label: 'Segoe UI' },
  { value: 'georgia', label: 'Georgia (serif)' },
  { value: 'mono', label: 'Monospace' },
];

const HEX = /^#[0-9a-f]{6}$/i;

export function IdentityPanel({
  draft,
  caps,
  onChange,
}: {
  draft: BrandingConfig;
  caps: BrandingCapabilities;
  onChange: (next: BrandingConfig) => void;
}) {
  const set = <K extends keyof BrandingConfig>(key: K, value: BrandingConfig[K]) => onChange({ ...draft, [key]: value });
  const setTheme = (patch: Partial<BrandingConfig['theme']>) => set('theme', { ...draft.theme, ...patch });
  const setPalette = (key: keyof BrandPalette, value: string) => setTheme({ palette: { ...draft.theme.palette, [key]: value } });
  const branded = draft.mode !== 'haive';
  const fullTheme = caps.customTheme;

  return (
    <div className={styles.stack}>
      <SettingsSection icon={<FiAward />} title="Branding mode" description="How much of the experience carries your brand. Your plan decides which modes you can publish.">
        <div className={styles.modes} role="radiogroup" aria-label="Branding mode">
          {MODES.map((m) => {
            const allowed = caps.modes.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={draft.mode === m.id}
                className={clsx(styles.mode, draft.mode === m.id && styles.modeActive)}
                onClick={() => set('mode', m.id)}
              >
                <span className={styles.modeTitle}>
                  {m.title}
                  {!allowed && <FiLock aria-label="Not in your plan" />}
                </span>
                <span className={styles.modeText}>{m.text}</span>
                {!allowed && <span className={styles.modeLock}>Not in your current plan — you can prepare it, but not publish it.</span>}
              </button>
            );
          })}
        </div>
      </SettingsSection>

      <SettingsSection icon={<FiType />} title="Identity" description="The names people see in the app, the browser tab and emails.">
        <FieldGrid>
          <Input label="Company name" value={draft.companyName ?? ''} maxLength={80} onChange={(e) => set('companyName', e.target.value)} />
          <Input
            label="Application name"
            value={draft.applicationName ?? ''}
            maxLength={60}
            hint="Replaces “HaiVE AI” in white-label mode, e.g. “Acme AI”."
            onChange={(e) => set('applicationName', e.target.value)}
          />
        </FieldGrid>
        <Input label="Tagline" value={draft.tagline ?? ''} maxLength={120} onChange={(e) => set('tagline', e.target.value)} />
        <TextArea label="Description" value={draft.description ?? ''} maxLength={500} rows={3} onChange={(v) => set('description', v)} />
      </SettingsSection>

      <SettingsSection icon={<FiImage />} title="Logos and images" description="Images are checked when uploaded: PNG, JPEG or WebP (ICO for favicons). SVG isn’t accepted because it can carry scripts.">
        <div className={styles.assets}>
          {SLOTS.map((s) => (
            <AssetSlot
              key={s.kind}
              kind={s.kind}
              label={s.label}
              hint={s.hint}
              dark={s.dark}
              assetId={draft.assets[s.slot]}
              onChange={(id) => set('assets', { ...draft.assets, [s.slot]: id })}
            />
          ))}
        </div>
        {branded && !draft.assets.logo && <PlanNote>A logo is needed before co-branded or white-label branding can be published.</PlanNote>}
      </SettingsSection>

      <SettingsSection icon={<FiLayout />} title="Theme" description="Colours, type and shape. Contrast is checked before publishing so text stays readable.">
        {!fullTheme && <PlanNote>Your plan includes the primary colour only. The other theme settings show HaiVE’s values until your plan includes a full custom theme.</PlanNote>}
        <div className={styles.colors}>
          {PALETTE_FIELDS.map((f) => (
            <ColorField
              key={f.key}
              label={f.label}
              value={draft.theme.palette[f.key]}
              disabled={f.key !== 'primary' && !fullTheme}
              onChange={(v) => setPalette(f.key, v)}
            />
          ))}
        </div>
        <FieldGrid columns={3}>
          <Select label="Body font" value={draft.theme.typography.fontFamily} options={FONTS} disabled={!fullTheme} onChange={(v) => setTheme({ typography: { ...draft.theme.typography, fontFamily: v } })} />
          <Select label="Heading font" value={draft.theme.typography.headingFontFamily} options={FONTS} disabled={!fullTheme} onChange={(v) => setTheme({ typography: { ...draft.theme.typography, headingFontFamily: v } })} />
          <Select
            label="Base text size"
            value={String(draft.theme.typography.baseFontSize) as '13' | '14' | '15' | '16'}
            options={[13, 14, 15, 16].map((n) => ({ value: String(n) as '13' | '14' | '15' | '16', label: `${n}px` }))}
            disabled={!fullTheme}
            onChange={(v) => setTheme({ typography: { ...draft.theme.typography, baseFontSize: Number(v) } })}
          />
        </FieldGrid>
        <FieldGrid columns={3}>
          <Select<ButtonStyle>
            label="Buttons"
            value={draft.theme.buttonStyle}
            options={[
              { value: 'rounded', label: 'Rounded' },
              { value: 'pill', label: 'Pill' },
              { value: 'square', label: 'Square' },
            ]}
            disabled={!fullTheme}
            onChange={(v) => setTheme({ buttonStyle: v })}
          />
          <Select<RadiusScale>
            label="Corner radius"
            value={draft.theme.radius}
            options={[
              { value: 'compact', label: 'Compact' },
              { value: 'default', label: 'Default' },
              { value: 'soft', label: 'Soft' },
            ]}
            disabled={!fullTheme}
            onChange={(v) => setTheme({ radius: v })}
          />
          <Select<SidebarStyle>
            label="Sidebar"
            value={draft.theme.sidebarStyle}
            options={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Light' },
            ]}
            disabled={!fullTheme}
            onChange={(v) => setTheme({ sidebarStyle: v })}
          />
        </FieldGrid>
      </SettingsSection>

      <SettingsSection icon={<FiAward />} title="HaiVE attribution" description="Co-branding always credits HaiVE. White label may hide “Powered by HaiVE” when your plan includes it.">
        <Switch
          checked={draft.attribution.showPoweredBy}
          disabled={draft.mode !== 'white_label' || !caps.removeAttribution}
          onChange={(v) => set('attribution', { ...draft.attribution, showPoweredBy: v })}
          label="Show “Powered by HaiVE”"
          description={
            draft.mode !== 'white_label'
              ? 'Only white-label branding can hide it.'
              : caps.removeAttribution
                ? 'Turn off to remove HaiVE’s name from the app and emails.'
                : 'Hiding it isn’t included in your plan.'
          }
        />
        <Select<AttributionPlacement>
          label="Where it appears"
          value={draft.attribution.placement}
          options={[
            { value: 'both', label: 'Sidebar and sign-in page' },
            { value: 'sidebar', label: 'Sidebar only' },
            { value: 'login', label: 'Sign-in page only' },
          ]}
          onChange={(v) => set('attribution', { ...draft.attribution, placement: v })}
        />
      </SettingsSection>

      <SettingsSection icon={<FiSmile />} title="Sign-in & welcome" description="What people see on your domain’s sign-in page.">
        {!caps.customOnboarding && <PlanNote>Custom onboarding isn’t included in your plan; the sign-in page keeps HaiVE’s copy.</PlanNote>}
        <Input
          label="Welcome title"
          value={draft.welcome.title ?? ''}
          maxLength={80}
          disabled={!caps.customOnboarding}
          onChange={(e) => set('welcome', { ...draft.welcome, title: e.target.value })}
        />
        <TextArea
          label="Welcome message"
          value={draft.welcome.message ?? ''}
          maxLength={400}
          rows={3}
          disabled={!caps.customOnboarding}
          onChange={(v) => set('welcome', { ...draft.welcome, message: v })}
        />
      </SettingsSection>

      <SettingsSection icon={<FiLifeBuoy />} title="Support & legal" description="Where this brand’s customers get help. Links must start with https://.">
        <FieldGrid>
          <Input
            label="Support email"
            type="email"
            value={draft.support?.email ?? ''}
            maxLength={254}
            onChange={(e) => set('support', { ...draft.support, email: e.target.value })}
          />
          <Input
            label="Website"
            value={draft.support?.website ?? ''}
            maxLength={300}
            placeholder="https://"
            onChange={(e) => set('support', { ...draft.support, website: e.target.value })}
          />
          <Input
            label="Privacy policy URL"
            value={draft.support?.privacyUrl ?? ''}
            maxLength={300}
            placeholder="https://"
            onChange={(e) => set('support', { ...draft.support, privacyUrl: e.target.value })}
          />
          <Input
            label="Terms and conditions URL"
            value={draft.support?.termsUrl ?? ''}
            maxLength={300}
            placeholder="https://"
            onChange={(e) => set('support', { ...draft.support, termsUrl: e.target.value })}
          />
        </FieldGrid>
      </SettingsSection>

      <NavigationEditor navigation={draft.navigation} onChange={(navigation) => set('navigation', navigation)} />
    </div>
  );
}

function ColorField({ label, value, disabled, onChange }: { label: string; value: string; disabled?: boolean; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    setText(value);
  }
  const valid = HEX.test(text);
  return (
    <div className={styles.color}>
      <input
        type="color"
        className={styles.colorSwatch}
        value={HEX.test(value) ? value : '#000000'}
        disabled={disabled}
        aria-label={`${label} colour`}
        onChange={(e) => onChange(e.target.value.toLowerCase())}
      />
      <span className={styles.colorText}>
        <span className={styles.colorName}>{label}</span>
        <input
          className={clsx(styles.colorInput, !valid && styles.colorInvalid)}
          value={text}
          disabled={disabled}
          maxLength={7}
          spellCheck={false}
          aria-label={`${label} hex value`}
          aria-invalid={!valid}
          onChange={(e) => {
            const next = e.target.value.trim();
            setText(next);
            if (HEX.test(next)) onChange(next.toLowerCase());
          }}
        />
      </span>
    </div>
  );
}

function AssetSlot({
  kind,
  label,
  hint,
  dark,
  assetId,
  onChange,
}: {
  kind: AssetKind;
  label: string;
  hint: string;
  dark?: boolean;
  assetId?: string;
  onChange: (id: string | undefined) => void;
}) {
  const api = useBrandingApi();
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const src = useAssetSrc(draftAssetPath(assetId));

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const asset = await api.uploadAsset(kind, file);
      onChange(asset.id);
      toast.success(`${label} uploaded — save the draft to keep it.`);
    } catch (err) {
      toast.error(brandingError(err, `Could not upload the ${label.toLowerCase()}.`));
    } finally {
      setUploading(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div className={styles.assetSlot}>
      <span className={styles.assetLabel}>{label}</span>
      <div className={clsx(styles.assetPreview, dark && styles.assetPreviewDark)}>
        {src ? <img src={src} alt={label} /> : <FiImage aria-hidden style={{ color: 'var(--color-text-muted)', fontSize: 22 }} />}
      </div>
      <span className={styles.assetHint}>{hint}</span>
      <div className={styles.assetActions}>
        <Button size="sm" variant="secondary" leftIcon={<FiUploadCloud />} loading={uploading} onClick={() => input.current?.click()}>
          {assetId ? 'Replace' : 'Upload'}
        </Button>
        {assetId && (
          <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
            Remove
          </Button>
        )}
      </div>
      <input
        ref={input}
        type="file"
        className={styles.hiddenInput}
        accept={kind === 'favicon' ? 'image/png,image/x-icon,image/vnd.microsoft.icon,.ico' : 'image/png,image/jpeg,image/webp'}
        aria-label={`Upload ${label}`}
        onChange={(e) => void upload(e.target.files?.[0])}
      />
    </div>
  );
}

function NavigationEditor({ navigation, onChange }: { navigation: BrandingConfig['navigation']; onChange: (n: BrandingConfig['navigation']) => void }) {
  const items = NAV_GROUPS.flatMap((g) => [{ id: g.id, label: g.label ?? g.id, group: true }, ...g.items.map((i) => ({ id: i.id, label: i.label, group: false }))]);
  const hidden = new Set(navigation.hidden);
  const setLabel = (id: string, value: string) => {
    const labels = { ...navigation.labels };
    if (value.trim()) labels[id] = value;
    else delete labels[id];
    onChange({ ...navigation, labels });
  };
  const toggleHidden = (id: string, hide: boolean) => {
    const next = new Set(hidden);
    if (hide) next.add(id);
    else next.delete(id);
    onChange({ ...navigation, hidden: [...next] });
  };
  return (
    <SettingsSection
      icon={<FiNavigation />}
      title="Navigation"
      description="Rename menu sections and pages in your organization’s words, or hide pages your team doesn’t use. Hiding only tidies the menu — permissions still decide who can open a page."
    >
      <div className={styles.pairs}>
        {items.map((item) => (
          <div key={`${item.group ? 'g' : 'i'}-${item.id}`} className={styles.pair}>
            <span className={styles.navName}>{item.group ? <strong>{item.label}</strong> : item.label}</span>
            <input
              className={styles.pairInput}
              value={navigation.labels[item.id] ?? ''}
              placeholder={item.label}
              maxLength={40}
              aria-label={`Label for ${item.label}`}
              onChange={(e) => setLabel(item.id, e.target.value)}
            />
            {item.group ? (
              <span />
            ) : (
              <Switch checked={!hidden.has(item.id)} onChange={(show) => toggleHidden(item.id, !show)} ariaLabel={`Show ${item.label} in the menu`} />
            )}
          </div>
        ))}
      </div>
    </SettingsSection>
  );
}
