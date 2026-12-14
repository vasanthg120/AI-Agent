import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiActivity, FiEye, FiFeather, FiMail, FiSend } from 'react-icons/fi';
import { Badge, Button, Spinner, Tabs } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { BrandingApiProvider } from '@/features/branding/BrandingApiContext';
import { useAssetSrc } from '@/features/branding/BrandingProvider';
import { completeConfig, previewTheme, themeVariables } from '@/features/branding/theme';
import type { BrandingConfig, BrandingState } from '@/features/branding/types';
import { brandingError } from '@/services/brandingService';
import { adminBrandingApi, type AdminBrandingState, type BrandingScope } from '@/services/partnerAdminService';
import { AuditPanel } from '@/features/settings/tabs/branding/AuditPanel';
import { BrandPreview, draftAssetPath } from '@/features/settings/tabs/branding/BrandPreview';
import { EmailPanel } from '@/features/settings/tabs/branding/EmailPanel';
import { IdentityPanel } from '@/features/settings/tabs/branding/IdentityPanel';
import { PublishPanel } from '@/features/settings/tabs/branding/PublishPanel';
import { formatWhen } from '@/features/settings/tabs/branding/shared';
import styles from '@/features/settings/tabs/branding/Branding.module.css';

type TabId = 'identity' | 'preview' | 'email' | 'publish' | 'audit';

const TABS = [
  { id: 'identity', label: 'Branding', icon: <FiFeather /> },
  { id: 'preview', label: 'Live preview', icon: <FiEye /> },
  { id: 'email', label: 'Email branding', icon: <FiMail /> },
  { id: 'publish', label: 'Review & publish', icon: <FiSend /> },
  { id: 'audit', label: 'Audit history', icon: <FiActivity /> },
];

// HaiVE Super Admin's branding editor. It is the customer editor's own panels
// (identity, email, publish, audit) with a different API behind them — so draft →
// publish → rollback, revision conflicts, contrast checks and image validation are
// the same code, not a copy. `scope` picks whose branding it is: a partner's, or one
// organization's explicit override.
export function BrandingEditor({ scope, id, canEdit, subtitle }: { scope: BrandingScope; id: string; canEdit: boolean; subtitle?: string }) {
  const api = useMemo(() => adminBrandingApi(scope, id), [scope, id]);
  return (
    <BrandingApiProvider value={api}>
      <ErrorBoundary fallback={(retry) => <EditorFailed retry={retry} />}>
        <Editor scope={scope} api={api} canEdit={canEdit} subtitle={subtitle} />
      </ErrorBoundary>
    </BrandingApiProvider>
  );
}

function EditorFailed({ retry }: { retry: () => void }) {
  return (
    <div className={styles.planNote} role="alert">
      This part of the branding editor couldn’t be shown. Saved settings are safe.{' '}
      <Button size="sm" variant="secondary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

function Editor({ scope, api, canEdit, subtitle }: { scope: BrandingScope; api: ReturnType<typeof adminBrandingApi>; canEdit: boolean; subtitle?: string }) {
  const queryClient = useQueryClient();
  const STATE_QUERY = useMemo(() => [api.queryRoot, 'state'], [api.queryRoot]);
  const state = useQuery({ queryKey: STATE_QUERY, queryFn: () => api.state() as Promise<AdminBrandingState> });
  const [tab, setTab] = useState<TabId>('identity');
  const [base, setBase] = useState<{ revision: number; config: BrandingConfig } | null>(null);
  const [draft, setDraft] = useState<BrandingConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [reverting, setReverting] = useState(false);

  const adopt = (next: BrandingState) => {
    const config = completeConfig(next.draft);
    setBase({ revision: next.draftRevision, config });
    setDraft(structuredClone(config));
    setStale(false);
  };
  const dirty = !!draft && !!base && JSON.stringify(draft) !== JSON.stringify(base.config);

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

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const applyState = (next: BrandingState) => {
    adopt(next);
    queryClient.setQueryData(STATE_QUERY, next);
    void queryClient.invalidateQueries({ queryKey: [api.queryRoot, 'audit'] });
    void queryClient.invalidateQueries({ queryKey: [api.queryRoot, 'email-preview'] });
  };

  const save = async () => {
    if (!draft || !base) return;
    setSaving(true);
    try {
      const next = await api.saveDraft(draft, base.revision);
      applyState(next);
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
      applyState(await api.discardDraft());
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
    return <p className={styles.errorText}>{brandingError(state.error, 'The branding couldn’t be loaded. Refresh to try again.')}</p>;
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
        <span>{data.publishedVersion ? `Live version ${data.publishedVersion}, published ${formatWhen(data.publishedAt)}` : 'Shows HaiVE’s default look until you publish.'}</span>
        {scope === 'organization' && <Badge variant={data.adminManaged ? 'info' : 'neutral'}>{data.adminManaged ? 'Managed by Super Admin' : 'Not overridden yet'}</Badge>}
        {subtitle && <span>{subtitle}</span>}
        {!canEdit && <Badge variant="info">View only</Badge>}
      </div>

      {stale && (
        <p className={styles.planNote}>
          Someone else saved the draft after you opened it. Reloading shows their version and drops your unsaved changes.{' '}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              void queryClient
                .fetchQuery({ queryKey: STATE_QUERY, queryFn: () => api.state(), staleTime: 0 })
                .then(adopt)
                .catch((err) => toast.error(brandingError(err, 'Could not load the latest draft.')));
            }}
          >
            Reload their version
          </Button>
        </p>
      )}

      <div className={styles.tabsRow}>
        <Tabs items={TABS} activeId={tab} onChange={(t) => setTab(t as TabId)} />
      </div>

      <ErrorBoundary key={tab} fallback={(retry) => <EditorFailed retry={retry} />}>
        {tab === 'identity' && (
          <div className={styles.split}>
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
              <p className={styles.notice}>A preview of the draft. The “Live preview” tab shows the sign-in page too.</p>
            </aside>
          </div>
        )}
        {tab === 'preview' && <PreviewTab draft={draft} customTheme={caps.customTheme} removeAttribution={caps.removeAttribution} brandName={brandName} />}
        {tab === 'email' && <EmailPanel draft={draft} caps={caps} canEdit={canEdit} revision={data.draftRevision} dirty={dirty} onChange={setDraft} />}
        {tab === 'publish' && <PublishPanel state={data} dirty={dirty} canManage={canEdit} onState={applyState} />}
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
                <Button loading={saving} disabled={!canEdit} onClick={() => void save()}>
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
                <Button variant="secondary" onClick={() => setTab('publish')}>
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
        description="The draft goes back to what’s live now. Uploaded images stay in the library."
        confirmLabel="Discard draft"
        confirmLoading={reverting}
        onConfirm={() => void revertToPublished()}
        onCancel={() => setConfirmRevert(false)}
      />
    </div>
  );
}

// The sign-in page and the dashboard side by side, with the draft's theme applied to
// each box only (the same variables the theme engine sets page-wide once published).
function PreviewTab({ draft, customTheme, removeAttribution, brandName }: { draft: BrandingConfig; customTheme: boolean; removeAttribution: boolean; brandName: string }) {
  const theme = previewTheme(draft.theme, draft.mode, customTheme);
  const vars = themeVariables(theme) as CSSProperties;
  const logo = useAssetSrc(draftAssetPath(draft.mode === 'haive' ? undefined : draft.assets.logoDark ?? draft.assets.logo));
  const loginImage = useAssetSrc(draftAssetPath(draft.mode === 'haive' ? undefined : draft.assets.loginImage));
  const showPoweredBy = draft.mode === 'co_branded' || (draft.mode === 'white_label' && (draft.attribution.showPoweredBy || !removeAttribution));
  const name = draft.mode === 'haive' ? 'HaiVE AI' : brandName || 'Your brand';
  return (
    <div className={styles.split}>
      <div className={styles.stack}>
        <h3 style={{ margin: 0, fontSize: 'var(--text-sm)' }}>Sign-in page</h3>
        <div
          style={{
            ...vars,
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            minHeight: 260,
            borderRadius: 12,
            overflow: 'hidden',
            border: '1px solid var(--color-border)',
            background: 'var(--color-bg-primary, #fff)',
            color: 'var(--color-text-primary, #070707)',
          }}
        >
          <div style={{ background: 'var(--auth-panel-bg, #111)', backgroundImage: loginImage ? `url(${loginImage})` : undefined, backgroundSize: 'cover', color: '#fff', padding: 20, display: 'flex', flexDirection: 'column', gap: 10, justifyContent: 'center' }}>
            {logo && <img src={logo} alt="" style={{ maxHeight: 36, maxWidth: 140, objectFit: 'contain', alignSelf: 'flex-start' }} />}
            <strong style={{ fontSize: 18 }}>{draft.welcome.title || `Welcome to ${name}`}</strong>
            <span style={{ fontSize: 12, opacity: 0.85 }}>{draft.welcome.message || draft.tagline || 'Sign in to continue.'}</span>
          </div>
          <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 8, justifyContent: 'center' }}>
            <strong>Sign in</strong>
            <div style={{ height: 28, border: '1px solid var(--color-border, #ddd)', borderRadius: 6 }} />
            <div style={{ height: 28, border: '1px solid var(--color-border, #ddd)', borderRadius: 6 }} />
            <div style={{ height: 30, borderRadius: 'var(--button-radius, 8px)', background: 'var(--color-accent, #d96f1f)' }} />
            {showPoweredBy && <span style={{ fontSize: 11, opacity: 0.7 }}>{draft.mode === 'co_branded' ? 'with HaiVE AI' : 'Powered by HaiVE AI'}</span>}
            {(draft.support?.privacyUrl || draft.support?.termsUrl) && <span style={{ fontSize: 11, opacity: 0.7 }}>Privacy · Terms</span>}
          </div>
        </div>
      </div>
      <aside className={styles.splitAside}>
        <h3 style={{ margin: '0 0 8px', fontSize: 'var(--text-sm)' }}>Customer dashboard</h3>
        <BrandPreview
          theme={theme}
          mode={draft.mode}
          name={brandName}
          tagline={draft.tagline}
          logoId={draft.assets.logo}
          logoDarkId={draft.assets.logoDark}
          showPoweredBy={showPoweredBy}
        />
        <p className={styles.notice}>Hiding Haive branding applies to supported customer-facing screens only. Billing receipts issued by Haive and third-party notices keep their own names.</p>
      </aside>
    </div>
  );
}
