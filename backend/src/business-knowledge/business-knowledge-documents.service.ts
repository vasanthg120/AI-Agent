import { createHash, randomUUID } from 'crypto';
import { HttpService } from '@nestjs/axios';
import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit, Optional, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { AxiosError } from 'axios';
import { FilterQuery, Model } from 'mongoose';
import FormData from 'form-data';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { ReservationService } from '../billing/reservation.service';
import { ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import {
  BusinessKnowledgeAssetType,
  BusinessKnowledgeAudience,
  BusinessKnowledgeDocument,
  BusinessKnowledgeDocumentDocument,
  BusinessKnowledgeSourceKind,
  BusinessPolicyType,
  POLICY_TYPES,
} from './schemas/business-knowledge-document.schema';
import { BusinessKnowledgeGridFsService } from './business-knowledge-gridfs.service';
import { BusinessBriefService } from './business-brief.service';
import { BusinessKnowledgeDocumentListQueryDto } from './dto/business-knowledge-document-list-query.dto';
import { UpdateBusinessKnowledgeDocumentDto } from './dto/update-business-knowledge-document.dto';
import { buildBusinessKnowledgeDocumentMatchStage } from './business-knowledge-filter.util';

const FILE_FORMAT_BY_EXT: Record<string, BusinessKnowledgeDocument['fileFormat']> = {
  pdf: 'pdf',
  docx: 'docx',
  pptx: 'pptx',
  xlsx: 'xlsx',
  xls: 'xls',
  csv: 'csv',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  html: 'html',
  htm: 'html',
  txt: 'txt',
  md: 'md',
};

/** A document whose processing started this long ago and never finished was interrupted (restart, crash). */
const STUCK_AFTER_MS = 15 * 60 * 1000;
/** How often a website link is read again. */
export const LINK_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Links re-read per scheduled run (each is a few page fetches). */
const LINK_REFRESH_BATCH = 20;

/** The longest text accepted when typed in directly (a policy or procedure). */
export const MAX_TEXT_CHARS = 200_000;

/** Details an administrator gives when adding a document; anything left out is classified by the AI. */
export interface BusinessKnowledgeDocumentMeta {
  assetType?: BusinessKnowledgeAssetType;
  title?: string;
  description?: string;
  department?: string;
  audience?: BusinessKnowledgeAudience;
}

/** The new content of a document (an upload, a website link or typed text). */
export type BusinessKnowledgeSource =
  | { kind: 'file'; file: Express.Multer.File }
  | { kind: 'link'; url: string }
  | { kind: 'text'; text: string; title?: string };

interface StoredContent {
  sourceKind: BusinessKnowledgeSourceKind;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  fileFormat: BusinessKnowledgeDocument['fileFormat'];
  buffer: Buffer;
  sourceUrl?: string;
  pagesFetched?: number;
  suggestedTitle?: string;
  contentHash?: string;
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const isPolicy = (type: string): type is BusinessPolicyType => (POLICY_TYPES as readonly string[]).includes(type);

/** A reason python-agent gave (e.g. why a link couldn't be read), else the error's own message. */
function upstreamMessage(err: unknown): string {
  const detail = (err as AxiosError<{ detail?: unknown }>)?.response?.data?.detail;
  return typeof detail === 'string' ? detail : (err as Error).message;
}

// Business Knowledge documents: SOPs, handbooks, policies, catalogs, website
// pages, typed-in text. Every one goes through the same pipeline — stored in
// GridFS first (never lost), then a python-agent call that extracts the text,
// classifies it, splits it into chunks, embeds them and indexes them in Qdrant
// with the organization's id — which now runs in the background: the request
// returns as soon as the content is stored and the credits are reserved.
//
// Governance: only active (not archived) documents have vectors. Archiving or
// deleting removes them; replacing a document keeps the old version's file for
// history but removes its vectors once the new version is indexed, so the AI
// never sees two versions of the same document.
@Injectable()
export class BusinessKnowledgeDocumentsService implements OnModuleInit {
  private readonly logger = new Logger(BusinessKnowledgeDocumentsService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(BusinessKnowledgeDocument.name) private documentModel: Model<BusinessKnowledgeDocumentDocument>,
    private gridFs: BusinessKnowledgeGridFsService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private reservations: ReservationService,
    private brief: BusinessBriefService,
    @Optional() private audit?: AuditService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  /** Documents from before processing stages existed get one; documents whose processing was interrupted become retryable. */
  async onModuleInit(): Promise<void> {
    try {
      await this.documentModel.updateMany({ processingStage: { $exists: false }, extractionStatus: 'completed' }, { $set: { processingStage: 'active' } }).exec();
      await this.documentModel.updateMany({ processingStage: { $exists: false }, extractionStatus: 'failed' }, { $set: { processingStage: 'failed' } }).exec();
      await this.documentModel.updateMany({ status: { $exists: false } }, { $set: { status: 'active' } }).exec();
      await this.documentModel
        .updateMany({ audience: { $exists: false }, assetType: { $in: [...POLICY_TYPES] } }, { $set: { audience: 'customer_facing' } })
        .exec();
      await this.failStuck();
    } catch (err) {
      this.logger.warn(`Business knowledge start-up checks failed: ${(err as Error).message}`);
    }
  }

  /** Marks documents whose processing never finished as failed, so they can be retried. */
  async failStuck(now = new Date()): Promise<number> {
    const res = await this.documentModel
      .updateMany(
        {
          $or: [
            { processingStage: 'processing', processingStartedAt: { $lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
            { processingStage: { $exists: false }, extractionStatus: 'processing', updatedAt: { $lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
          ],
        },
        { $set: { processingStage: 'failed', extractionStatus: 'failed', extractionError: 'Processing was interrupted. Retry to process it again.' } },
      )
      .exec();
    return res.modifiedCount;
  }

  // ---------------------------------------------------------------- adding

  async upload(organizationId: string, userId: string, file: Express.Multer.File, meta: BusinessKnowledgeDocumentMeta = {}): Promise<BusinessKnowledgeDocumentDocument> {
    return this.add(organizationId, userId, { kind: 'file', file }, meta);
  }

  /**
   * Adds a document from an upload, a website link or typed text, and starts
   * processing it. A policy (Privacy Policy, Terms & Conditions) is one document
   * per organization: adding one when it exists replaces it with a new version.
   */
  async add(organizationId: string, userId: string, source: BusinessKnowledgeSource, meta: BusinessKnowledgeDocumentMeta = {}): Promise<BusinessKnowledgeDocumentDocument> {
    if (meta.assetType && isPolicy(meta.assetType)) {
      const current = await this.currentPolicy(organizationId, meta.assetType);
      if (current) return this.replace(current._id.toString(), organizationId, userId, source);
    }
    const content = await this.prepare(organizationId, userId, source);
    const gridFsFileId = await this.gridFs.upload(content.originalFilename, content.buffer, { organizationId, uploadedBy: userId });
    const created = await this.documentModel.create({
      organizationId,
      uploadedBy: userId,
      originalFilename: content.originalFilename,
      mimeType: content.mimeType,
      fileSizeBytes: content.fileSizeBytes,
      gridFsFileId,
      fileFormat: content.fileFormat,
      sourceKind: content.sourceKind,
      sourceUrl: content.sourceUrl,
      lastFetchedAt: content.sourceKind === 'link' ? new Date() : undefined,
      pagesFetched: content.pagesFetched,
      contentHash: content.contentHash,
      assetType: meta.assetType ?? (content.sourceKind === 'link' ? 'website' : 'other'),
      title: meta.title?.trim() || content.suggestedTitle || undefined,
      description: meta.description?.trim() || undefined,
      department: meta.department?.trim() || undefined,
      audience: meta.audience ?? (meta.assetType && isPolicy(meta.assetType) ? 'customer_facing' : 'internal'),
      extractionStatus: 'processing',
      processingStage: 'uploaded',
    });
    this.record(organizationId, userId, 'business_knowledge.document_added', { documentId: created.id, sourceKind: content.sourceKind, assetType: created.assetType });
    return this.startProcessing(created, organizationId, userId, content.buffer);
  }

  /** The organization's active Privacy Policy or Terms & Conditions document, if any. */
  async currentPolicy(organizationId: string, type: BusinessPolicyType): Promise<BusinessKnowledgeDocumentDocument | null> {
    return this.documentModel.findOne({ organizationId, assetType: type, status: { $ne: 'archived' } }).sort({ updatedAt: -1 }).exec();
  }

  /**
   * A new version of a document from new content. The old version's file is kept
   * in the version history; its vectors are removed once the new one is indexed.
   */
  async replace(id: string, organizationId: string, userId: string, source: BusinessKnowledgeSource, prepared?: StoredContent): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    if (doc.extractionStatus === 'processing' && doc.processingStage !== 'failed') {
      throw new BadRequestException('This document is still being processed. Try again when it has finished.');
    }
    const content = prepared ?? (await this.prepare(organizationId, userId, source));
    const gridFsFileId = await this.gridFs.upload(content.originalFilename, content.buffer, { organizationId, uploadedBy: userId });
    const previousVersion = doc.version ?? 1;
    const updated = await this.documentModel
      .findOneAndUpdate(
        { _id: doc._id, organizationId },
        {
          $push: {
            versions: {
              version: previousVersion,
              sourceKind: doc.sourceKind ?? 'file',
              originalFilename: doc.originalFilename,
              mimeType: doc.mimeType,
              fileSizeBytes: doc.fileSizeBytes,
              gridFsFileId: doc.gridFsFileId,
              sourceUrl: doc.sourceUrl,
              uploadedBy: doc.uploadedBy,
              uploadedAt: (doc as unknown as { createdAt: Date }).createdAt,
              replacedBy: userId,
              replacedAt: new Date(),
            },
          },
          $set: {
            originalFilename: content.originalFilename,
            mimeType: content.mimeType,
            fileSizeBytes: content.fileSizeBytes,
            gridFsFileId,
            fileFormat: content.fileFormat,
            sourceKind: content.sourceKind,
            sourceUrl: content.sourceUrl,
            pagesFetched: content.pagesFetched,
            contentHash: content.contentHash,
            ...(content.sourceKind === 'link' ? { lastFetchedAt: new Date() } : {}),
            version: previousVersion + 1,
            uploadedBy: userId,
            status: 'active',
            extractionStatus: 'processing',
            processingStage: 'uploaded',
            reviewStatus: 'needs_review',
          },
          $unset: { extractionError: '', archivedAt: '', archivedBy: '' },
        },
        { new: true },
      )
      .exec();
    if (!updated) throw new NotFoundException('Business knowledge document not found');
    this.record(organizationId, userId, 'business_knowledge.document_replaced', { documentId: id, version: updated.version, sourceKind: content.sourceKind });
    return this.startProcessing(updated, organizationId, userId, content.buffer);
  }

  /** Reads a link-based document's website again (a new version). */
  async refreshLink(id: string, organizationId: string, userId: string): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    if (doc.sourceKind !== 'link' || !doc.sourceUrl) throw new BadRequestException('Only documents added from a website link can be refreshed.');
    return this.replace(id, organizationId, userId, { kind: 'link', url: doc.sourceUrl });
  }

  async retryExtraction(id: string, organizationId: string, userId: string): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    if (doc.status === 'archived') throw new BadRequestException('Restore this document before processing it again.');
    if (doc.processingStage === 'processing') throw new BadRequestException('This document is already being processed.');
    const buffer = await streamToBuffer(this.gridFs.openDownloadStream(doc.gridFsFileId));
    this.record(organizationId, userId, 'business_knowledge.document_reprocessed', { documentId: id });
    return this.startProcessing(doc, organizationId, userId, buffer);
  }

  /**
   * Weekly: website links are read again. Unchanged sites only get a new
   * "read on" date; a changed site becomes a new version (indexed again, billed
   * to the organization like any processing, on behalf of whoever added it).
   */
  @Cron(CronExpression.EVERY_HOUR)
  @ReportsJobFailures('business_knowledge_link_refresh')
  async scheduledLinkRefresh(): Promise<void> {
    await this.refreshStaleLinks();
  }

  /** Re-reads links last read before the refresh interval. Returns what happened, for tests and logs. */
  async refreshStaleLinks(now = new Date()): Promise<{ checked: number; changed: number; unchanged: number; failed: number }> {
    const cutoff = new Date(now.getTime() - LINK_REFRESH_AFTER_MS);
    const result = { checked: 0, changed: 0, unchanged: 0, failed: 0 };
    for (let i = 0; i < LINK_REFRESH_BATCH; i += 1) {
      // Claimed one at a time by moving its read date forward, so two servers never re-read the same link.
      const doc = await this.documentModel
        .findOneAndUpdate(
          { sourceKind: 'link', status: { $ne: 'archived' }, processingStage: 'active', sourceUrl: { $exists: true }, lastFetchedAt: { $lt: cutoff } },
          { $set: { lastFetchedAt: now } },
          { new: false, sort: { lastFetchedAt: 1 } },
        )
        .exec();
      if (!doc) break;
      result.checked += 1;
      const organizationId = doc.organizationId;
      const userId = doc.uploadedBy || 'system';
      try {
        const content = await this.prepare(organizationId, userId, { kind: 'link', url: doc.sourceUrl! });
        if (doc.contentHash && doc.contentHash === content.contentHash) {
          result.unchanged += 1;
          continue;
        }
        if (!doc.contentHash) {
          // Read before hashes existed: compare with the stored text instead.
          const stored = (await streamToBuffer(this.gridFs.openDownloadStream(doc.gridFsFileId))).toString('utf8');
          const storedBody = stored.split('\n').filter((line) => !line.startsWith('Read on: ')).join('\n');
          const freshBody = content.buffer.toString('utf8').split('\n').filter((line) => !line.startsWith('Read on: ')).join('\n');
          if (storedBody === freshBody) {
            await this.documentModel.updateOne({ _id: doc._id }, { $set: { contentHash: content.contentHash } }).exec();
            result.unchanged += 1;
            continue;
          }
        }
        await this.replace(doc.id, organizationId, userId, { kind: 'link', url: doc.sourceUrl! }, content);
        this.record(organizationId, 'system', 'business_knowledge.link_refreshed', { documentId: doc.id, url: doc.sourceUrl });
        result.changed += 1;
      } catch (err) {
        // Kept as it was; tried again next week.
        result.failed += 1;
        this.logger.warn(`Scheduled re-read of ${doc.sourceUrl} failed: ${(err as Error).message}`);
      }
    }
    if (result.checked) this.logger.log(`Website links re-read: ${JSON.stringify(result)}`);
    return result;
  }

  // ------------------------------------------------------------ governance

  /** Archived: kept, but no longer used by the AI (its vectors are removed). */
  async archive(id: string, organizationId: string, userId: string): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    if (doc.status === 'archived') return doc;
    const vectors = doc.vectorDocumentId;
    const updated = await this.documentModel
      .findOneAndUpdate({ _id: doc._id, organizationId }, { $set: { status: 'archived', archivedAt: new Date(), archivedBy: userId }, $unset: { vectorDocumentId: '' } }, { new: true })
      .exec();
    await this.discardVectors(vectors, organizationId);
    this.record(organizationId, userId, 'business_knowledge.document_archived', { documentId: id });
    this.brief.knowledgeChanged(organizationId, userId);
    return updated!;
  }

  /** Back in use: indexed again from its stored content. */
  async restore(id: string, organizationId: string, userId: string): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    if (doc.status !== 'archived') return doc;
    if (isPolicy(doc.assetType) && (await this.currentPolicy(organizationId, doc.assetType))) {
      throw new BadRequestException('An active version of this policy exists. Archive it first, or replace it instead.');
    }
    const restored = await this.documentModel
      .findOneAndUpdate({ _id: doc._id, organizationId }, { $set: { status: 'active' }, $unset: { archivedAt: '', archivedBy: '' } }, { new: true })
      .exec();
    const buffer = await streamToBuffer(this.gridFs.openDownloadStream(doc.gridFsFileId));
    this.record(organizationId, userId, 'business_knowledge.document_restored', { documentId: id });
    return this.startProcessing(restored!, organizationId, userId, buffer);
  }

  async update(id: string, organizationId: string, userId: string, dto: UpdateBusinessKnowledgeDocumentDto) {
    const { reviewDueAt, ...rest } = dto;
    if (dto.audience !== undefined || dto.department !== undefined) {
      const before = await this.findOne(id, organizationId);
      const after = { ...before.toObject(), ...rest } as BusinessKnowledgeDocument;
      if (after.audience === 'department_restricted' && !after.department?.trim()) {
        throw new BadRequestException('Choose the department this document is limited to.');
      }
      // Who may read it is enforced on its searchable passages, so those change first: a document is never
      // shown as restricted while the AI can still use it freely.
      if (before.vectorDocumentId) {
        try {
          await this.callPython('/business-knowledge/documents/relabel', organizationId, userId, { documentId: before.vectorDocumentId, ...this.labels(after) });
        } catch (err) {
          this.logger.error(`Changing who may read ${id} failed: ${upstreamMessage(err)}`);
          throw new ServiceUnavailableException('HaiVE’s AI service isn’t answering, so who this document is for couldn’t be changed. Nothing was changed; please try again.');
        }
      }
    }
    const updated = await this.documentModel
      .findOneAndUpdate(
        { _id: id, organizationId },
        {
          $set: {
            ...rest,
            ...(reviewDueAt !== undefined ? { reviewDueAt: reviewDueAt ? new Date(reviewDueAt) : null } : {}),
            reviewStatus: 'reviewed',
            reviewedBy: userId,
            reviewedAt: new Date(),
          },
        },
        { new: true },
      )
      .exec();
    if (!updated) throw new NotFoundException('Business knowledge document not found');
    // The labels stored with its vectors (what the AI sees beside each passage) follow the new details.
    if (updated.vectorDocumentId && (dto.title !== undefined || dto.assetType !== undefined)) {
      await this.callPython('/business-knowledge/documents/relabel', organizationId, userId, { documentId: updated.vectorDocumentId, ...this.labels(updated) }).catch((err) =>
        this.logger.error(`Relabelling ${id} failed: ${upstreamMessage(err)}`),
      );
    }
    this.record(organizationId, userId, 'business_knowledge.document_updated', { documentId: id, fields: Object.keys(dto) });
    this.brief.knowledgeChanged(organizationId, userId);
    return updated;
  }

  async remove(id: string, organizationId: string, userId = 'system'): Promise<void> {
    const doc = await this.findOne(id, organizationId);
    for (const fileId of [doc.gridFsFileId, ...(doc.versions ?? []).map((v) => v.gridFsFileId)]) {
      await this.gridFs.delete(fileId).catch((err: Error) => this.logger.error(`GridFS delete failed: ${err.message}`));
    }
    await this.discardVectors(doc.vectorDocumentId, organizationId);
    await this.documentModel.deleteOne({ _id: id, organizationId }).exec();
    this.record(organizationId, userId, 'business_knowledge.document_deleted', { documentId: id, title: doc.title ?? doc.originalFilename });
    this.brief.knowledgeChanged(organizationId, userId);
  }

  // --------------------------------------------------------------- reading

  async listFiltered(organizationId: string, query: BusinessKnowledgeDocumentListQueryDto, readable: FilterQuery<BusinessKnowledgeDocument> = {}) {
    const match = { $and: [buildBusinessKnowledgeDocumentMatchStage(organizationId, query), readable] };
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const sortBy = query.sortBy ?? 'createdAt';
    const sortDir = query.sortDir === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      this.documentModel
        .find(match)
        .select({ versions: 0 })
        .sort({ [sortBy]: sortDir })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.documentModel.countDocuments(match).exec(),
    ]);
    return { items, total, page, pageSize };
  }

  async findOne(id: string, organizationId: string, readable: FilterQuery<BusinessKnowledgeDocument> = {}): Promise<BusinessKnowledgeDocumentDocument> {
    const doc = await this.documentModel.findOne({ _id: id, organizationId, ...readable }).exec();
    if (!doc) throw new NotFoundException('Business knowledge document not found');
    return doc;
  }

  async getFileStream(id: string, organizationId: string, version?: number): Promise<{ stream: NodeJS.ReadableStream; filename: string; mimeType: string }> {
    const doc = await this.findOne(id, organizationId);
    if (version === undefined || version === (doc.version ?? 1)) {
      return { stream: this.gridFs.openDownloadStream(doc.gridFsFileId), filename: doc.originalFilename, mimeType: doc.mimeType };
    }
    const old = (doc.versions ?? []).find((v) => v.version === version);
    if (!old) throw new NotFoundException('That version of the document was not found.');
    return { stream: this.gridFs.openDownloadStream(old.gridFsFileId), filename: old.originalFilename, mimeType: old.mimeType };
  }

  /** The AI Knowledge Status panel. */
  async knowledgeStatus(organizationId: string) {
    const [byStage, archived, lastIndexed, failedDocs, reviewDue] = await Promise.all([
      this.documentModel.aggregate<{ _id: string; n: number }>([{ $match: { organizationId, status: { $ne: 'archived' } } }, { $group: { _id: '$processingStage', n: { $sum: 1 } } }]).exec(),
      this.documentModel.countDocuments({ organizationId, status: 'archived' }).exec(),
      this.documentModel.findOne({ organizationId, lastIndexedAt: { $exists: true } }).sort({ lastIndexedAt: -1 }).select({ lastIndexedAt: 1 }).lean().exec(),
      this.documentModel
        .find({ organizationId, status: { $ne: 'archived' }, processingStage: 'failed' })
        .select({ title: 1, originalFilename: 1, extractionError: 1, assetType: 1 })
        .limit(10)
        .lean()
        .exec(),
      this.documentModel.countDocuments({ organizationId, status: { $ne: 'archived' }, reviewDueAt: { $lte: new Date() } }).exec(),
    ]);
    const count = (stage: string) => byStage.find((s) => s._id === stage)?.n ?? 0;
    const active = byStage.reduce((sum, s) => sum + s.n, 0);
    const indexed = count('active');
    const pending = count('uploaded') + count('processing');
    const failed = count('failed');
    const [privacy, terms] = await Promise.all([this.currentPolicy(organizationId, 'privacy_policy'), this.currentPolicy(organizationId, 'terms_and_conditions')]);
    const health: 'healthy' | 'attention' | 'empty' = active === 0 ? 'empty' : failed > 0 || reviewDue > 0 ? 'attention' : 'healthy';
    return {
      totalActive: active,
      indexed,
      pending,
      failed,
      archived,
      reviewDue,
      lastIndexedAt: lastIndexed?.lastIndexedAt ?? null,
      health,
      policies: {
        privacy_policy: privacy ? { id: privacy.id, stage: privacy.processingStage, version: privacy.version ?? 1 } : null,
        terms_and_conditions: terms ? { id: terms.id, stage: terms.processingStage, version: terms.version ?? 1 } : null,
      },
      failedDocuments: failedDocs.map((d) => ({ id: String(d._id), title: d.title ?? d.originalFilename, error: d.extractionError, assetType: d.assetType })),
    };
  }

  // ------------------------------------------------------------- internals

  /** Validates and loads new content into bytes (a link is read by python-agent; typed text becomes Markdown). */
  private async prepare(organizationId: string, userId: string, source: BusinessKnowledgeSource): Promise<StoredContent> {
    if (source.kind === 'file') {
      const file = source.file;
      if (!file?.buffer?.length) throw new BadRequestException('Choose a file to upload.');
      const ext = (file.originalname.split('.').pop() ?? '').toLowerCase();
      if (ext === 'doc') throw new BadRequestException('Older Word .doc files can’t be read. Save it as .docx or PDF and upload that.');
      const fileFormat = FILE_FORMAT_BY_EXT[ext];
      if (!fileFormat) throw new BadRequestException(`Unsupported file type '.${ext}'`);
      return { sourceKind: 'file', originalFilename: file.originalname, mimeType: file.mimetype, fileSizeBytes: file.size, fileFormat, buffer: file.buffer };
    }
    if (source.kind === 'text') {
      const text = source.text?.trim() ?? '';
      if (!text) throw new BadRequestException('Enter the text.');
      if (text.length > MAX_TEXT_CHARS) throw new BadRequestException(`The text is too long (over ${MAX_TEXT_CHARS.toLocaleString('en')} characters). Upload it as a document instead.`);
      const title = source.title?.trim() || 'Text';
      const buffer = Buffer.from(`# ${title}\n\n${text}\n`, 'utf8');
      return { sourceKind: 'text', originalFilename: `${title.replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'text'}.md`, mimeType: 'text/markdown', fileSizeBytes: buffer.length, fileFormat: 'md', buffer };
    }
    let page: { url: string; title: string; pages: { url: string; title: string; text: string }[] };
    try {
      page = await this.callPython('/business-knowledge/links/fetch', organizationId, userId, { url: source.url });
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      if (status === 422) throw new UnprocessableEntityException(upstreamMessage(err));
      this.logger.error(`Reading ${source.url} failed: ${upstreamMessage(err)}`);
      throw new UnprocessableEntityException('The website couldn’t be read right now. Try again later.');
    }
    const host = new URL(page.url).hostname;
    const fetched = new Date().toISOString();
    const body = page.pages.map((p) => `## ${p.title || p.url}\nSource: ${p.url}\n\n${p.text}`).join('\n\n---\n\n');
    const contentHash = createHash('sha256').update(`${page.title}\n${body}`).digest('hex');
    const buffer = Buffer.from(`# ${page.title || host}\nWebsite: ${page.url}\nRead on: ${fetched}\n\n${body}\n`, 'utf8');
    return {
      sourceKind: 'link',
      originalFilename: `${host}.md`,
      mimeType: 'text/markdown',
      fileSizeBytes: buffer.length,
      fileFormat: 'md',
      buffer,
      sourceUrl: page.url,
      pagesFetched: page.pages.length,
      suggestedTitle: page.title || host,
      contentHash,
    };
  }

  /**
   * Reserves the credits (a 402 reaches the caller, and the document is marked
   * failed with the reason), then processes in the background. Returns at once.
   */
  private async startProcessing(doc: BusinessKnowledgeDocumentDocument, organizationId: string, userId: string, buffer: Buffer): Promise<BusinessKnowledgeDocumentDocument> {
    const requestId = randomUUID();
    const tenantKey = this.reservations.resolveTenantKey(organizationId, userId);
    try {
      await this.reservations.reserve(tenantKey, userId, requestId, `business-knowledge-doc:${doc._id.toString()}`);
    } catch (err) {
      const response = err instanceof HttpException ? err.getResponse() : null;
      const message = response && typeof response === 'object' && 'message' in response ? String((response as { message: unknown }).message) : (err as Error).message;
      this.logger.error(`Business knowledge document reservation failed for ${doc._id}: ${message}`);
      await this.documentModel.findByIdAndUpdate(doc._id, { extractionStatus: 'failed', processingStage: 'failed', extractionError: message }).exec();
      throw err;
    }
    const started = await this.documentModel
      .findByIdAndUpdate(doc._id, { $set: { extractionStatus: 'processing', processingStage: 'processing', processingStartedAt: new Date() }, $inc: { processingAttempts: 1 } }, { new: true })
      .exec();
    void this.process(started ?? doc, organizationId, userId, buffer, requestId);
    return started ?? doc;
  }

  /** Extraction → chunks → embeddings → Qdrant (python-agent), then the record. Never throws. */
  async process(doc: BusinessKnowledgeDocumentDocument, organizationId: string, userId: string, buffer: Buffer, requestId: string): Promise<void> {
    const previousVectors = doc.vectorDocumentId;
    try {
      const extracted = await this.callExtraction(organizationId, userId, doc, buffer, requestId);
      await this.reservations.settle(requestId);
      // What the administrator chose stays: the AI's classification only fills in what they left open.
      if (doc.assetType !== 'other') delete extracted.assetType;
      if (doc.title) delete extracted.title;
      const updated = await this.documentModel
        .findOneAndUpdate(
          { _id: doc._id, organizationId },
          { $set: { ...extracted, extractionStatus: 'completed', processingStage: 'active', lastIndexedAt: new Date() }, $unset: { extractionError: '' } },
          { new: true },
        )
        .exec();
      const newVectors = extracted.vectorDocumentId as string | undefined;
      // The version this replaces, or the previous attempt: never two copies in the index.
      if (previousVectors && previousVectors !== newVectors) await this.discardVectors(previousVectors, organizationId);
      if (!updated || updated.status === 'archived') {
        // Deleted or archived while it was processing: its fresh vectors must not stay searchable.
        await this.discardVectors(newVectors, organizationId);
        if (updated) await this.documentModel.updateOne({ _id: doc._id }, { $unset: { vectorDocumentId: '' } }).exec();
      }
      this.brief.knowledgeChanged(organizationId, userId);
    } catch (err) {
      await this.reservations.release(requestId).catch(() => undefined);
      const message = upstreamMessage(err);
      this.logger.error(`Business knowledge document processing failed for ${doc._id}: ${message}`);
      await this.documentModel.findByIdAndUpdate(doc._id, { extractionStatus: 'failed', processingStage: 'failed', extractionError: message.slice(0, 500) }).exec();
    }
  }

  private labels(doc: BusinessKnowledgeDocument) {
    return {
      title: doc.title ?? doc.originalFilename,
      category: doc.assetType,
      department: doc.department ?? '',
      audience: doc.audience ?? 'internal',
      version: String(doc.version ?? 1),
    };
  }

  private async callExtraction(organizationId: string, userId: string, doc: BusinessKnowledgeDocument, buffer: Buffer, requestId: string): Promise<Record<string, unknown>> {
    const token = this.jwt.sign({ sub: userId, organizationId }, { expiresIn: '10m' });
    const form = new FormData();
    form.append('file', buffer, { filename: doc.originalFilename, contentType: doc.mimeType });
    form.append('request_id', requestId);
    for (const [key, value] of Object.entries(this.labels(doc))) form.append(key, value);
    const { data } = await firstValueFrom(
      this.http.post(`${this.pythonAgentUrl}/business-knowledge/documents/extract`, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
        timeout: 5 * 60_000,
      }),
    );
    return { ...(data as Record<string, unknown>) };
  }

  private async callPython<T>(path: string, organizationId: string, userId: string, body: unknown): Promise<T> {
    const token = this.jwt.sign({ sub: userId, organizationId }, { expiresIn: '5m' });
    const { data } = await firstValueFrom(this.http.post<T>(`${this.pythonAgentUrl}${path}`, body, { headers: { Authorization: `Bearer ${token}` }, timeout: 120_000 }));
    return data;
  }

  private async discardVectors(vectorDocumentId: string | undefined, organizationId: string): Promise<void> {
    if (!vectorDocumentId) return;
    await this.callPython('/business-knowledge/documents/discard-source', organizationId, 'system', { documentId: vectorDocumentId }).catch((err) =>
      this.logger.error(`Qdrant discard-source failed: ${upstreamMessage(err)}`),
    );
  }

  private record(organizationId: string, userId: string, action: string, metadata: Record<string, unknown>): void {
    void this.audit
      ?.log({ userId, organizationId, method: 'SYSTEM', route: '/business-knowledge', statusCode: 200, durationMs: 0, action, metadata })
      .catch((err: Error) => this.logger.warn(`Audit write failed: ${err.message}`));
  }
}
