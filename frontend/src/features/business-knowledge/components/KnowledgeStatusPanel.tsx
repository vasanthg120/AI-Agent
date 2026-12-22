import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiActivity, FiAlertTriangle, FiArchive, FiCheckCircle, FiClock, FiCpu, FiDatabase, FiLoader, FiRefreshCw } from 'react-icons/fi';
import { Badge, Button, SectionCard, Skeleton, StatTile, Switch } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { businessBriefService, businessKnowledgeDocumentsService as api, categoryLabel, type BusinessBrief } from '@/services/businessKnowledgeDocumentsService';
import styles from '../business-knowledge.module.css';

const HEALTH = {
  healthy: { icon: FiCheckCircle, text: 'Healthy — every document in use has been learned by the AI.' },
  attention: { icon: FiAlertTriangle, text: 'Needs attention — some documents failed or are due for review.' },
  empty: { icon: FiDatabase, text: 'Empty — add your policies and documents so the AI can answer from them.' },
} as const;

const when = (value?: string | null) => (value ? new Date(value).toLocaleString() : 'Never');

/** What the AI knows about the business: indexing health, and the brief every agent reads. */
export function KnowledgeStatusPanel({ canEdit }: { canEdit: boolean }) {
  const { data: status, isLoading } = useQuery({
    queryKey: ['business-knowledge-status'],
    queryFn: () => api.status(),
    refetchInterval: (query) => ((query.state.data as { pending?: number } | undefined)?.pending ? 5000 : false),
  });

  if (isLoading || !status) return <Skeleton height={320} />;
  const health = HEALTH[status.health];
  const HealthIcon = health.icon;

  return (
    <div className={styles.tabContent}>
      <SectionCard title="AI Knowledge Status" icon={FiActivity}>
        <div className={styles.formGrid}>
          <div className={clsx(styles.healthBanner, styles[`health_${status.health}`])} role="status">
            <HealthIcon aria-hidden /> {health.text}
          </div>
          <div className={styles.statsGrid}>
            <StatTile icon={FiDatabase} label="Active documents" value={status.totalActive} />
            <StatTile icon={FiCheckCircle} label="Indexed (used by the AI)" value={status.indexed} />
            <StatTile icon={FiLoader} label="Pending processing" value={status.pending} />
            <StatTile icon={FiAlertTriangle} label="Failed" value={status.failed} />
            <StatTile icon={FiArchive} label="Archived" value={status.archived} />
            <StatTile icon={FiClock} label="Due for review" value={status.reviewDue} />
          </div>
          <div className={styles.policyMeta}>
            <span>Last successful indexing: {when(status.lastIndexedAt)}</span>
            <span>
              Privacy Policy:{' '}
              {status.policies.privacy_policy ? <Badge variant="success">v{status.policies.privacy_policy.version} · {status.policies.privacy_policy.stage}</Badge> : <Badge variant="warning">Missing</Badge>}
            </span>
            <span>
              Terms & Conditions:{' '}
              {status.policies.terms_and_conditions ? <Badge variant="success">v{status.policies.terms_and_conditions.version} · {status.policies.terms_and_conditions.stage}</Badge> : <Badge variant="warning">Missing</Badge>}
            </span>
          </div>
          {status.failedDocuments.length > 0 && (
            <ul className={styles.versionList}>
              {status.failedDocuments.map((d) => (
                <li key={d.id} className={styles.versionRow}>
                  <span>
                    <strong>{d.title}</strong> ({categoryLabel(d.assetType)}) — <span className={styles.errorText}>{d.error ?? 'failed'}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SectionCard>

      <BusinessBriefCard canEdit={canEdit} />
    </div>
  );
}

function BusinessBriefCard({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient();
  const { data: brief } = useQuery({
    queryKey: ['business-brief'],
    queryFn: () => businessBriefService.get(),
    refetchInterval: (query) => ((query.state.data as BusinessBrief | undefined)?.status === 'generating' ? 4000 : false),
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setDraft(null), [brief?.generatedAt, brief?.editedAt]);

  if (!brief) return <Skeleton height={240} />;

  const apply = async (key: string, fn: () => Promise<BusinessBrief>, done: string) => {
    setBusy(key);
    try {
      queryClient.setQueryData(['business-brief'], await fn());
      setDraft(null);
      toast.success(done);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const text = draft ?? brief.text;

  return (
    <SectionCard title="Business brief — what every AI agent knows about you" icon={FiCpu}>
      <div className={styles.formGrid}>
        <p className={styles.explainer}>
          Written automatically from your profile, policies, documents and website, and given to every AI agent on every conversation so it
          speaks as part of your business. Details are still looked up in the knowledge base when needed.
        </p>
        <div className={styles.policyMeta}>
          <Badge variant={brief.source === 'edited' ? 'info' : 'accent'}>{brief.source === 'edited' ? 'Edited by your team' : 'Written by the AI'}</Badge>
          {brief.status === 'generating' && <Badge variant="info">Updating…</Badge>}
          {brief.status === 'failed' && <Badge variant="danger">{brief.error ?? 'Couldn’t be written'}</Badge>}
          <span>{brief.source === 'edited' ? `Edited ${when(brief.editedAt)}` : `Written ${when(brief.generatedAt)}`}</span>
          {brief.sourceCount > 0 && <span>From {brief.sourceCount} sources</span>}
        </div>
        {brief.stale && (
          <div className={clsx(styles.healthBanner, styles.health_attention)}>
            <FiAlertTriangle aria-hidden /> Your knowledge changed since this brief was edited. Rewrite it to include the changes (this replaces your edits).
          </div>
        )}
        <textarea
          className={clsx(styles.textarea, styles.briefText)}
          aria-label="Business brief"
          value={text}
          maxLength={brief.maxLength}
          disabled={!canEdit}
          placeholder="Nothing yet — it is written as soon as you add your profile, a policy, a document or a website link."
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className={styles.policyHead}>
          <Switch
            checked={brief.enabled}
            disabled={!canEdit || busy !== null}
            label="Give this brief to every AI agent"
            onChange={(enabled) => void apply('toggle', () => businessBriefService.update({ enabled }), enabled ? 'Brief turned on' : 'Brief turned off')}
          />
          {canEdit && (
            <div className={styles.rowEnd}>
              <Button type="button" variant="outline" leftIcon={<FiRefreshCw />} loading={busy === 'regen'} disabled={busy !== null} onClick={() => void apply('regen', () => businessBriefService.regenerate(), 'Brief rewritten from your knowledge')}>
                Rewrite from knowledge
              </Button>
              {draft !== null && draft !== brief.text && (
                <Button type="button" loading={busy === 'save'} disabled={busy !== null} onClick={() => void apply('save', () => businessBriefService.update({ text: draft }), 'Brief saved — agents use it within a minute')}>
                  Save brief
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </SectionCard>
  );
}
