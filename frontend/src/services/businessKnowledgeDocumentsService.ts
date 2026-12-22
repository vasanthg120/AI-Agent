import { axiosClient } from '@/api/axiosClient';

export const ASSET_TYPES = [
  'product_catalog',
  'brochure',
  'quotation',
  'price_list',
  'agreement',
  'vendor_document',
  'company_profile',
  'sales_deck',
  'marketing_material',
  'brand_guideline',
  'internal_manual',
  'terms_and_conditions',
  'privacy_policy',
  'sop',
  'employee_handbook',
  'hr_policy',
  'sales_process',
  'support_procedure',
  'product_documentation',
  'refund_cancellation_policy',
  'onboarding_procedure',
  'internal_workflow',
  'escalation_procedure',
  'department_guideline',
  'website',
  'other',
] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const POLICY_TYPES = ['privacy_policy', 'terms_and_conditions'] as const;
export type PolicyType = (typeof POLICY_TYPES)[number];

/** Categories offered in SOP & Documents (the two policies have their own tabs). */
export const DOCUMENT_CATEGORIES: { value: AssetType; label: string }[] = [
  { value: 'sop', label: 'Standard operating procedure' },
  { value: 'employee_handbook', label: 'Employee handbook' },
  { value: 'hr_policy', label: 'HR policy' },
  { value: 'sales_process', label: 'Sales process' },
  { value: 'support_procedure', label: 'Customer support procedure' },
  { value: 'product_documentation', label: 'Product & service documentation' },
  { value: 'refund_cancellation_policy', label: 'Refund & cancellation policy' },
  { value: 'onboarding_procedure', label: 'Onboarding procedure' },
  { value: 'internal_workflow', label: 'Internal workflow' },
  { value: 'escalation_procedure', label: 'Escalation procedure' },
  { value: 'department_guideline', label: 'Department guideline' },
  { value: 'product_catalog', label: 'Product catalog' },
  { value: 'price_list', label: 'Price list' },
  { value: 'brochure', label: 'Brochure' },
  { value: 'sales_deck', label: 'Sales deck' },
  { value: 'company_profile', label: 'Company profile' },
  { value: 'marketing_material', label: 'Marketing material' },
  { value: 'brand_guideline', label: 'Brand guideline' },
  { value: 'internal_manual', label: 'Internal manual' },
  { value: 'agreement', label: 'Agreement' },
  { value: 'quotation', label: 'Quotation' },
  { value: 'vendor_document', label: 'Vendor document' },
  { value: 'website', label: 'Website pages' },
  { value: 'other', label: 'Other' },
];

export function categoryLabel(type: string): string {
  if (type === 'privacy_policy') return 'Privacy Policy';
  if (type === 'terms_and_conditions') return 'Terms & Conditions';
  return DOCUMENT_CATEGORIES.find((c) => c.value === type)?.label ?? type.replace(/_/g, ' ');
}

export type Audience = 'internal' | 'customer_facing' | 'public' | 'confidential' | 'department_restricted';

/** Who a document may be given to. The AI follows these when it searches. */
export const AUDIENCE_OPTIONS: { value: Audience; label: string; short: string }[] = [
  { value: 'internal', label: 'Internal — employees only', short: 'Internal' },
  { value: 'customer_facing', label: 'Customer-safe — may be shared with customers', short: 'Customer-safe' },
  { value: 'public', label: 'Public — already published', short: 'Public' },
  { value: 'department_restricted', label: 'One department — only the department above', short: 'One department' },
  { value: 'confidential', label: 'Confidential — owners and admins only', short: 'Confidential' },
];
export type ProcessingStage = 'uploaded' | 'processing' | 'active' | 'failed';
export type SourceKind = 'file' | 'link' | 'text';

export interface BusinessKnowledgeDocumentVersion {
  version: number;
  sourceKind: SourceKind;
  originalFilename: string;
  fileSizeBytes: number;
  sourceUrl?: string;
  uploadedAt: string;
  replacedAt: string;
}

export interface BusinessKnowledgeDocument {
  _id: string;
  organizationId: string;
  uploadedBy: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  gridFsFileId: string;
  fileFormat: 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'xls' | 'csv' | 'image' | 'html' | 'txt' | 'md';
  assetType: AssetType;
  title?: string;
  description?: string;
  department?: string;
  audience?: Audience;
  status?: 'active' | 'archived';
  version?: number;
  versions?: BusinessKnowledgeDocumentVersion[];
  sourceKind?: SourceKind;
  sourceUrl?: string;
  lastFetchedAt?: string;
  pagesFetched?: number;
  reviewDueAt?: string;
  processingStage?: ProcessingStage;
  lastIndexedAt?: string;
  extractionStatus: 'processing' | 'completed' | 'failed';
  extractionError?: string;
  reviewStatus: 'needs_review' | 'reviewed';
  reviewedBy?: string;
  reviewedAt?: string;
  aiSummary?: string;
  keyTopics: string[];
  extractedEntities: Record<string, unknown>;
  missingFields: string[];
  inconsistencyNotes: string[];
  createdAt: string;
  updatedAt: string;
}

/** Where a document is, as the person sees it (documents from before stages existed included). */
export function stageOf(doc: BusinessKnowledgeDocument): 'uploaded' | 'processing' | 'active' | 'failed' | 'archived' {
  if (doc.status === 'archived') return 'archived';
  if (doc.processingStage) return doc.processingStage;
  return doc.extractionStatus === 'completed' ? 'active' : doc.extractionStatus === 'failed' ? 'failed' : 'processing';
}

export interface BusinessKnowledgeDocumentFilters {
  assetType?: string[];
  extractionStatus?: string;
  reviewStatus?: 'needs_review' | 'reviewed';
  search?: string;
  status?: 'active' | 'archived';
  processingStage?: ProcessingStage;
  department?: string;
  sourceKind?: SourceKind;
  scope?: 'documents' | 'policies';
}

export interface DocumentMeta {
  assetType?: AssetType;
  title?: string;
  description?: string;
  department?: string;
  audience?: Audience;
}

export interface UpdateBusinessKnowledgeDocumentPayload extends DocumentMeta {
  keyTopics?: string[];
  reviewDueAt?: string | null;
}

export type NewContent = { file: File } | { url: string } | { text: string; title?: string };

export interface ListBusinessKnowledgeDocumentsResult {
  items: BusinessKnowledgeDocument[];
  total: number;
  page: number;
  pageSize: number;
}

export interface KnowledgeStatus {
  totalActive: number;
  indexed: number;
  pending: number;
  failed: number;
  archived: number;
  reviewDue: number;
  lastIndexedAt: string | null;
  health: 'healthy' | 'attention' | 'empty';
  policies: Record<PolicyType, { id: string; stage: ProcessingStage; version: number } | null>;
  failedDocuments: { id: string; title: string; error?: string; assetType: string }[];
}

export interface BusinessBrief {
  text: string;
  enabled: boolean;
  source: 'auto' | 'edited';
  status: 'idle' | 'generating' | 'failed';
  error?: string;
  stale: boolean;
  generatedAt?: string;
  editedAt?: string;
  sourceCount: number;
  maxLength: number;
}

function toFilterParams(filters: BusinessKnowledgeDocumentFilters, extra?: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = { ...extra };
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === '') continue;
    params[key] = Array.isArray(value) ? value.join(',') : value;
  }
  return params;
}

function metaForm(form: FormData, meta: DocumentMeta) {
  for (const [key, value] of Object.entries(meta)) if (value) form.append(key, value);
}

const BASE = '/business-knowledge/documents';

export const businessKnowledgeDocumentsService = {
  async upload(file: File, meta: DocumentMeta = {}): Promise<BusinessKnowledgeDocument> {
    const form = new FormData();
    form.append('file', file);
    metaForm(form, meta);
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(BASE, form);
    return data;
  },

  async addLink(url: string, meta: DocumentMeta = {}): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/links`, { url, ...meta });
    return data;
  },

  async addText(text: string, meta: DocumentMeta = {}): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/text`, { text, ...meta });
    return data;
  },

  /** Adds content of any kind. */
  async add(content: NewContent, meta: DocumentMeta = {}): Promise<BusinessKnowledgeDocument> {
    if ('file' in content) return this.upload(content.file, meta);
    if ('url' in content) return this.addLink(content.url, meta);
    return this.addText(content.text, { ...meta, title: meta.title ?? content.title });
  },

  async replace(id: string, content: NewContent): Promise<BusinessKnowledgeDocument> {
    let body: FormData | Record<string, string | undefined>;
    if ('file' in content) {
      body = new FormData();
      body.append('file', content.file);
    } else if ('url' in content) body = { url: content.url };
    else body = { text: content.text, title: content.title };
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/${id}/replace`, body);
    return data;
  },

  async listFiltered(filters: BusinessKnowledgeDocumentFilters, page: number, pageSize: number): Promise<ListBusinessKnowledgeDocumentsResult> {
    const { data } = await axiosClient.get<ListBusinessKnowledgeDocumentsResult>(`${BASE}/query`, { params: toFilterParams(filters, { page, pageSize }) });
    return data;
  },

  async getOne(id: string): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.get<BusinessKnowledgeDocument>(`${BASE}/${id}`);
    return data;
  },

  async status(): Promise<KnowledgeStatus> {
    const { data } = await axiosClient.get<KnowledgeStatus>(`${BASE}/status`);
    return data;
  },

  async update(id: string, payload: UpdateBusinessKnowledgeDocumentPayload): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.patch<BusinessKnowledgeDocument>(`${BASE}/${id}`, payload);
    return data;
  },

  async retryExtraction(id: string): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/${id}/retry-extraction`);
    return data;
  },

  async refresh(id: string): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/${id}/refresh`);
    return data;
  },

  async archive(id: string): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/${id}/archive`);
    return data;
  },

  async restore(id: string): Promise<BusinessKnowledgeDocument> {
    const { data } = await axiosClient.post<BusinessKnowledgeDocument>(`${BASE}/${id}/restore`);
    return data;
  },

  async remove(id: string): Promise<void> {
    await axiosClient.delete(`${BASE}/${id}`);
  },

  /** Opens the current file (or an earlier version) in a new tab, fetched with the session. */
  async viewFile(id: string, version?: number): Promise<void> {
    const path = version ? `${BASE}/${id}/versions/${version}/file` : `${BASE}/${id}/file`;
    const response = await axiosClient.get(path, { responseType: 'blob' });
    const url = URL.createObjectURL(response.data as Blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  },
};

export const businessBriefService = {
  async get(): Promise<BusinessBrief> {
    const { data } = await axiosClient.get<BusinessBrief>('/business-knowledge/brief');
    return data;
  },
  async update(patch: { text?: string; enabled?: boolean }): Promise<BusinessBrief> {
    const { data } = await axiosClient.put<BusinessBrief>('/business-knowledge/brief', patch);
    return data;
  },
  async regenerate(): Promise<BusinessBrief> {
    const { data } = await axiosClient.post<BusinessBrief>('/business-knowledge/brief/regenerate');
    return data;
  },
};
