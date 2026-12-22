import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type BusinessKnowledgeDocumentDocument = BusinessKnowledgeDocument & Document<Types.ObjectId>;

// Every asset type named in the spec (catalog, brochure, quotation, price
// list, agreement, vendor document, company profile, sales deck, marketing
// material, brand guideline, internal manual) goes through the identical
// GridFS -> extract -> index pipeline, differing only in classification —
// one schema discriminated by assetType, mirroring FinanceDocument's own
// one-schema/documentFormat-discriminator precedent, not eleven near-
// identical schemas.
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
  // The Business Profile's document-based Terms & Conditions upload (see
  // BusinessKnowledgeDocumentsService's generic upload/extract/delete flow —
  // unchanged; this is purely a classification value, treated as a
  // singleton-per-org by convention in the frontend's TermsAndConditionsPolicy
  // component, "latest wins" via Replace Document deleting the old one first).
  'terms_and_conditions',
  'privacy_policy',
  // SOP & Documents categories.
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
  // Pages read from a website link.
  'website',
  'other',
] as const;
export type BusinessKnowledgeAssetType = (typeof ASSET_TYPES)[number];

/** The two policies managed on their own tabs: one active document each per organization. */
export const POLICY_TYPES = ['privacy_policy', 'terms_and_conditions'] as const;
export type BusinessPolicyType = (typeof POLICY_TYPES)[number];

/** Where a document's content came from. */
export const SOURCE_KINDS = ['file', 'link', 'text'] as const;
export type BusinessKnowledgeSourceKind = (typeof SOURCE_KINDS)[number];

/**
 * Who the content is for, enforced when the AI searches (python-agent app/rag/knowledge_access.py):
 *  - internal: employees only (the default). Never used to write to a customer.
 *  - customer_facing: checked, may be quoted to customers.
 *  - public: already published.
 *  - confidential: owners and administrators only.
 *  - department_restricted: the document's own department, owners and administrators.
 */
export const AUDIENCES = ['internal', 'customer_facing', 'public', 'confidential', 'department_restricted'] as const;
export type BusinessKnowledgeAudience = (typeof AUDIENCES)[number];

/**
 * Where a document is in the pipeline: uploaded (stored, queued) → processing
 * (text extraction, chunking, embedding, indexing — one python-agent call) →
 * active (searchable by the AI) or failed (retryable). Archived documents keep
 * their stage but have no vectors: they are never retrieved.
 */
export const PROCESSING_STAGES = ['uploaded', 'processing', 'active', 'failed'] as const;
export type BusinessKnowledgeProcessingStage = (typeof PROCESSING_STAGES)[number];

/** A superseded version, kept for history (its file stays in GridFS; its vectors are removed). */
export interface BusinessKnowledgeDocumentVersion {
  version: number;
  sourceKind: BusinessKnowledgeSourceKind;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  gridFsFileId: string;
  sourceUrl?: string;
  uploadedBy?: string;
  uploadedAt: Date;
  replacedBy?: string;
  replacedAt: Date;
}

@Schema({ timestamps: true, collection: 'business_knowledge_documents' })
export class BusinessKnowledgeDocument {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ index: true })
  uploadedBy: string;

  // ---- file / storage ----
  @Prop({ required: true })
  originalFilename: string;

  @Prop({ required: true })
  mimeType: string;

  @Prop({ required: true })
  fileSizeBytes: number;

  @Prop({ required: true })
  gridFsFileId: string;

  // ---- source ----
  // file: an upload; link: text read from a website (stored in GridFS as .md, so
  // reprocessing never needs the site); text: typed in directly (stored as .md).
  @Prop({ enum: SOURCE_KINDS, default: 'file', index: true })
  sourceKind: BusinessKnowledgeSourceKind;

  @Prop()
  sourceUrl?: string;

  @Prop()
  lastFetchedAt?: Date;

  @Prop()
  pagesFetched?: number;

  // sha256 of the readable text last read from the link (date line excluded):
  // a scheduled re-read only makes a new version when the website changed.
  @Prop()
  contentHash?: string;

  // ---- management metadata ----
  @Prop()
  description?: string;

  @Prop({ index: true })
  department?: string;

  @Prop({ enum: AUDIENCES, default: 'internal' })
  audience: BusinessKnowledgeAudience;

  @Prop({ enum: ['active', 'archived'], default: 'active', index: true })
  status: 'active' | 'archived';

  @Prop()
  archivedAt?: Date;

  @Prop()
  archivedBy?: string;

  @Prop({ default: 1 })
  version: number;

  @Prop({ type: [Object], default: [] })
  versions: BusinessKnowledgeDocumentVersion[];

  // A date by which the document should be checked again (future reminders).
  @Prop()
  reviewDueAt?: Date;

  @Prop({ enum: ['pdf', 'docx', 'pptx', 'xlsx', 'xls', 'csv', 'image', 'html', 'txt', 'md'], required: true })
  fileFormat: 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'xls' | 'csv' | 'image' | 'html' | 'txt' | 'md';

  // ---- classification ----
  @Prop({ enum: ASSET_TYPES, required: true, index: true })
  assetType: BusinessKnowledgeAssetType;

  // AI-suggested short human title, editable — same "judgment field, always
  // a confident answer" philosophy as assetType (see Phase 14a plan notes'
  // extraction-philosophy discussion).
  @Prop()
  title?: string;

  // ---- processing lifecycle ----
  @Prop({ enum: ['processing', 'completed', 'failed'], default: 'processing', index: true })
  extractionStatus: 'processing' | 'completed' | 'failed';

  @Prop()
  extractionError?: string;

  @Prop({ enum: PROCESSING_STAGES, default: 'uploaded', index: true })
  processingStage: BusinessKnowledgeProcessingStage;

  @Prop({ default: 0 })
  processingAttempts: number;

  @Prop()
  processingStartedAt?: Date;

  // When its vectors were last written (it became searchable).
  @Prop()
  lastIndexedAt?: Date;

  // Never a gate on retrievability — a document counts (is embedded and
  // chat-reachable) the instant extraction completes, regardless of human
  // review, same "shared instantly" decision as Finance's own precedent
  // (confirmed with the user before building this). Only drives a "needs
  // review" banner/count.
  @Prop({ enum: ['needs_review', 'reviewed'], default: 'needs_review', index: true })
  reviewStatus: 'needs_review' | 'reviewed';

  @Prop()
  reviewedBy?: string;

  @Prop()
  reviewedAt?: Date;

  // ---- AI output ----
  @Prop()
  aiSummary?: string;

  @Prop({ type: [String], default: [] })
  keyTopics: string[];

  // Concrete named entities/figures actually present (product names, SKUs,
  // prices, dates, contacts, vendor names) — only what the document
  // explicitly states, never inferred (the "factual field" half of the
  // hybrid extraction philosophy).
  @Prop({ type: Object, default: {} })
  extractedEntities: Record<string, unknown>;

  @Prop({ type: [String], default: [] })
  missingFields: string[];

  @Prop({ type: [String], default: [] })
  inconsistencyNotes: string[];

  // ---- RAG linkage ----
  @Prop()
  vectorDocumentId?: string;

  @Prop({ default: 0 })
  vectorChunkCount: number;

  createdAt: Date;
  updatedAt: Date;
}

export const BusinessKnowledgeDocumentSchema = SchemaFactory.createForClass(BusinessKnowledgeDocument);
BusinessKnowledgeDocumentSchema.index({ organizationId: 1, createdAt: -1 });
BusinessKnowledgeDocumentSchema.index({ organizationId: 1, assetType: 1 });
BusinessKnowledgeDocumentSchema.index({ organizationId: 1, status: 1, processingStage: 1 });
