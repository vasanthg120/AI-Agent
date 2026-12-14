import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiActivity, FiBriefcase, FiCpu, FiGift, FiGlobe, FiMail, FiSend, FiFeather } from 'react-icons/fi';
import { Badge, Button, Spinner, Tabs } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { useAuthStore } from '@/stores/authStore';
import { can, canViewAny } from '@/utils/access';
import { completeConfig, previewTheme } from '@/features/branding/theme';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { BRANDING_QUERY, brandingError, brandingService } from '@/services/brandingService';
import type { BrandingConfig, BrandingState } from '@/features/branding/types';
import { IdentityPanel } from './IdentityPanel';
import { IndustryPanel } from './IndustryPanel';
import { AiConfigPanel } from './AiConfigPanel';
import { DomainsPanel } from './DomainsPanel';
import { EmailPanel } from './EmailPanel';
import { FeaturesPanel } from './FeaturesPanel';
import { PublishPanel } from './PublishPanel';
import { AuditPanel } from './AuditPanel';
import { BrandPreview } from './BrandPreview';
import { formatWhen } from './shared';
import styles from './Branding.module.css';

type TabId = 'identity' | 'industry' | 'ai' | 'domains' | 'email' | 'features' | 'publish' | 'audit';

const STATE_QUERY = [BRANDING_QUERY, 'state'];

// Settings → Branding & White Label. Branding and email changes are edited
// here as a draft, saved to the server (with the revision they were based on,
// so two admins can't silently overwrite each other) and only reach anyone
// else when published. Industry, AI configuration and domains save on their
// own: each takes effect as soon as it is saved, as their panels say.
export function LegacyBrandingSettings() {
  return (
    <ErrorBoundary fallback={(retry) => <PanelFailed retry={retry} />}>
      <BrandingSettingsPage />
    </ErrorBoundary>
  );
}

function PanelFailed({ retry }: { retry: () => void }) {
  return (
    <div className={styles.planNote} role="alert">
      This part of Branding & White Label couldn’t be shown. Your saved settings are safe.{' '}
      <Button size="sm" variant="secondary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

function BrandingSettingsPage() {
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const state = useQuery({ queryKey: STATE_QUERY, queryFn: () => brandingService.state() });

  // `base` is the saved draft the editor started from: its revision is what a
  // save is checked against, so someone else's newer save is never overwritten.
  const [base, setBase] = useState<{ revision: number; config: BrandingConfig } | null>(null);
  const [draft, setDraft] = useState<BrandingConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [reverting, setReverting] = useState(false);

  const canEdit = can(user, 'branding', 'edit');
  const canManage = can(user, 'branding', 'manage');
  const showAi = canViewAny(user, 'ai_roles');
  const aiEdit = can(user, 'ai_roles', 'edit');

  const adopt = (next: BrandingState) => {
    const config = completeConfig(next.draft);
    setBase({ revision: next.draftRevision, config });
    setDraft(structuredClone(config));
    setStale(false);
  };

  const dirty = !!draft && !!base && JSON.stringify(draft) !== JSON.stringify(base.config);

  // A newer saved draft (someone else's save, seen on a refetch) replaces the
  // editor only when nothing is being edited; otherwise the edits stay and the
  // conflict is shown, so nothing is lost or overwritten without a choice.
  const latest = state.data;
  useEffect(() => {
    if (!latest) return;
    if (!base) return adopt(latest);
    if (latest.draftRevision === base.revision) return;
    if (dirty) setStale(true);
    else adopt(latest);
    // Only a different revision matters; a refetch of the same one keeps edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latest?.draftRevision]);

  // Unsaved changes survive switching tabs; leaving the page asks first.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const tabs = useMemo(() => {
    const all: { id: TabId; label: string; icon: ReactNode; shown: boolean }[] = [
      { id: 'identity', label: 'Organization branding', icon: <FiFeather />, shown: true },
      { id: 'industry', label: 'Industry setup', icon: <FiBriefcase />, shown: true },
      { id: 'ai', label: 'AI configuration', icon: <FiCpu />, shown: showAi },
      { id: 'domains', label: 'Domains', icon: <FiGlobe />, shown: true },
      { id: 'email', label: 'Email branding', icon: <FiMail />, shown: true },
      { id: 'features', label: 'Features', icon: <FiGift />, shown: true },
      { id: 'publish', label: 'Preview & publish', icon: <FiSend />, shown: true },
      { id: 'audit', label: 'Audit history', icon: <FiActivity />, shown: true },
    ];
    return all.filter((t) => t.shown).map(({ id, label, icon }) => ({ id, label, icon }));
  }, [showAi]);
  const requested = params.get('tab') as TabId | null;
  const tab: TabId = tabs.some((t) => t.id === requested) ? requested! : 'identity';
  const selectTab = (id: string) => {
    const next = new URLSearchParams(params);
    next.set('tab', id);
    setParams(next, { replace: true });
  };

  const applyState = (next: BrandingState) => {
    adopt(next);
    queryClient.setQueryData(STATE_QUERY, next);
    void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'audit'] });
    void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'onboarding'] });
  };

  const save = async () => {
    if (!draft || !base) return;
    setSaving(true);
    try {
      const next = await brandingService.saveDraft(draft, base.revision);
      applyState(next);
      void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'email-preview'] });
      toast.success(next.publishProblems.length ? 'Draft saved. A few things need attention before it can be published.' : 'Draft saved. Publish it when you’re ready.');
    } catch (err) {
      if ((err as { response?: { status?: number } })?.response?.status === 409) setStale(true);
      toast.error(brandingError(err, 'Could not save the draft.'));
    } finally {
      setSaving(false);
    }
  };

  const revertToPublished = async () => {
    setReverting(true);
    try {
      applyState(await brandingService.discardDraft());
      toast.success('The draft now matches what’s live.');
    } catch (err) {
      toast.error(brandingError(err, 'Could not discard the draft.'));
    } finally {
      setReverting(false);
      setConfirmRevert(false);
    }
  };

  if (state.isLoading || (state.data && (!draft || !base))) return <Spinner />;
  if (state.isError || !state.data || !draft || !base) {
    return <p className={styles.errorText}>{brandingError(state.error, 'Branding settings couldn’t be loaded. Refresh to try again.')}</p>;
  }

  const data = state.data;
  const caps = data.capabilities;
  const brandName = (draft.mode === 'white_label' ? draft.applicationName || draft.companyName : draft.companyName) ?? '';
  const editsDraft = tab === 'identity' || tab === 'email';

  return (
    <div className={styles.page}>
      <div className={styles.statusRow}>
        <Badge variant={data.status === 'published' ? 'success' : data.status === 'changes_pending' ? 'warning' : 'neutral'}>
          {data.status === 'published' ? 'Published' : data.status === 'changes_pending' ? 'Draft differs from live' : 'Not published yet'}
        </Badge>
        <span>{data.publishedVersion ? `Live version ${data.publishedVersion}, published ${formatWhen(data.publishedAt)}` : 'Your organization sees HaiVE’s default look until you publish.'}</span>
        {!canEdit && <Badge variant="info">View only</Badge>}
      </div>

      {stale && (
        <p className={styles.planNote}>
          Someone else saved the branding draft after you opened it. Reloading shows their version and drops your unsaved changes.{' '}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              void queryClient
                .fetchQuery({ queryKey: STATE_QUERY, queryFn: () => brandingService.state(), staleTime: 0 })
                .then(adopt)
                .catch((err) => toast.error(brandingError(err, 'Could not load the latest draft.')));
            }}
          >
            Reload their version
          </Button>
        </p>
      )}

      <div className={styles.tabsRow}>
        <Tabs items={tabs} activeId={tab} onChange={selectTab} />
      </div>

      {/* A failure inside one tab stays in that tab; the tabs and save bar keep working. */}
      <ErrorBoundary key={tab} fallback={(retry) => <PanelFailed retry={retry} />}>
      {tab === 'identity' && (
        <div className={styles.split}>
          {/* A disabled fieldset makes every control inside read-only for someone who may only view. */}
          <fieldset className={styles.fieldset} disabled={!canEdit}>
            <IdentityPanel draft={draft} caps={caps} onChange={setDraft} />
          </fieldset>
          <aside className={styles.splitAside}>
            <BrandPreview
              theme={previewTheme(draft.theme, draft.mode, caps.customTheme)}
              mode={draft.mode}
              name={brandName}
              tagline={draft.tagline}
              logoId={draft.assets.logo}
              logoDarkId={draft.assets.logoDark}
              showPoweredBy={draft.attribution.showPoweredBy || !caps.removeAttribution}
            />
            <p className={styles.notice}>A preview of the draft with your plan applied. Save, then use “Preview in app” on the Preview & publish tab to try it everywhere.</p>
          </aside>
        </div>
      )}
      {tab === 'industry' && <IndustryPanel canEdit={canEdit} canManage={canManage} />}
      {tab === 'ai' && showAi && <AiConfigPanel canEdit={aiEdit} />}
      {tab === 'domains' && <DomainsPanel caps={caps} canManage={canManage} />}
      {tab === 'email' && <EmailPanel draft={draft} caps={caps} canEdit={canEdit} revision={data.draftRevision} dirty={dirty} onChange={setDraft} />}
      {tab === 'features' && <FeaturesPanel caps={caps} />}
      {tab === 'publish' && <PublishPanel state={data} dirty={dirty} canManage={canManage} onState={applyState} />}
      {tab === 'audit' && <AuditPanel />}
      </ErrorBoundary>

      {(dirty || (editsDraft && data.status === 'changes_pending')) && (
        <div className={styles.saveBar} role="region" aria-label="Draft changes">
          <span>{dirty ? 'You have unsaved changes to the branding draft.' : 'The saved draft has changes that aren’t live yet.'}</span>
          <div className={styles.saveBarActions}>
            {dirty ? (
              <>
                <Button variant="ghost" disabled={saving} onClick={() => setDraft(structuredClone(base.config))}>
                  Undo changes
                </Button>
                <Button loading={saving} disabled={!canEdit} title={!canEdit ? 'Saving needs the Branding “edit” permission.' : undefined} onClick={() => void save()}>
                  Save draft
                </Button>
              </>
            ) : (
              <>
                {data.published && canEdit && (
                  <Button variant="ghost" onClick={() => setConfirmRevert(true)}>
                    Go back to the live version
                  </Button>
                )}
                <Button variant="secondary" onClick={() => selectTab('publish')}>
                  Review & publish
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmRevert}
        danger
        title="Discard the saved draft?"
        description="The draft goes back to what’s live now. Images you uploaded stay in your library."
        confirmLabel="Discard draft"
        confirmLoading={reverting}
        onConfirm={() => void revertToPublished()}
        onCancel={() => setConfirmRevert(false)}
      />
    </div>
  );
}
