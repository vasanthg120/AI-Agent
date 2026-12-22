import { HttpService } from '@nestjs/axios';
import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import type { AxiosError } from 'axios';
import { FilterQuery, isValidObjectId, Model, Types } from 'mongoose';
import FormData from 'form-data';
import { firstValueFrom } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { ReservationService } from '../billing/reservation.service';
import { cleanFileName } from '../common/file-names';
import { assertContentMatchesName, extensionOf, mimeTypeFor } from '../common/stored-files';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { QuotesService } from '../crm/quotes.service';
import { QuoteDocument } from '../crm/schemas/quote.schema';
import { FinanceDocument, FinanceDocumentDocument } from './schemas/finance-document.schema';
import { FinanceGridFsService } from './finance-gridfs.service';
import { FinanceFilterQueryDto } from './dto/finance-filter-query.dto';
import { FinanceListQueryDto } from './dto/finance-list-query.dto';
import { RecordFinancePaymentDto } from './dto/record-finance-payment.dto';
import { UpdateFinanceDocumentDto } from './dto/update-finance-document.dto';
import { balanceOf, isCreditNote, round2 } from './finance-calculations';
import { financeContext } from './finance-context';
import { withBalance } from './finance-dashboard.service';
import { financeDuplicates } from './finance-duplicates';
import { buildFinanceMatchStage } from './finance-filter.util';
import { computeQuoteCosting, costingInputFrom } from './quote-costing';
import { candidateQuoteNumbers, QuoteSuggestion, rankQuoteSuggestions } from './quote-suggestions';

// Preview shape shown before/after linking — the same fields whether the
// caller is browsing search results or just confirmed a link, so the
// frontend can render both states with one component.
export interface CustomerQuoteMatch {
  quoteId: string;
  quoteNumber?: string;
  dealId?: string;
  customerName?: string;
  quoteAmount: number;
  currency: string;
  clientApprovalStatus: string;
}

const DOCUMENT_FORMAT_BY_EXT: Record<string, FinanceDocument['documentFormat']> = {
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  xlsx: 'xlsx',
  xls: 'xls',
  csv: 'csv',
  docx: 'docx',
};

/** Why reading a document failed, in words for the person looking at it: never an internal address or a stack. */
function failureMessage(err: unknown): string {
  if (err instanceof HttpException) {
    const body = err.getResponse();
    const message = typeof body === 'object' && 'message' in body ? (body as { message: unknown }).message : body;
    return typeof message === 'string' ? message : err.message;
  }
  const response = (err as AxiosError<{ detail?: unknown }>)?.response;
  // python-agent's 4xx details are written for people ("This PDF has 140 pages…").
  if (response && response.status < 500 && typeof response.data?.detail === 'string') return response.data.detail.slice(0, 300);
  return 'The document could not be read just now. Try again in a few minutes.';
}

/** Same value, whatever object it arrived in. */
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const isEmpty = (value: unknown) => value === undefined || value === null || value === '' || value === 0;

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// Upload orchestration mirrors documents.service.ts's file-forward pattern
// (FormData + bridge JWT, same maxContentLength/maxBodyLength: Infinity),
// extended with GridFS storage + the extracted-fields persistence documents
// module never needed.
@Injectable()
export class FinanceDocumentsService {
  private readonly logger = new Logger(FinanceDocumentsService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(FinanceDocument.name) private documentModel: Model<FinanceDocumentDocument>,
    private gridFs: FinanceGridFsService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private usersService: UsersService,
    private notificationsService: NotificationsService,
    private quotesService: QuotesService,
    private reservations: ReservationService,
    @Optional() private audit?: AuditService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  // quoteId (optional): Finance AI's quote costing uploads every file for one
  // customer quote. The quote is checked before anything is stored, and the
  // link is saved with the document, so a file whose extraction fails still
  // shows up under its quote (flagged), never silently missing from it.
  async upload(organizationId: string, userId: string, file: Express.Multer.File, quoteId?: string): Promise<FinanceDocumentDocument> {
    const ext = extensionOf(file.originalname);
    const documentFormat = DOCUMENT_FORMAT_BY_EXT[ext];
    if (!documentFormat) {
      throw new BadRequestException(`Unsupported file type '.${ext}'`);
    }
    assertContentMatchesName(file.originalname, file.buffer);
    const quote = quoteId ? await this.quotesService.getOne(organizationId, quoteId) : undefined;

    // File stored first, durably — never lost even if extraction below fails.
    const filename = cleanFileName(file.originalname) || `document.${ext}`;
    const gridFsFileId = await this.gridFs.upload(filename, file.buffer, { organizationId, uploadedBy: userId });

    const created = await this.documentModel.create({
      organizationId,
      uploadedBy: userId,
      originalFilename: filename,
      // What the checked extension stands for, not what the browser claimed.
      mimeType: mimeTypeFor(filename),
      fileSizeBytes: file.size,
      gridFsFileId,
      documentFormat,
      extractionStatus: 'processing',
      ...(quote ? this.quoteLinkFields(quote) : {}),
    });

    return this.runExtraction(created, organizationId, userId, file.buffer);
  }

  async retryExtraction(id: string, organizationId: string, userId: string): Promise<FinanceDocumentDocument> {
    const doc = await this.findOne(id, organizationId);
    const buffer = await streamToBuffer(this.gridFs.openDownloadStream(doc.gridFsFileId));
    return this.runExtraction(doc, organizationId, userId, buffer);
  }

  private async runExtraction(doc: FinanceDocumentDocument, organizationId: string, userId: string, buffer: Buffer): Promise<FinanceDocumentDocument> {
    try {
      const extracted = await this.reservations.metered(organizationId, userId, `finance-extract:${doc._id.toString()}`, (requestId) =>
        this.callExtraction(organizationId, userId, doc, buffer, requestId),
      );
      const updated = await this.documentModel
        .findOneAndUpdate({ _id: doc._id, organizationId }, { $set: { ...this.usableFields(doc, extracted), extractionStatus: 'completed' }, $unset: { extractionError: '' } }, { new: true })
        .exec();
      // Deleted while it was being read.
      if (!updated) throw new NotFoundException('Finance document not found');
      this.notifyOwners(organizationId, updated).catch((err: Error) => this.logger.error(`Failed to notify owners after finance upload: ${err.message}`));
      return updated;
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      this.logger.error(`Finance extraction failed for ${doc._id}: ${(err as Error).message}`);
      // Reading it again failed: what was read (or typed in) before still stands.
      const extractionStatus = doc.extractionStatus === 'completed' ? 'completed' : 'failed';
      const updated = await this.documentModel
        .findOneAndUpdate({ _id: doc._id, organizationId }, { $set: { extractionStatus, extractionError: failureMessage(err) } }, { new: true })
        .exec();
      return updated ?? doc;
    }
  }

  /** The AI's reading, reduced to what may be saved over the document as it stands. */
  private usableFields(doc: FinanceDocumentDocument, extracted: Record<string, unknown>): Record<string, unknown> {
    const { summary, ...rest } = extracted;
    const fields: Record<string, unknown> = { ...rest, ...(summary ? { aiSummary: summary } : {}) };
    // A minus sign in front of the amount is how credit notes are often written.
    if (typeof fields.paymentAmount === 'number' && fields.paymentAmount < 0) {
      fields.documentKind ??= 'credit_note';
      fields.paymentAmount = Math.abs(fields.paymentAmount);
    }
    if (typeof fields.currency === 'string') fields.currency = fields.currency.trim().toUpperCase();

    const corrected = new Set(doc.correctedFields ?? []);
    // Payments somebody recorded outrank whatever the file says about payment.
    if (doc.payments?.length) for (const field of ['amountPaid', 'paymentStatus', 'paymentDate']) corrected.add(field);
    // Reviewed before corrections were tracked: nothing already filled in is safe to replace.
    const reviewedBefore = doc.reviewStatus === 'reviewed' && !doc.correctedFields?.length;
    for (const [field, value] of Object.entries(fields)) {
      const keep = corrected.has(field) || (reviewedBefore && !field.startsWith('vector') && !isEmpty(doc.get(field)));
      // "Not found" must not blank out a value either.
      if (keep || value === null || value === undefined) delete fields[field];
    }
    return fields;
  }

  private async callExtraction(organizationId: string, userId: string, doc: FinanceDocumentDocument, buffer: Buffer, requestId: string) {
    const token = this.jwt.sign({ sub: userId, organizationId }, { expiresIn: '5m' });
    const form = new FormData();
    form.append('file', buffer, { filename: doc.originalFilename, contentType: mimeTypeFor(doc.originalFilename) });
    form.append('request_id', requestId);

    const { data } = await firstValueFrom(
      this.http.post(`${this.pythonAgentUrl}/finance/extract`, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      }),
    );
    return data as Record<string, unknown>;
  }

  // Fire-and-forget — a missed notification must never fail the upload
  // response.
  private async notifyOwners(organizationId: string, doc: FinanceDocumentDocument) {
    const users = await this.usersService.findAll(organizationId);
    const targets = users.filter((u) => u.roles.includes('owner') || u.roles.includes('admin'));
    await Promise.allSettled(
      targets.map((u) =>
        this.notificationsService.create(
          u._id.toString(),
          {
            kind: 'system',
            title: 'New finance document processed',
            description: `${doc.vendorName ?? 'Unknown vendor'} — ${doc.paymentAmount} ${doc.currency} (${doc.originalFilename})`,
            source: 'finance-document-processed',
            entityType: 'financeDocument',
            entityId: doc._id.toString(),
          },
          organizationId,
        ),
      ),
    );
  }

  // Each document with its status today, what is still owed on it, and whether
  // it repeats another upload: the same figures the dashboard adds up.
  async listFiltered(organizationId: string, query: FinanceListQueryDto) {
    const { today } = await financeContext(this.documentModel.db, organizationId);
    const match = buildFinanceMatchStage(organizationId, query, { today });
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const sortBy = query.sortBy ?? 'invoiceDate';
    const sortDir = query.sortDir === 'asc' ? 1 : -1;

    const [items, total, duplicates] = await Promise.all([
      this.documentModel
        .find(match)
        // _id last, or two documents with the same date could swap pages between requests.
        .sort({ [sortBy]: sortDir, _id: sortDir })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.documentModel.countDocuments(match).exec(),
      financeDuplicates(this.documentModel, organizationId),
    ]);
    return { items: items.map((d) => withBalance(d, today, duplicates)), total, page, pageSize };
  }

  async listForExport(organizationId: string, filters: FinanceFilterQueryDto, cap: number) {
    const { today } = await financeContext(this.documentModel.db, organizationId);
    const match = buildFinanceMatchStage(organizationId, filters, { today });
    const [items, duplicates] = await Promise.all([
      this.documentModel.find(match).sort({ invoiceDate: -1, _id: -1 }).limit(cap + 1).exec(),
      financeDuplicates(this.documentModel, organizationId),
    ]);
    const truncated = items.length > cap;
    return { items: truncated ? items.slice(0, cap) : items, truncated, today, duplicates };
  }

  /** One document as the API sends it. */
  async getOne(id: string, organizationId: string) {
    return this.present(await this.findOne(id, organizationId));
  }

  async present(doc: FinanceDocumentDocument) {
    const [{ today }, duplicates] = await Promise.all([
      financeContext(this.documentModel.db, doc.organizationId),
      financeDuplicates(this.documentModel, doc.organizationId),
    ]);
    return withBalance(doc, today, duplicates);
  }

  async findOne(id: string, organizationId: string): Promise<FinanceDocumentDocument> {
    const doc = isValidObjectId(id) ? await this.documentModel.findOne({ _id: id, organizationId }).exec() : null;
    if (!doc) throw new NotFoundException('Finance document not found');
    return doc;
  }

  async update(id: string, organizationId: string, userId: string, dto: UpdateFinanceDocumentDto) {
    const existing = await this.findOne(id, organizationId);
    const changed = Object.keys(dto).filter((k) => dto[k as keyof typeof dto] !== undefined && !same(dto[k as keyof typeof dto], existing.get(k)));
    const updated = await this.documentModel
      .findOneAndUpdate(
        // The payment figures are worked out from what was just read: if a
        // payment was recorded in the meantime, this must not overwrite it.
        { _id: id, organizationId, ...this.paymentGuard(existing) },
        {
          $set: { ...dto, ...this.paymentFields(existing, dto, changed), reviewStatus: 'reviewed', reviewedBy: userId, reviewedAt: new Date() },
          $addToSet: { correctedFields: { $each: changed } },
        },
        { new: true },
      )
      .exec();
    if (!updated) {
      await this.findOne(id, organizationId);
      throw new ConflictException('A payment was recorded on this document while you were editing it. Reload it and try again.');
    }
    this.record(organizationId, userId, 'finance.document_updated', { documentId: id, fields: changed });
    return updated;
  }

  /** Keeps paymentStatus and amountPaid telling the same story after an edit. */
  private paymentFields(existing: FinanceDocumentDocument, dto: UpdateFinanceDocumentDto, changed: string[]): Partial<FinanceDocument> {
    const currency = dto.currency === undefined ? {} : { currency: dto.currency.trim().toUpperCase() };
    const touched = ['paymentAmount', 'amountPaid', 'paymentStatus'].some((f) => changed.includes(f));
    if (!touched) return currency;

    const total = dto.paymentAmount ?? existing.paymentAmount ?? 0;
    const credited = existing.amountCredited ?? 0;
    const history = existing.payments?.length ?? 0;
    if (history) {
      const statusChanged = changed.includes('paymentStatus') && dto.paymentStatus !== 'cancelled';
      if (changed.includes('amountPaid') || statusChanged) {
        throw new BadRequestException('This document has recorded payments. Record another payment, or reverse one, instead of changing the status or the amount paid.');
      }
      if (round2(total) < round2((existing.amountPaid ?? 0) + credited)) throw new BadRequestException('The amount can’t be less than what has already been paid on this document.');
      return { ...currency, ...(dto.paymentStatus === 'cancelled' || existing.paymentStatus === 'cancelled' ? {} : { paymentStatus: this.statusFor(total, existing.amountPaid ?? 0, credited) }) };
    }
    if (changed.includes('amountPaid')) {
      const paid = round2(dto.amountPaid!);
      if (paid > round2(total - credited)) throw new BadRequestException('The amount paid can’t be more than the amount of the document.');
      return { ...currency, amountPaid: paid, ...(dto.paymentStatus === 'cancelled' ? {} : { paymentStatus: this.statusFor(total, paid, credited) }) };
    }
    const status = dto.paymentStatus ?? existing.paymentStatus;
    if (status === 'paid') return { ...currency, amountPaid: round2(Math.max(0, total - credited)) };
    // Back from "paid": the full amount no longer counts as paid.
    if (changed.includes('paymentStatus') && existing.paymentStatus === 'paid' && status !== 'cancelled') return { ...currency, amountPaid: status === 'partially_paid' ? (null as unknown as undefined) : 0 };
    return currency;
  }

  private statusFor(total: number, paid: number, credited: number): FinanceDocument['paymentStatus'] {
    if (total > 0 && round2(total - paid - credited) <= 0) return 'paid';
    return paid > 0 || credited > 0 ? 'partially_paid' : 'pending';
  }

  /** Matches the document only while its payment figures are still the ones that were read. */
  private paymentGuard(doc: FinanceDocumentDocument): FilterQuery<FinanceDocument> {
    const entries = doc.payments?.length ?? 0;
    return {
      paymentAmount: doc.paymentAmount ?? null,
      paymentStatus: doc.paymentStatus,
      $and: [
        entries ? { payments: { $size: entries } } : { $or: [{ payments: { $size: 0 } }, { payments: { $exists: false } }] },
        { amountPaid: doc.amountPaid ?? null },
      ],
    } as FilterQuery<FinanceDocument>;
  }

  /**
   * Writes a payment, a vendor credit or a reversal into the document's payment
   * history. It only records what happened; it never moves money. The same
   * payment is never recorded twice: not by a double click (idempotencyKey), not
   * under the same reference, not beyond what is owed, and not on a second
   * upload of a bill that is already here.
   */
  async recordPayment(id: string, organizationId: string, userId: string, dto: RecordFinancePaymentDto) {
    const { today } = await financeContext(this.documentModel.db, organizationId);
    const paidOn = dto.paidOn ?? today;
    if (paidOn > today) throw new BadRequestException('A payment can’t be recorded for a day that hasn’t come yet.');

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const doc = await this.findOne(id, organizationId);
      const entries = doc.payments ?? [];
      if (dto.idempotencyKey && entries.some((e) => e.idempotencyKey === dto.idempotencyKey)) return this.present(doc);

      const duplicateOf = (await financeDuplicates(this.documentModel, organizationId)).get(id);
      if (duplicateOf && dto.kind === 'payment') {
        throw new ConflictException('This looks like a second upload of a bill that is already here. Record the payment on the original, or mark this one as a different bill first.');
      }

      const { entry, paid, credited } = this.paymentEntry(doc, dto, paidOn, userId);
      const total = doc.paymentAmount ?? 0;
      const paymentStatus = this.statusFor(total, paid, credited);
      const recorded = [...this.openingEntry(doc, userId), entry];
      const updated = await this.documentModel
        .findOneAndUpdate(
          { _id: id, organizationId, ...this.paymentGuard(doc) },
          {
            $set: { amountPaid: paid, amountCredited: credited, paymentStatus, ...(paymentStatus === 'paid' && dto.kind === 'payment' ? { paymentDate: paidOn } : {}) },
            $push: { payments: { $each: recorded } },
          },
          { new: true },
        )
        .exec();
      if (updated) {
        this.record(organizationId, userId, `finance.${dto.kind}_recorded`, { documentId: id, amount: entry.amount, currency: doc.currency, outstanding: round2(Math.max(0, total - paid - credited)) });
        return this.present(updated);
      }
      // Someone else recorded one at the same moment: look again at what is owed now.
    }
    throw new ConflictException('This document is being changed by someone else. Try again.');
  }

  private paymentEntry(doc: FinanceDocumentDocument, dto: RecordFinancePaymentDto, paidOn: string, userId: string) {
    if (doc.paymentStatus === 'cancelled') throw new BadRequestException('This document is cancelled.');
    if (isCreditNote(doc)) throw new BadRequestException('A credit note isn’t paid. Record it as a credit on the invoice it belongs to.');
    if (!((doc.paymentAmount ?? 0) > 0)) throw new BadRequestException('Enter the document’s amount before recording a payment on it.');
    const entries = doc.payments ?? [];
    const { paid, credited, outstanding } = balanceOf(doc);
    const base = { _id: new Types.ObjectId(), kind: dto.kind, paidOn, method: dto.method, reference: dto.reference?.trim() || undefined, idempotencyKey: dto.idempotencyKey, recordedBy: userId, recordedAt: new Date() };

    if (dto.kind === 'reversal') {
      const target = entries.find((e) => e._id.toString() === dto.reversesPaymentId && e.kind !== 'reversal');
      if (!target) throw new BadRequestException('Choose the payment to reverse.');
      if (entries.some((e) => e.reversesPaymentId === dto.reversesPaymentId)) throw new ConflictException('That payment has already been reversed.');
      return {
        entry: { ...base, amount: target.amount, reversesPaymentId: dto.reversesPaymentId },
        paid: round2(paid - (target.kind === 'payment' ? target.amount : 0)),
        credited: round2(credited - (target.kind === 'credit' ? target.amount : 0)),
      };
    }

    const amount = round2(dto.amount ?? 0);
    if (!(amount > 0)) throw new BadRequestException('Enter the amount.');
    const live = entries.filter((e) => e.kind === dto.kind && !entries.some((r) => r.reversesPaymentId === e._id.toString()));
    if (base.reference && live.some((e) => e.reference?.toLowerCase() === base.reference!.toLowerCase())) {
      throw new ConflictException(`A ${dto.kind} with the reference “${base.reference}” is already recorded on this document.`);
    }
    if (outstanding <= 0) throw new ConflictException('This document is already fully paid.');
    if (amount > outstanding) throw new BadRequestException(`That is more than what is still owed (${doc.currency} ${outstanding}).`);
    return { entry: { ...base, amount }, paid: round2(paid + (dto.kind === 'payment' ? amount : 0)), credited: round2(credited + (dto.kind === 'credit' ? amount : 0)) };
  }

  /** What was already marked as paid before there was a history becomes its first entry, so the history adds up. */
  private openingEntry(doc: FinanceDocumentDocument, userId: string) {
    const already = doc.payments?.length ? 0 : (doc.amountPaid ?? 0);
    if (!(already > 0)) return [];
    return [{ _id: new Types.ObjectId(), kind: 'payment', amount: already, paidOn: doc.paymentDate || doc.invoiceDate || (doc as unknown as { createdAt?: Date }).createdAt?.toISOString().slice(0, 10) || '', reference: 'Paid before payment history', recordedBy: userId, recordedAt: new Date() }];
  }

  // Best effort: the trail must never undo or block the change it describes.
  private record(organizationId: string, userId: string, action: string, metadata: Record<string, unknown>): void {
    void this.audit?.log({ organizationId, userId, action, metadata, method: 'SERVICE', route: 'finance/documents', statusCode: 200, durationMs: 0 });
  }

  async remove(id: string, organizationId: string): Promise<void> {
    const doc = await this.findOne(id, organizationId);
    await this.gridFs.delete(doc.gridFsFileId).catch((err: Error) => this.logger.error(`GridFS delete failed: ${err.message}`));
    await this.documentModel.deleteOne({ _id: id, organizationId }).exec();
  }

  async getFileStream(id: string, organizationId: string): Promise<{ stream: NodeJS.ReadableStream; doc: FinanceDocumentDocument }> {
    const doc = await this.findOne(id, organizationId);
    return { stream: this.gridFs.openDownloadStream(doc.gridFsFileId), doc };
  }

  private toQuoteMatch(quote: QuoteDocument): CustomerQuoteMatch {
    return {
      quoteId: quote._id.toString(),
      quoteNumber: quote.quoteNumber,
      dealId: quote.dealId,
      customerName: quote.clientDetails?.companyName ?? quote.quoteName,
      quoteAmount: quote.quoteAmount,
      currency: quote.currency,
      clientApprovalStatus: quote.clientApprovalStatus,
    };
  }

  // Step 1 of the Vendor Quote <-> Customer Quote linking flow — searches
  // the org's own CRM quotes (QuotesService.findByQuoteNumber, org-scoped)
  // for a human to confirm before anything is saved. Zero matches is a
  // normal, valid result (not an error) — the caller shows "not found";
  // more than one match means the caller must show a picker, never
  // auto-select.
  async searchCustomerQuotes(organizationId: string, quoteNumber: string): Promise<CustomerQuoteMatch[]> {
    const quotes = await this.quotesService.findByQuoteNumber(organizationId, quoteNumber);
    return quotes.map((q) => this.toQuoteMatch(q));
  }

  /**
   * Customer quotations this bill is probably a cost of (quote-suggestions.ts):
   * for the person reviewing it to confirm with linkCustomerQuote. Nothing is
   * linked here. Only the organization's own quotations and bills are read.
   */
  async suggestQuotes(id: string, organizationId: string): Promise<QuoteSuggestion[]> {
    const doc = await this.findOne(id, organizationId);
    const bill = {
      poNumber: doc.poNumber,
      invoiceNumber: doc.invoiceNumber,
      originalFilename: doc.originalFilename,
      aiSummary: doc.aiSummary,
      otherFinancialInfo: doc.otherFinancialInfo,
      currency: doc.currency,
      quoteId: doc.quoteId,
    };
    const vendorName = doc.vendorName?.trim();
    const sameVendor = doc.vendorRef
      ? { vendorRef: doc.vendorRef }
      : vendorName
        ? { vendorName: { $regex: `^${vendorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } }
        : null;
    const [byNumber, vendorDocs] = await Promise.all([
      this.quotesService.findByQuoteNumbers(organizationId, candidateQuoteNumbers(bill)),
      sameVendor
        ? this.documentModel
            .find({ organizationId, _id: { $ne: doc._id }, quoteId: { $nin: [null, ''] }, paymentStatus: { $ne: 'cancelled' }, ...sameVendor })
            .sort({ createdAt: -1, _id: -1 })
            .limit(20)
            .select({ quoteId: 1 })
            .lean<{ quoteId: string }[]>()
            .exec()
        : Promise.resolve([]),
    ]);
    const recentQuoteIds = [...new Set(vendorDocs.map((d) => d.quoteId))].slice(0, 3);
    const vendorQuotes = (await this.quotesService.findByIds(organizationId, recentQuoteIds)).filter((q) => q.clientApprovalStatus !== 'archived');
    return rankQuoteSuggestions(bill, byNumber.map((q) => this.toQuoteMatch(q)), vendorQuotes.map((q) => this.toQuoteMatch(q)));
  }

  // Step 2 — persists the link the user confirmed. quoteId is re-resolved
  // through QuotesService.getOne, which matches { _id, organizationId } —
  // the real organization-isolation guarantee: even a tampered/wrong-org
  // quoteId can never be linked, regardless of what the client sends.
  // Re-linking (a different quoteId than what's already stored) is allowed
  // — the frontend is responsible for warning the user first when a document
  // is already linked (see FinanceDocument.quoteId/customerQuoteNo on the
  // existing document it already has in hand) — this method itself has no
  // documented business reason to refuse a correction.
  //
  // dealId is populated from the quote's own dealId when it has one — this
  // is the one field vendor-profitability.service.ts's getOverview() actually
  // groups by, so a customer quote with no linked deal will link
  // successfully (quoteId/customerQuoteNo are still saved) but won't feed
  // Vendor Profitability, which is an existing, pre-dating limitation of
  // that dealId-keyed join, not something this method introduces.
  async linkCustomerQuote(id: string, organizationId: string, quoteId: string): Promise<{ document: FinanceDocumentDocument; linkedQuote: CustomerQuoteMatch }> {
    const existing = await this.findOne(id, organizationId);
    const quote = await this.quotesService.getOne(organizationId, quoteId);

    // A relink must not carry the previous quote's deal along when the new quote has none.
    const update = existing.dealId && !quote.dealId
      ? { $set: this.quoteLinkFields(quote), $unset: { dealId: '' } }
      : { $set: this.quoteLinkFields(quote) };
    const updated = await this.documentModel.findOneAndUpdate({ _id: id, organizationId }, update, { new: true }).exec();
    return { document: updated!, linkedQuote: this.toQuoteMatch(quote) };
  }

  // dealId is only ever set from a linked quote (here and in upload), so it
  // goes with the link.
  async unlinkCustomerQuote(id: string, organizationId: string): Promise<FinanceDocumentDocument> {
    await this.findOne(id, organizationId);
    const updated = await this.documentModel
      .findOneAndUpdate({ _id: id, organizationId }, { $unset: { quoteId: '', customerQuoteNo: '', dealId: '' } }, { new: true })
      .exec();
    return updated!;
  }

  // Finance AI quote costing: the quote, every document linked to it (oldest
  // first, cancelled ones included so they can be seen and unlinked), and
  // what the quote earns after paying for them (quote-costing.ts).
  async getQuoteCosting(organizationId: string, quoteId: string) {
    if (!isValidObjectId(quoteId)) throw new NotFoundException('Quote not found');
    const quote = await this.quotesService.getOne(organizationId, quoteId);
    const docs = await this.documentModel.find({ organizationId, quoteId: quote._id.toString() }).sort({ createdAt: 1, _id: 1 }).exec();
    const { lines, totals } = computeQuoteCosting(
      { quoteAmount: quote.quoteAmount, currency: quote.currency },
      docs.map((d) => costingInputFrom(d)),
    );
    return {
      quote: this.toQuoteMatch(quote),
      documents: docs.map((document, i) => ({ document, ...lines[i] })),
      totals,
    };
  }

  private quoteLinkFields(quote: QuoteDocument): Record<string, unknown> {
    return {
      quoteId: quote._id.toString(),
      customerQuoteNo: quote.quoteNumber,
      ...(quote.dealId ? { dealId: quote.dealId } : {}),
    };
  }
}

