import { useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { FiAlertTriangle, FiArrowRight, FiCheck, FiCheckCircle, FiClock, FiEye, FiGitCommit, FiRotateCcw, FiSave, FiSend, FiShield } from 'react-icons/fi';
import { Badge, Button } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { useBranding } from '@/features/branding/BrandingProvider';
import { completeConfig, readableTextOn } from '@/features/branding/theme';
import { brandingError } from '@/services/brandingService';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type { BrandingConfig, BrandingState, PublishProblem } from '@/features/branding/types';
import { formatWhen } from './shared';
import styles from './Studio.module.css';

export type FixTab = 'identity' | 'email';

export function PublishPanel({
  state,
  dirty,
  canManage,
  onState,
  onNavigate,
  onSave,
  saving,
}: {
  state: BrandingState;
  dirty: boolean;
  canManage: boolean;
  onState: (s: BrandingState) => void;
  /** Opens the tab where a problem can be fixed. */
  onNavigate?: (tab: FixTab) => void;
  /** Saves unsaved edits from here, so publishing doesn't need a trip back. */
  onSave?: () => void;
  saving?: boolean;
}) {
  const api = useBrandingApi();
  const queryClient = useQueryClient();
  const { startPreview } = useBranding();
  const [busy, setBusy] = useState<'publish' | 'preview' | number | null>(null);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState<number | null>(null);
  const versions = useQuery({ queryKey: [api.queryRoot, 'versions', state.publishedVersion], queryFn: () => api.versions() });

  const afterChange = (next: BrandingState) => {
    onState(next);
    void queryClient.invalidateQueries({ queryKey: [api.queryRoot] });
  };

  const publish = async () => {
    setBusy('publish');
    try {
      afterChange(await api.publish(state.draftRevision));
      toast.success('Published. Everyone now sees the new branding.');
    } catch (err) {
      toast.error(brandingError(err, 'Could not publish.'));
    } finally {
      setBusy(null);
      setConfirmPublish(false);
    }
  };

  const previewInApp = async () => {
    setBusy('preview');
    try {
      startPreview(await api.preview());
      toast.success('Previewing your draft across the app. Exit from the banner at the bottom.');
    } catch (err) {
      toast.error(brandingError(err, 'Could not load the preview.'));
    } finally {
      setBusy(null);
    }
  };

  const rollback = async (version: number) => {
    setBusy(version);
    try {
      afterChange(await api.rollback(version));
      toast.success(`Version ${version} is live again.`);
    } catch (err) {
      toast.error(brandingError(err, 'Could not restore that version.'));
    } finally {
      setBusy(null);
      setConfirmRollback(null);
    }
  };

  const problems = state.publishProblems;
  const live = state.status === 'published';
  const changes = useMemo(() => describeChanges(state.published, state.draft), [state.published, state.draft]);
  const canPublish = canManage && !dirty && problems.length === 0 && !live;

  const headline = dirty
    ? { tone: 'warning', icon: <FiSave />, title: 'Save your changes first', text: 'Publishing uses the saved draft. Save to check it and publish.' }
    : problems.length > 0
      ? { tone: 'danger', icon: <FiAlertTriangle />, title: `${problems.length} ${problems.length === 1 ? 'thing needs' : 'things need'} attention`, text: 'Fix these, save, and the draft is ready to publish.' }
      : live
        ? { tone: 'success', icon: <FiCheckCircle />, title: 'Everything is live', text: 'The saved draft matches what people see now.' }
        : { tone: 'accent', icon: <FiSend />, title: 'Ready to publish', text: 'All checks pass. Publishing makes the draft live for everyone right away.' };

  const steps: { label: string; done: boolean; current: boolean }[] = [
    { label: 'Save the draft', done: !dirty, current: dirty },
    { label: 'Pass the checks', done: !dirty && problems.length === 0, current: !dirty && problems.length > 0 },
    { label: 'Publish', done: !dirty && live, current: !dirty && problems.length === 0 && !live },
  ];

  return (
    <div className={styles.stack}>
      <section className={styles.publishHero} data-tone={headline.tone}>
        <div className={styles.heroMain}>
          <span className={styles.heroIcon}>{headline.icon}</span>
          <div className={styles.heroText}>
            <h2 className={styles.heroTitle}>{headline.title}</h2>
            <p>{headline.text}</p>
            <div className={styles.heroMeta}>
              <span>
                <strong>Live:</strong> {state.publishedVersion ? `version ${state.publishedVersion}, ${formatWhen(state.publishedAt)}` : 'nothing published yet'}
              </span>
              {state.draftUpdatedAt && (
                <span>
                  <strong>Draft saved:</strong> {formatWhen(state.draftUpdatedAt)}
                </span>
              )}
            </div>
          </div>
          <div className={styles.heroActions}>
            {dirty && onSave && (
              <Button leftIcon={<FiSave />} loading={saving} onClick={onSave}>
                Save draft
              </Button>
            )}
            {api.canPreviewInApp && (
              <Button variant="secondary" leftIcon={<FiEye />} loading={busy === 'preview'} disabled={dirty} onClick={() => void previewInApp()}>
                Preview in app
              </Button>
            )}
            <Button
              leftIcon={<FiSend />}
              loading={busy === 'publish'}
              disabled={!canPublish}
              title={!canManage ? 'Publishing needs the Branding “manage” permission.' : live ? 'Nothing new to publish.' : undefined}
              onClick={() => setConfirmPublish(true)}
            >
              Publish
            </Button>
          </div>
        </div>
        <ol className={styles.steps} aria-label="Publishing steps">
          {steps.map((s, i) => (
            <li key={s.label} className={clsx(styles.stepItem, s.done && styles.stepDone, s.current && styles.stepCurrent)}>
              <span className={styles.stepBullet}>{s.done ? <FiCheck aria-hidden /> : i + 1}</span>
              {s.label}
            </li>
          ))}
        </ol>
      </section>

      <div className={styles.publishGrid}>
        <div className={styles.stack}>
          <Panel icon={<FiAlertTriangle />} title="Checks" subtitle={problems.length ? 'These stop the draft from being published.' : 'Nothing stops the saved draft from being published.'}>
            {problems.length === 0 ? (
              <p className={styles.callout} data-tone="success">
                <FiCheckCircle aria-hidden /> All checks pass.
              </p>
            ) : (
              <ul className={styles.problemList}>
                {problems.map((p) => (
                  <li key={`${p.field}-${p.message}`} className={styles.problem} data-kind={p.kind}>
                    <span className={styles.problemIcon}>
                      <FiAlertTriangle aria-hidden />
                    </span>
                    <span className={styles.problemText}>
                      <strong>{p.kind === 'plan' ? 'Not in your plan' : 'Needs fixing'}</strong>
                      {p.message}
                    </span>
                    {onNavigate && (
                      <Button size="sm" variant="secondary" rightIcon={<FiArrowRight />} onClick={() => onNavigate(tabFor(p))}>
                        Fix
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel icon={<FiGitCommit />} title="What will change" subtitle={state.published ? 'The saved draft compared with what’s live now.' : 'This is the first publish: everything below goes live.'}>
            {changes.length === 0 ? (
              <p className={styles.muted}>No differences: the saved draft is what people see now.</p>
            ) : (
              <ul className={styles.changeList}>
                {changes.map((c) => (
                  <li key={c.label} className={styles.change}>
                    <span className={styles.changeLabel}>{c.label}</span>
                    <span className={styles.changeValue}>{c.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <div className={styles.stack}>
          <Panel icon={<FiShield />} title="Readability" subtitle="WCAG 2.1 AA contrast: 4.5:1 for text, 3:1 for buttons and links.">
            <ul className={styles.contrastList}>
              {state.contrast.map((c) => {
                const [fg, bg] = contrastColors(c.pair, completeConfig(state.draft).theme.palette);
                return (
                  <li key={c.pair} className={styles.contrastItem}>
                    <span className={styles.contrastSample} style={{ color: fg, background: bg }}>
                      Aa
                    </span>
                    <span className={styles.contrastBody}>
                      <span className={styles.contrastHead}>
                        <span>{c.pair}</span>
                        <Badge variant={c.passes ? 'success' : 'danger'}>{c.passes ? 'Pass' : 'Fail'}</Badge>
                      </span>
                      <span className={styles.meter} aria-hidden>
                        <span className={styles.meterFill} data-pass={c.passes} style={{ width: `${Math.min(100, (c.ratio / 7) * 100)}%` }} />
                        <span className={styles.meterMark} style={{ left: `${(c.minimum / 7) * 100}%` }} />
                      </span>
                      <span className={styles.muted}>
                        {c.ratio.toFixed(2)}:1 · needs {c.minimum}:1
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </Panel>

          <Panel icon={<FiClock />} title="Version history" subtitle="Every publish is kept. Restoring publishes that version again.">
            {versions.data && versions.data.length > 0 ? (
              <ol className={styles.timeline}>
                {versions.data.map((v) => {
                  const current = v.version === state.publishedVersion;
                  return (
                    <li key={v.version} className={clsx(styles.timelineItem, current && styles.timelineCurrent)}>
                      <span className={styles.timelineDot} aria-hidden />
                      <div className={styles.timelineBody}>
                        <span className={styles.timelineTitle}>
                          Version {v.version}
                          {current && <Badge variant="success">Live</Badge>}
                          {v.source === 'rollback' && <Badge>Restored from v{v.restoredFrom}</Badge>}
                        </span>
                        <span className={styles.muted}>
                          {formatWhen(v.publishedAt)} · {modeLabel(v.mode)}
                          {v.name ? ` · ${v.name}` : ''}
                        </span>
                      </div>
                      {!current && canManage && (
                        <Button size="sm" variant="ghost" leftIcon={<FiRotateCcw />} loading={busy === v.version} onClick={() => setConfirmRollback(v.version)}>
                          Restore
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className={styles.muted}>{versions.isLoading ? 'Loading…' : 'Nothing has been published yet.'}</p>
            )}
          </Panel>
        </div>
      </div>

      <ConfirmDialog
        open={confirmPublish}
        title="Publish this branding?"
        description={`It goes live for everyone right away${changes.length ? `: ${changes.map((c) => c.label.toLowerCase()).slice(0, 4).join(', ')}${changes.length > 4 ? ' and more' : ''}` : ''}. You can restore an earlier version at any time.`}
        confirmLabel="Publish now"
        confirmLoading={busy === 'publish'}
        onConfirm={() => void publish()}
        onCancel={() => setConfirmPublish(false)}
      />
      <ConfirmDialog
        open={confirmRollback !== null}
        title={`Restore version ${confirmRollback}?`}
        description="It becomes the live branding for everyone right away, and your draft is replaced by it."
        confirmLabel="Restore"
        confirmLoading={typeof busy === 'number'}
        onConfirm={() => confirmRollback !== null && void rollback(confirmRollback)}
        onCancel={() => setConfirmRollback(null)}
      />
    </div>
  );
}

function Panel({ icon, title, subtitle, children }: { icon: ReactNode; title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section className={styles.panel}>
      <header className={styles.panelHead}>
        <span className={styles.panelIcon}>{icon}</span>
        <span>
          <h3 className={styles.panelTitle}>{title}</h3>
          {subtitle && <p className={styles.muted}>{subtitle}</p>}
        </span>
      </header>
      {children}
    </section>
  );
}

function tabFor(problem: PublishProblem): FixTab {
  return problem.field.startsWith('email') ? 'email' : 'identity';
}

function contrastColors(pair: string, p: BrandingConfig['theme']['palette']): [string, string] {
  switch (pair) {
    case 'Text on background':
      return [p.text, p.background];
    case 'Text on surface':
      return [p.text, p.surface];
    case 'Primary on surface':
      return [p.primary, p.surface];
    case 'Button text on primary':
      return [readableTextOn(p.primary), p.primary];
    default:
      return [p.text, p.background];
  }
}

const PALETTE_LABEL: Record<string, string> = {
  primary: 'primary',
  secondary: 'secondary',
  accent: 'accent',
  background: 'background',
  surface: 'surface',
  text: 'text',
  border: 'border',
  sidebar: 'sidebar',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  info: 'info',
};

/** A readable summary of how the saved draft differs from what's live. */
function describeChanges(publishedRaw: BrandingConfig | null, draftRaw: BrandingConfig): { label: string; detail: ReactNode }[] {
  const draft = completeConfig(draftRaw);
  const out: { label: string; detail: ReactNode }[] = [];
  if (!publishedRaw) {
    out.push({ label: 'Branding mode', detail: modeLabel(draft.mode) });
    if (draft.companyName || draft.applicationName) out.push({ label: 'Name', detail: draft.applicationName || draft.companyName });
    out.push({ label: 'Colours', detail: <Swatches colors={[draft.theme.palette.primary, draft.theme.palette.accent, draft.theme.palette.background, draft.theme.palette.text]} /> });
    if (draft.assets.logo) out.push({ label: 'Logo', detail: 'Your logo' });
    return out;
  }
  const live = completeConfig(publishedRaw);
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const text = (label: string, a?: string, b?: string) => {
    if ((a ?? '') !== (b ?? '')) out.push({ label, detail: b ? `“${b}”` : 'Removed' });
  };

  if (live.mode !== draft.mode) out.push({ label: 'Branding mode', detail: `${modeLabel(live.mode)} → ${modeLabel(draft.mode)}` });
  text('Company name', live.companyName, draft.companyName);
  text('Application name', live.applicationName, draft.applicationName);
  text('Tagline', live.tagline, draft.tagline);
  text('Description', live.description, draft.description);

  const keys = Object.keys(PALETTE_LABEL) as (keyof BrandingConfig['theme']['palette'])[];
  const changedColors = keys.filter((k) => (live.theme.palette[k] ?? '') !== (draft.theme.palette[k] ?? ''));
  if (changedColors.length) {
    out.push({
      label: 'Colours',
      detail: (
        <span className={styles.colorChanges}>
          {changedColors.map((k) => (
            <span key={k} className={styles.colorChange}>
              {PALETTE_LABEL[k]} <Swatches colors={[live.theme.palette[k], draft.theme.palette[k]]} arrow />
            </span>
          ))}
        </span>
      ),
    });
  }
  if (!same(live.theme.typography, draft.theme.typography)) out.push({ label: 'Typography', detail: `${draft.theme.typography.fontFamily} / ${draft.theme.typography.headingFontFamily}, ${draft.theme.typography.baseFontSize}px` });
  if (live.theme.buttonStyle !== draft.theme.buttonStyle) out.push({ label: 'Buttons', detail: draft.theme.buttonStyle });
  if (live.theme.radius !== draft.theme.radius) out.push({ label: 'Corners', detail: draft.theme.radius });
  if ((live.theme.shadow ?? 'soft') !== (draft.theme.shadow ?? 'soft')) out.push({ label: 'Shadows', detail: draft.theme.shadow ?? 'soft' });
  if (live.theme.sidebarStyle !== draft.theme.sidebarStyle) out.push({ label: 'Sidebar style', detail: draft.theme.sidebarStyle });
  const slots: [keyof BrandingConfig['assets'], string][] = [
    ['logo', 'Logo'],
    ['logoDark', 'Logo for dark backgrounds'],
    ['favicon', 'Favicon'],
    ['loginImage', 'Sign-in image'],
  ];
  for (const [slot, label] of slots) if (live.assets[slot] !== draft.assets[slot]) out.push({ label, detail: draft.assets[slot] ? 'New image' : 'Removed' });
  if (!same(live.attribution, draft.attribution)) out.push({ label: 'HaiVE attribution', detail: draft.attribution.showPoweredBy ? `Shown (${draft.attribution.placement})` : 'Hidden' });
  if (!same(live.navigation, draft.navigation)) out.push({ label: 'Navigation', detail: `${Object.keys(draft.navigation.labels).length} renamed, ${draft.navigation.hidden.length} hidden` });
  if (!same(live.welcome, draft.welcome)) out.push({ label: 'Sign-in & welcome', detail: draft.welcome.title || 'Updated' });
  if (!same(live.email, draft.email)) out.push({ label: 'Email branding', detail: draft.email.senderName ? `Sender “${draft.email.senderName}”` : 'Updated' });
  if (!same(live.support, draft.support)) out.push({ label: 'Support & legal', detail: 'Updated links' });
  return out;
}

function Swatches({ colors, arrow }: { colors: (string | undefined)[]; arrow?: boolean }) {
  return (
    <span className={styles.swatches}>
      {colors.map((c, i) => (
        <span key={`${c}-${i}`} className={styles.swatchGroup}>
          {arrow && i > 0 && <FiArrowRight aria-hidden />}
          <span className={styles.swatch} style={{ background: c ?? 'transparent' }} title={c ?? 'default'} data-empty={!c} />
        </span>
      ))}
    </span>
  );
}

export function modeLabel(mode?: string) {
  return mode === 'white_label' ? 'White label' : mode === 'co_branded' ? 'Co-branded' : 'HaiVE-branded';
}
