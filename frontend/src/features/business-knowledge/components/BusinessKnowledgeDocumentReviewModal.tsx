import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { useQuery } from '@tanstack/react-query';
import { FiArchive, FiEye, FiRefreshCw, FiRotateCcw, FiTrash2 } from 'react-icons/fi';
import { Badge, Button, Input, Modal } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import {
  DOCUMENT_CATEGORIES,
  businessKnowledgeDocumentsService as api,
  stageOf,
  type Audience,
  type BusinessKnowledgeDocument,
  type UpdateBusinessKnowledgeDocumentPayload,
} from '@/services/businessKnowledgeDocumentsService';
import { AUDIENCE_OPTIONS } from '@/services/businessKnowledgeDocumentsService';
import { DocumentStageBadge, KnowledgeContentInput } from './KnowledgeContentInput';
import pageStyles from '../business-knowledge.module.css';
import styles from './BusinessKnowledgeDocumentReviewModal.module.css';

export interface BusinessKnowledgeDocumentReviewModalProps {
  open: boolean;
  document: BusinessKnowledgeDocument | null;
  canEdit: boolean;
  onClose: () => void;
  /** Anything changed (saved, replaced, archived, deleted…): lists refresh. */
  onChanged: () => void;
}

const dateOnly = (value?: string | null) => (value ? value.slice(0, 10) : '');

// One document: what the AI made of it, its details (category, department, who
// it's for, review date), its versions, and the governance actions.
export function BusinessKnowledgeDocumentReviewModal({ open, document, canEdit, onClose, onChanged }: BusinessKnowledgeDocumentReviewModalProps) {
  const [form, setForm] = useState<UpdateBusinessKnowledgeDocumentPayload>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { data: doc } = useQuery({
    queryKey: ['business-knowledge-document', document?._id],
    queryFn: () => api.getOne(document!._id),
    enabled: open && !!document,
    initialData: document ?? undefined,
    refetchInterval: (query) => {
      const current = query.state.data as BusinessKnowledgeDocument | undefined;
      return current && ['uploaded', 'processing'].includes(stageOf(current)) ? 4000 : false;
    },
  });

  useEffect(() => {
    if (!open || !document) return;
    setForm({
      title: document.title,
      assetType: document.assetType,
      description: document.description,
      department: document.department,
      audience: document.audience ?? 'internal',
      reviewDueAt: dateOnly(document.reviewDueAt) || null,
    });
    setReplacing(false);
    setConfirmDelete(false);
  }, [open, document]);

  if (!document || !doc) return null;
  const stage = stageOf(doc);
  const archived = stage === 'archived';
  const isPolicy = doc.assetType === 'privacy_policy' || doc.assetType === 'terms_and_conditions';

  const set = <K extends keyof UpdateBusinessKnowledgeDocumentPayload>(key: K, value: UpdateBusinessKnowledgeDocumentPayload[K]) => setForm((prev) => ({ ...prev, [key]: value }));

  const run = async (key: string, fn: () => Promise<unknown>, done: string, close = false) => {
    setBusy(key);
    try {
      await fn();
      toast.success(done);
      onChanged();
      if (close) onClose();
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run(
      'save',
      () => api.update(doc._id, { ...form, reviewDueAt: form.reviewDueAt ? new Date(form.reviewDueAt).toISOString() : null }),
      'Document details saved',
      true,
    );

  return (
    <Modal open={open} onClose={onClose} title={doc.title ?? doc.originalFilename} description={doc.sourceUrl ?? doc.originalFilename} maxWidth={720}>
      <div className={styles.form}>
        <div className={pageStyles.policyMeta}>
          <DocumentStageBadge doc={doc} />
          <span>Version {doc.version ?? 1}</span>
          {doc.lastIndexedAt && <span>Learned by the AI {new Date(doc.lastIndexedAt).toLocaleString()}</span>}
          {doc.pagesFetched ? <span>{doc.pagesFetched} pages read</span> : null}
        </div>
        {stage === 'failed' && <div className={styles.card}>Processing failed: {doc.extractionError ?? 'Unknown error'}</div>}
        {archived && <div className={styles.card}>Archived — kept for reference; the AI does not use it.</div>}
        {doc.aiSummary && <div className={styles.card}>{doc.aiSummary}</div>}
        {(doc.missingFields?.length > 0 || doc.inconsistencyNotes?.length > 0) && (
          <div className={styles.row}>
            {doc.missingFields.length > 0 && (
              <div className={styles.flagList}>
                <Badge variant="warning">Missing information</Badge>
                {doc.missingFields.map((f) => (
                  <span key={f}>• {f}</span>
                ))}
              </div>
            )}
            {doc.inconsistencyNotes.length > 0 && (
              <div className={styles.flagList}>
                <Badge variant="danger">Inconsistencies</Badge>
                {doc.inconsistencyNotes.map((n) => (
                  <span key={n}>• {n}</span>
                ))}
              </div>
            )}
          </div>
        )}

        <fieldset disabled={!canEdit} style={{ border: 0, padding: 0, margin: 0, display: 'contents' }}>
          <Input label="Title" value={form.title ?? ''} maxLength={200} onChange={(e) => set('title', e.target.value || undefined)} />
          <div className={pageStyles.twoColumn}>
            {!isPolicy && (
              <label className={styles.label}>
                Category
                <select className={styles.select} value={form.assetType ?? 'other'} onChange={(e) => set('assetType', e.target.value as UpdateBusinessKnowledgeDocumentPayload['assetType'])}>
                  {DOCUMENT_CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Input label="Department" value={form.department ?? ''} maxLength={100} onChange={(e) => set('department', e.target.value)} />
          </div>
          <div className={pageStyles.twoColumn}>
            <label className={styles.label}>
              Who it’s for
              <select className={styles.select} value={form.audience ?? 'internal'} onChange={(e) => set('audience', e.target.value as Audience)}>
                {AUDIENCE_OPTIONS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <Input label="Review by (optional)" type="date" value={form.reviewDueAt ?? ''} onChange={(e) => set('reviewDueAt', e.target.value || null)} />
          </div>
          <Input label="Description" value={form.description ?? ''} maxLength={2000} onChange={(e) => set('description', e.target.value)} />
        </fieldset>

        {doc.versions && doc.versions.length > 0 && (
          <div>
            <span className={styles.label}>Earlier versions</span>
            <ul className={pageStyles.versionList}>
              {[...doc.versions].reverse().map((v) => (
                <li key={v.version} className={pageStyles.versionRow}>
                  <span>
                    v{v.version} · {v.sourceUrl ?? v.originalFilename} · replaced {new Date(v.replacedAt).toLocaleDateString()}
                  </span>
                  <Button type="button" variant="ghost" size="sm" leftIcon={<FiEye />} onClick={() => void api.viewFile(doc._id, v.version).catch((e) => toast.error(extractErrorMessage(e)))}>
                    View
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {canEdit && replacing && (
          <KnowledgeContentInput
            submitLabel="Save as new version"
            onSubmit={async (content) => {
              await api.replace(doc._id, content);
              setReplacing(false);
              onChanged();
            }}
          />
        )}

        <div className={styles.footer}>
          <Button type="button" variant="ghost" leftIcon={<FiEye />} loading={busy === 'view'} onClick={() => void api.viewFile(doc._id).catch((e) => toast.error(extractErrorMessage(e)))}>
            Preview
          </Button>
          {canEdit && (
            <div className={styles.footerActions}>
              {stage === 'failed' && (
                <Button type="button" variant="outline" leftIcon={<FiRefreshCw />} loading={busy === 'retry'} onClick={() => void run('retry', () => api.retryExtraction(doc._id), 'Processing again')}>
                  Retry
                </Button>
              )}
              {doc.sourceKind === 'link' && !archived && stage !== 'processing' && (
                <Button type="button" variant="outline" leftIcon={<FiRefreshCw />} loading={busy === 'refresh'} onClick={() => void run('refresh', () => api.refresh(doc._id), 'Reading the website again')}>
                  Re-read website
                </Button>
              )}
              {!archived && stage !== 'processing' && (
                <Button type="button" variant="outline" onClick={() => setReplacing((v) => !v)}>
                  {replacing ? 'Cancel new version' : 'Replace'}
                </Button>
              )}
              {archived ? (
                <Button type="button" variant="outline" leftIcon={<FiRotateCcw />} loading={busy === 'restore'} onClick={() => void run('restore', () => api.restore(doc._id), 'Restored — the AI is learning it again', true)}>
                  Restore
                </Button>
              ) : (
                <Button type="button" variant="outline" leftIcon={<FiArchive />} loading={busy === 'archive'} onClick={() => void run('archive', () => api.archive(doc._id), 'Archived — the AI no longer uses it', true)}>
                  Archive
                </Button>
              )}
              {confirmDelete ? (
                <Button type="button" variant="danger" leftIcon={<FiTrash2 />} loading={busy === 'delete'} onClick={() => void run('delete', () => api.remove(doc._id), 'Document deleted', true)}>
                  Confirm delete
                </Button>
              ) : (
                <Button type="button" variant="ghost" leftIcon={<FiTrash2 />} onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              )}
              <Button type="button" loading={busy === 'save'} onClick={() => void save()}>
                Save details
              </Button>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
