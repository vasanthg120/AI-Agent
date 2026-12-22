import { useState } from 'react';
import toast from 'react-hot-toast';
import { FiEdit3, FiLink, FiUploadCloud } from 'react-icons/fi';
import clsx from 'clsx';
import { Badge, Button, Input } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import {
  DOCUMENT_CATEGORIES,
  type Audience,
  type BusinessKnowledgeDocument,
  type DocumentMeta,
  type NewContent,
  stageOf,
} from '@/services/businessKnowledgeDocumentsService';
import { AUDIENCE_OPTIONS } from '@/services/businessKnowledgeDocumentsService';
import styles from '../business-knowledge.module.css';

export const ACCEPTED_EXTENSIONS = '.pdf,.docx,.txt,.md,.pptx,.xlsx,.xls,.csv,.html,.htm,.png,.jpg,.jpeg,.webp';
const MAX_BYTES = 25 * 1024 * 1024;

const STAGE: Record<ReturnType<typeof stageOf>, { label: string; variant: 'neutral' | 'info' | 'success' | 'danger' | 'warning' }> = {
  uploaded: { label: 'Uploaded', variant: 'neutral' },
  processing: { label: 'Processing', variant: 'info' },
  active: { label: 'Active', variant: 'success' },
  failed: { label: 'Failed', variant: 'danger' },
  archived: { label: 'Archived', variant: 'warning' },
};

/** Where a document is in the pipeline: Uploaded → Processing (extract, chunk, index) → Active, or Failed / Archived. */
export function DocumentStageBadge({ doc }: { doc: BusinessKnowledgeDocument }) {
  const stage = STAGE[stageOf(doc)];
  return (
    <Badge variant={stage.variant} dot title={doc.extractionError}>
      {stage.label}
    </Badge>
  );
}

type Mode = 'file' | 'url' | 'text';

const MODES: { id: Mode; label: string; icon: typeof FiUploadCloud }[] = [
  { id: 'file', label: 'Upload a file', icon: FiUploadCloud },
  { id: 'url', label: 'Website link', icon: FiLink },
  { id: 'text', label: 'Type it in', icon: FiEdit3 },
];

/**
 * One way in for knowledge: a file, a website link (the page and the same-site
 * pages it links to are read), or typed text. With `withMeta` it also asks for
 * the category, department and who the content is for.
 */
export function KnowledgeContentInput({
  submitLabel,
  withMeta,
  defaultAudience = 'internal',
  textTitle,
  onSubmit,
}: {
  submitLabel: string;
  withMeta?: boolean;
  defaultAudience?: Audience;
  /** Title given to typed text when no meta is asked for (e.g. "Privacy Policy"). */
  textTitle?: string;
  onSubmit: (content: NewContent, meta: DocumentMeta) => Promise<unknown>;
}) {
  const [mode, setMode] = useState<Mode>('file');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [meta, setMeta] = useState<DocumentMeta>({ assetType: 'sop', audience: defaultAudience });
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);

  const pick = (f: File | undefined) => {
    if (!f) return;
    const ext = `.${f.name.split('.').pop()?.toLowerCase()}`;
    if (ext === '.doc') return void toast.error('Older Word .doc files can’t be read. Save it as .docx or PDF first.');
    if (!ACCEPTED_EXTENSIONS.split(',').includes(ext)) return void toast.error(`${f.name}: this file type isn’t supported.`);
    if (f.size > MAX_BYTES) return void toast.error(`${f.name} is larger than 25 MB.`);
    setFile(f);
  };

  const ready = mode === 'file' ? !!file : mode === 'url' ? url.trim().length > 3 : text.trim().length > 0;

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      const content: NewContent = mode === 'file' ? { file: file! } : mode === 'url' ? { url: url.trim() } : { text: text.trim(), title: meta.title || textTitle };
      await onSubmit(content, withMeta ? meta : {});
      setFile(null);
      setUrl('');
      setText('');
      setMeta((m) => ({ ...m, title: '', description: '' }));
      toast.success(mode === 'url' ? 'Website read — the AI is learning it now' : 'Added — the AI is learning it now');
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.formGrid}>
      <div className={styles.modeSwitch} role="tablist" aria-label="How to add it">
        {MODES.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={mode === id}
            className={clsx(styles.modeButton, mode === id && styles.modeButtonActive)}
            onClick={() => setMode(id)}
          >
            <Icon aria-hidden /> {label}
          </button>
        ))}
      </div>

      {mode === 'file' && (
        <label
          className={styles.tcDropzone}
          style={dragging ? { borderColor: 'var(--color-accent)' } : undefined}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            pick(e.dataTransfer.files?.[0]);
          }}
        >
          <input type="file" accept={ACCEPTED_EXTENSIONS} style={{ display: 'none' }} onChange={(e) => pick(e.target.files?.[0])} />
          <span className={styles.tcDropzoneIcon}>
            <FiUploadCloud size={18} />
          </span>
          <span className={styles.tcDropzoneText}>{file ? file.name : 'Drop a file here, or click to choose one'}</span>
          <span className={styles.tcDropzoneHint}>PDF, DOCX, TXT or Markdown (also PowerPoint, Excel, CSV, images) · up to 25 MB</span>
        </label>
      )}
      {mode === 'url' && (
        <Input
          label="Website address"
          placeholder="https://www.yourcompany.com/about"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          hint="We read this page and up to 19 more pages it links to on the same site (About, Products, FAQ… first), and read it again every week — a new version is made only when the site changed."
        />
      )}
      {mode === 'text' && (
        <label>
          <span className={styles.fieldLabel}>Text</span>
          <textarea className={clsx(styles.textarea, styles.briefText)} value={text} maxLength={200_000} onChange={(e) => setText(e.target.value)} placeholder="Paste or type the content here." />
        </label>
      )}

      {withMeta && (
        <>
          <div className={styles.twoColumn}>
            <Input label="Title (optional)" value={meta.title ?? ''} maxLength={200} onChange={(e) => setMeta({ ...meta, title: e.target.value })} />
            <label>
              <span className={styles.fieldLabel}>Category</span>
              <select className={styles.select} value={meta.assetType} onChange={(e) => setMeta({ ...meta, assetType: e.target.value as DocumentMeta['assetType'] })}>
                {DOCUMENT_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className={styles.twoColumn}>
            <Input label="Department (optional)" placeholder="Sales, Support, HR…" value={meta.department ?? ''} maxLength={100} onChange={(e) => setMeta({ ...meta, department: e.target.value })} />
            <label>
              <span className={styles.fieldLabel}>Who it’s for</span>
              <select className={styles.select} value={meta.audience} onChange={(e) => setMeta({ ...meta, audience: e.target.value as Audience })}>
                {AUDIENCE_OPTIONS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <Input label="Description (optional)" value={meta.description ?? ''} maxLength={2000} onChange={(e) => setMeta({ ...meta, description: e.target.value })} />
        </>
      )}

      <div className={styles.rowEnd}>
        <Button type="button" loading={busy} disabled={!ready || busy} onClick={() => void submit()}>
          {busy && mode === 'url' ? 'Reading the website…' : submitLabel}
        </Button>
      </div>
    </div>
  );
}
