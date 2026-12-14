import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiCheckCircle, FiEye, FiRotateCcw, FiSend, FiAlertTriangle, FiClock } from 'react-icons/fi';
import { Badge, Button } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { useBranding } from '@/features/branding/BrandingProvider';
import { brandingError } from '@/services/brandingService';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type { BrandingState } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { formatWhen } from './shared';
import styles from './Branding.module.css';

export function PublishPanel({ state, dirty, canManage, onState }: { state: BrandingState; dirty: boolean; canManage: boolean; onState: (s: BrandingState) => void }) {
  const api = useBrandingApi();
  const queryClient = useQueryClient();
  const { startPreview } = useBranding();
  const [busy, setBusy] = useState<'publish' | 'preview' | number | null>(null);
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
      toast.success('Published — everyone in your organization now sees it.');
    } catch (err) {
      toast.error(brandingError(err, 'Could not publish.'));
    } finally {
      setBusy(null);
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
  const nothingNew = state.status === 'published';

  return (
    <div className={styles.stack}>
      <SettingsSection
        icon={<FiSend />}
        title="Preview & publish"
        description="Changes stay in a draft until you publish. Publishing makes them live for everyone in your organization; any earlier version can be restored."
        actions={<Badge variant={state.status === 'published' ? 'success' : state.status === 'changes_pending' ? 'warning' : 'neutral'}>{statusLabel(state.status)}</Badge>}
      >
        <div className={styles.statusRow}>
          <span>Live version: {state.publishedVersion || 'none yet'}</span>
          {state.publishedAt && <span>· published {formatWhen(state.publishedAt)}</span>}
          {state.draftUpdatedAt && <span>· draft saved {formatWhen(state.draftUpdatedAt)}</span>}
        </div>
        {dirty && <p className={styles.notice}>You have unsaved changes. Save the draft before previewing or publishing.</p>}
        {problems.length > 0 ? (
          <ul className={styles.checks} aria-label="What stops publishing">
            {problems.map((p) => (
              <li key={`${p.field}-${p.message}`} className={styles.check}>
                <span>
                  <FiAlertTriangle aria-hidden style={{ color: p.kind === 'plan' ? 'var(--color-warning)' : 'var(--color-danger)', marginRight: 6 }} />
                  {p.message}
                </span>
                <Badge variant={p.kind === 'plan' ? 'warning' : 'danger'}>{p.kind === 'plan' ? 'Plan' : 'Fix'}</Badge>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.notice}>
            <FiCheckCircle aria-hidden style={{ color: 'var(--color-success)', marginRight: 6 }} />
            The saved draft is ready to publish.
          </p>
        )}
        <div className={styles.saveBarActions}>
          {api.canPreviewInApp && (
            <Button variant="secondary" leftIcon={<FiEye />} loading={busy === 'preview'} disabled={dirty} onClick={() => void previewInApp()}>
              Preview in app
            </Button>
          )}
          <Button
            leftIcon={<FiSend />}
            loading={busy === 'publish'}
            disabled={!canManage || dirty || problems.length > 0 || nothingNew}
            title={!canManage ? 'Publishing needs the Branding “manage” permission.' : undefined}
            onClick={() => void publish()}
          >
            Publish
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection icon={<FiCheckCircle />} title="Accessibility" description="Contrast of the draft’s colours (WCAG 2.1 AA: 4.5:1 for text, 3:1 for interface elements).">
        <ul className={styles.checks}>
          {state.contrast.map((c) => (
            <li key={c.pair} className={styles.check}>
              <span>{c.pair}</span>
              <span className={c.passes ? styles.checkPass : styles.checkFail}>
                {c.ratio.toFixed(2)}:1 {c.passes ? 'passes' : `needs ${c.minimum}:1`}
              </span>
            </li>
          ))}
        </ul>
      </SettingsSection>

      <SettingsSection icon={<FiClock />} title="Version history" description="Every publish is kept. Restoring publishes that version again as a new one.">
        {versions.data && versions.data.length > 0 ? (
          <ul className={styles.list}>
            {versions.data.map((v) => (
              <li key={v.version} className={styles.row}>
                <div className={styles.rowMain}>
                  <span className={styles.rowTitle}>
                    Version {v.version}
                    {v.version === state.publishedVersion && <Badge variant="success">Live</Badge>}
                    {v.source === 'rollback' && <Badge>Restored from {v.restoredFrom}</Badge>}
                  </span>
                  <span className={styles.rowMeta}>
                    {formatWhen(v.publishedAt)} · {modeLabel(v.mode)}
                    {v.name ? ` · ${v.name}` : ''}
                  </span>
                </div>
                {v.version !== state.publishedVersion && canManage && (
                  <Button size="sm" variant="secondary" leftIcon={<FiRotateCcw />} loading={busy === v.version} onClick={() => setConfirmRollback(v.version)}>
                    Restore
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.notice}>{versions.isLoading ? 'Loading…' : 'Nothing has been published yet.'}</p>
        )}
      </SettingsSection>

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

function statusLabel(status: BrandingState['status']) {
  return status === 'published' ? 'Published' : status === 'changes_pending' ? 'Unpublished changes' : 'Not published';
}

export function modeLabel(mode?: string) {
  return mode === 'white_label' ? 'White label' : mode === 'co_branded' ? 'Co-branded' : 'HaiVE-branded';
}
