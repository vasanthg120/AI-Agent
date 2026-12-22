import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiChevronRight, FiFileText, FiGlobe, FiPlusCircle, FiSearch } from 'react-icons/fi';
import { Badge, Button, EmptyState, Input, SectionCard, Skeleton } from '@/components/ui';
import {
  DOCUMENT_CATEGORIES,
  businessKnowledgeDocumentsService as api,
  categoryLabel,
  stageOf,
  type BusinessKnowledgeDocument,
  type BusinessKnowledgeDocumentFilters,
  type ProcessingStage,
} from '@/services/businessKnowledgeDocumentsService';
import { AUDIENCE_OPTIONS } from '@/services/businessKnowledgeDocumentsService';
import { DocumentStageBadge, KnowledgeContentInput } from './KnowledgeContentInput';
import { BusinessKnowledgeDocumentReviewModal } from './BusinessKnowledgeDocumentReviewModal';
import styles from '../business-knowledge.module.css';

const PAGE_SIZE = 25;

/** The search box waits for typing to pause. */
function useDebounced<T>(value: T, ms = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

// SOP & Documents: add (file, website link or typed text) with category,
// department and audience, then a searchable, filterable list. Every role that
// can open the page can browse and preview; canEdit gates adding and changing.
export function BusinessKnowledgeDocumentsSection({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [stage, setStage] = useState('');
  const [status, setStatus] = useState<'active' | 'archived'>('active');
  const [page, setPage] = useState(1);
  const [reviewing, setReviewing] = useState<BusinessKnowledgeDocument | null>(null);
  const debouncedSearch = useDebounced(search);

  const filters: BusinessKnowledgeDocumentFilters = {
    scope: 'documents',
    status,
    search: debouncedSearch.trim() || undefined,
    assetType: category ? [category] : undefined,
    processingStage: (stage || undefined) as ProcessingStage | undefined,
  };

  const { data, isLoading } = useQuery({
    queryKey: ['business-knowledge-document-list', filters, page],
    queryFn: () => api.listFiltered(filters, page, PAGE_SIZE),
    // Keeps processing documents' status live until they finish.
    refetchInterval: (query) => {
      const items = (query.state.data as { items: BusinessKnowledgeDocument[] } | undefined)?.items ?? [];
      return items.some((d) => ['uploaded', 'processing'].includes(stageOf(d))) ? 4000 : false;
    },
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['business-knowledge-document-list'] });
    void queryClient.invalidateQueries({ queryKey: ['business-knowledge-status'] });
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <div className={styles.tabContent}>
      {canEdit && (
        <SectionCard title="Add SOPs & business documents" icon={FiPlusCircle}>
          <p className={styles.explainer}>
            Handbooks, HR policies, sales processes, support and escalation procedures, product documentation… Each is read, split
            into passages and indexed for your organization only. The AI answers from it once it shows <strong>Active</strong>.
          </p>
          <KnowledgeContentInput
            submitLabel="Add to knowledge base"
            withMeta
            onSubmit={async (content, meta) => {
              await api.add(content, meta);
              setPage(1);
              refresh();
            }}
          />
        </SectionCard>
      )}

      <SectionCard title="Documents" icon={FiFileText}>
        <div className={styles.formGrid}>
          <div className={styles.filterBar}>
            <Input
              aria-label="Search documents"
              placeholder="Search title, description, department…"
              leftIcon={<FiSearch />}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
            <select className={styles.select} aria-label="Category" value={category} onChange={(e) => (setCategory(e.target.value), setPage(1))}>
              <option value="">All categories</option>
              {DOCUMENT_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            <select className={styles.select} aria-label="Processing status" value={stage} onChange={(e) => (setStage(e.target.value), setPage(1))}>
              <option value="">Any status</option>
              <option value="active">Active</option>
              <option value="processing">Processing</option>
              <option value="uploaded">Uploaded</option>
              <option value="failed">Failed</option>
            </select>
            <select className={styles.select} aria-label="Active or archived" value={status} onChange={(e) => (setStatus(e.target.value as 'active' | 'archived'), setPage(1))}>
              <option value="active">In use</option>
              <option value="archived">Archived</option>
            </select>
          </div>

          <div className={styles.listCount}>{data ? `${data.total} document${data.total === 1 ? '' : 's'}` : 'Loading…'}</div>

          {isLoading || !data ? (
            [0, 1, 2].map((i) => <Skeleton key={i} height={62} />)
          ) : data.items.length === 0 ? (
            <EmptyState
              icon={FiFileText}
              title={status === 'archived' ? 'No archived documents' : 'No documents match'}
              description={status === 'archived' ? 'Archived documents are kept here and are not used by the AI.' : 'Add a document above, or change the filters.'}
            />
          ) : (
            <div className={styles.docList}>
              {data.items.map((d) => (
                <button key={d._id} type="button" className={styles.docRow} onClick={() => setReviewing(d)}>
                  <span className={styles.docIcon}>{d.sourceKind === 'link' ? <FiGlobe /> : <FiFileText />}</span>
                  <span className={styles.docText}>
                    <span className={styles.docTitle}>{d.title ?? d.originalFilename}</span>
                    <span className={styles.docMeta}>
                      {categoryLabel(d.assetType)}
                      {d.department ? ` · ${d.department}` : ''} · v{d.version ?? 1} · updated {new Date(d.updatedAt).toLocaleDateString()}
                    </span>
                  </span>
                  <span className={styles.docBadges}>
                    <Badge variant={d.audience === 'customer_facing' || d.audience === 'public' ? 'info' : d.audience === 'confidential' ? 'warning' : 'neutral'}>
                      {AUDIENCE_OPTIONS.find((a) => a.value === (d.audience ?? 'internal'))?.short ?? 'Internal'}
                    </Badge>
                    <DocumentStageBadge doc={d} />
                  </span>
                  <FiChevronRight className={styles.docChevron} aria-hidden />
                </button>
              ))}
            </div>
          )}

          {totalPages > 1 && (
            <div className={styles.headerActions}>
              <Button type="button" variant="ghost" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                Previous
              </Button>
              <span className={styles.pageSubtitle}>
                Page {page} of {totalPages}
              </span>
              <Button type="button" variant="ghost" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          )}
        </div>
      </SectionCard>

      <BusinessKnowledgeDocumentReviewModal
        open={!!reviewing}
        document={reviewing}
        canEdit={canEdit}
        onClose={() => setReviewing(null)}
        onChanged={refresh}
      />
    </div>
  );
}
