import { useState } from 'react';
import toast from 'react-hot-toast';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiArchive, FiExternalLink, FiEye, FiFileText, FiRefreshCw, FiShield } from 'react-icons/fi';
import { Button, EmptyState, SectionCard, Skeleton } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import {
  businessKnowledgeDocumentsService as api,
  stageOf,
  type BusinessKnowledgeDocument,
  type PolicyType,
} from '@/services/businessKnowledgeDocumentsService';
import { DocumentStageBadge, KnowledgeContentInput } from './KnowledgeContentInput';
import styles from '../business-knowledge.module.css';

const COPY: Record<PolicyType, { title: string; empty: string; uses: string }> = {
  privacy_policy: {
    title: 'Privacy Policy',
    empty: 'No Privacy Policy yet. Add yours so the AI can answer how your business handles personal information.',
    uses: 'The AI uses it to answer questions about how your business collects, uses and protects personal information.',
  },
  terms_and_conditions: {
    title: 'Terms & Conditions',
    empty: 'No Terms & Conditions yet. Add them so the AI can explain cancellations, obligations and conditions accurately.',
    uses: 'The AI uses them to answer questions about cancellations, customer obligations, services and conditions.',
  },
};

const SOURCE: Record<string, string> = { file: 'Uploaded file', link: 'Website link', text: 'Entered as text' };

const formatDate = (value?: string) => (value ? new Date(value).toLocaleString() : '—');

/**
 * One policy per organization (Privacy Policy, or Terms & Conditions): add it
 * from a link, typed text or a file; each change is a new version, older
 * versions stay viewable. Customer-facing by default.
 */
export function PolicyPanel({ type, canEdit }: { type: PolicyType; canEdit: boolean }) {
  const copy = COPY[type];
  const queryClient = useQueryClient();
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);

  const { data: doc, isLoading } = useQuery({
    queryKey: ['business-policy', type],
    queryFn: async () => (await api.listFiltered({ assetType: [type], status: 'active' }, 1, 1)).items[0] ?? null,
    // While it is being processed, keep the status current.
    refetchInterval: (query) => {
      const current = query.state.data as BusinessKnowledgeDocument | null | undefined;
      return current && ['uploaded', 'processing'].includes(stageOf(current)) ? 4000 : false;
    },
  });
  const { data: full } = useQuery({ queryKey: ['business-policy-full', doc?._id, doc?.version], queryFn: () => api.getOne(doc!._id), enabled: !!doc });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['business-policy', type] });
    void queryClient.invalidateQueries({ queryKey: ['business-knowledge-status'] });
  };

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(done);
      refresh();
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (isLoading) return <Skeleton height={220} />;

  return (
    <div className={styles.tabContent}>
      <SectionCard title={copy.title} icon={FiShield}>
        <div className={styles.formGrid}>
          <p className={styles.explainer}>{copy.uses}</p>
          {!doc ? (
            <EmptyState icon={FiFileText} title={`No ${copy.title} yet`} description={copy.empty} />
          ) : (
            <div className={styles.tcDocCard}>
              <div className={styles.tcDocInfo}>
                <div className={styles.policyHead}>
                  <span className={styles.docTitle}>{doc.title ?? copy.title}</span>
                  <DocumentStageBadge doc={doc} />
                </div>
                <div className={styles.policyMeta}>
                  <span>Version {doc.version ?? 1}</span>
                  <span>{SOURCE[doc.sourceKind ?? 'file']}</span>
                  <span>Last updated {formatDate(doc.updatedAt)}</span>
                  {doc.lastIndexedAt && <span>Learned by the AI {formatDate(doc.lastIndexedAt)}</span>}
                </div>
                {doc.sourceUrl && (
                  <a className={styles.muted} href={doc.sourceUrl} target="_blank" rel="noopener noreferrer">
                    <FiExternalLink aria-hidden /> {doc.sourceUrl}
                  </a>
                )}
                {stageOf(doc) === 'failed' && <span className={styles.errorText}>{doc.extractionError ?? 'Processing failed.'}</span>}
                {doc.aiSummary && <span className={styles.muted}>{doc.aiSummary}</span>}
              </div>
              <div className={styles.tcDocActions}>
                <Button type="button" variant="ghost" size="sm" leftIcon={<FiEye />} onClick={() => void api.viewFile(doc._id).catch((e) => toast.error(extractErrorMessage(e)))}>
                  View
                </Button>
                {canEdit && stageOf(doc) === 'failed' && (
                  <Button type="button" variant="outline" size="sm" leftIcon={<FiRefreshCw />} loading={busy} onClick={() => void act(() => api.retryExtraction(doc._id), 'Processing again')}>
                    Retry
                  </Button>
                )}
                {canEdit && doc.sourceKind === 'link' && stageOf(doc) !== 'processing' && (
                  <Button type="button" variant="outline" size="sm" leftIcon={<FiRefreshCw />} loading={busy} onClick={() => void act(() => api.refresh(doc._id), 'Reading the page again')}>
                    Re-read page
                  </Button>
                )}
                {canEdit && (
                  <Button type="button" variant="outline" size="sm" onClick={() => setReplacing((v) => !v)}>
                    {replacing ? 'Cancel' : 'New version'}
                  </Button>
                )}
                {canEdit && (
                  <Button type="button" variant="ghost" size="sm" leftIcon={<FiArchive />} loading={busy} onClick={() => void act(() => api.archive(doc._id), `${copy.title} archived — the AI no longer uses it`)}>
                    Archive
                  </Button>
                )}
              </div>
            </div>
          )}

          {canEdit && (!doc || replacing) && (
            <KnowledgeContentInput
              submitLabel={doc ? 'Save as new version' : `Add ${copy.title}`}
              defaultAudience="customer_facing"
              textTitle={copy.title}
              onSubmit={async (content) => {
                if (doc) await api.replace(doc._id, 'file' in content ? content : 'url' in content ? content : { ...content, title: copy.title });
                else await api.add(content, { assetType: type, title: copy.title, audience: 'customer_facing' });
                setReplacing(false);
                refresh();
              }}
            />
          )}
        </div>
      </SectionCard>

      {full?.versions && full.versions.length > 0 && (
        <SectionCard title="Version history" icon={FiFileText}>
          <ul className={styles.versionList}>
            {[...full.versions].reverse().map((v) => (
              <li key={v.version} className={styles.versionRow}>
                <span>
                  Version {v.version} · {SOURCE[v.sourceKind] ?? 'File'} · replaced {formatDate(v.replacedAt)}
                </span>
                <Button type="button" variant="ghost" size="sm" leftIcon={<FiEye />} onClick={() => void api.viewFile(full._id, v.version).catch((e) => toast.error(extractErrorMessage(e)))}>
                  View
                </Button>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
    </div>
  );
}
