import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { QuotePaymentsService } from '../crm/quote-payments.service';
import { CustomerDirectoryService, crmPaymentTexts, JOBS_COLLECTION } from '../customer-intelligence/customer-directory.service';
import { CustomerJobsService } from '../customer-intelligence/customer-jobs.service';
import { CustomerWorkspaceService } from '../customer-intelligence/customer-workspace.service';
import type { QuotePaymentSummary } from '../customer-intelligence/quote-payment-status';
import {
  canTransition,
  providerConfirmation,
  REMITTANCE_LABEL,
  REMITTANCE_SOURCE_LABEL,
  RemittanceAction,
  RemittanceEvidence,
  RemittanceSource,
  RemittanceStatus,
  saysRemittanceReceived,
  statusAfterDetails,
  verificationGaps,
} from './remittance';

export const REMITTANCES = 'customer_remittances';

type Doc = Record<string, any>;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const AUTHORISED_ROLES = ['owner', 'admin', 'manager'];

export interface RemittanceDetailsInput {
  quoteId?: string;
  invoiceNumber?: string;
  amount?: number;
  currency?: string;
  paymentDate?: string;
  reference?: string;
  note?: string;
}

export interface RemittanceEvidenceInput {
  kind: 'customer_file' | 'job_file' | 'provider_reference';
  fileId?: string;
  jobId?: string;
  reference?: string;
}

/**
 * The remittance verification workflow (see remittance.ts for the rules). Remittances are found automatically in what
 * the team and the CRMs already record — a Hoops transaction / Sales Board payment status saying "Remittance
 * Received", a Job Board payment status of "TBC Remittance Received" with its proof — and can be added by hand.
 * Nothing here moves money or tells a customer anything; a verified remittance is recorded through the existing
 * QuotePaymentsService (so the quote's paid total, its reconciliation and every screen update exactly as when a person
 * records a payment), and a rejected one voids that record (never deletes it). Every change is kept in the
 * remittance's own history and in the audit log. All reads and writes are scoped to the caller's organization.
 */
@Injectable()
export class RemittanceService {
  private readonly logger = new Logger(RemittanceService.name);
  private indexesReady = false;
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private directory: CustomerDirectoryService,
    private quotePayments: QuotePaymentsService,
    @Optional() private jobs?: CustomerJobsService,
    @Optional() private workspace?: CustomerWorkspaceService,
    @Optional() private audit?: AuditService,
  ) {}

  private col() {
    return this.connection.collection(REMITTANCES);
  }

  private async ensureIndexes() {
    if (this.indexesReady) return;
    await Promise.all([
      this.col().createIndex({ organizationId: 1, customerId: 1 }),
      this.col().createIndex({ organizationId: 1, status: 1 }),
      // One automatically found remittance per source record: detection can run any number of times.
      this.col().createIndex({ organizationId: 1, source: 1, sourceRecordId: 1 }, { unique: true, partialFilterExpression: { sourceRecordId: { $type: 'string' } } }),
    ]);
    this.indexesReady = true;
  }

  // ---- detection -------------------------------------------------------------------------------------------------

  /** Hourly: every organization with quotations or jobs. Detection and provider confirmation only — never verification. */
  @Cron('35 * * * *')
  @ReportsJobFailures('remittance_detection')
  async detectAll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const orgs = new Set<string>([
        ...((await this.connection.collection('crm_quotes').distinct('organizationId')) as string[]),
        ...((await this.connection.collection(JOBS_COLLECTION).distinct('organizationId', { 'statuses.payment': 'tbc_remittance_received' })) as string[]),
      ]);
      for (const organizationId of orgs) {
        if (!organizationId) continue;
        try {
          await this.detect(String(organizationId));
        } catch (err) {
          reportJobFailure(err, 'remittance_detection', String(organizationId));
          this.logger.error(`Remittance detection failed for org ${organizationId}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Finds remittances the organization's records say were received, and creates one "Remittance Received" entry per
   * quotation for review — at most one open entry per quotation (a second signal for the same quotation, e.g. the
   * Job Board AND Hoops, is added to the same entry as another source, never a second remittance). Idempotent.
   * Then confirms any open remittance an authoritative provider payment already covers.
   */
  async detect(organizationId: string, now = new Date()): Promise<{ created: number; confirmed: number }> {
    await this.ensureIndexes();
    // Read fresh: a quotation a sync wrote seconds ago must already be on its customer (the directory caches 60 s).
    this.directory.invalidate(organizationId);
    const index = await this.directory.automationIndex(organizationId);
    const quoteInfo = new Map(index.customers.flatMap((c) => c.quotations.map((q) => [q.id, { customerId: c.id, customerName: c.name, quote: q }] as const)));
    const [quotes, jobs, sources, deals] = await Promise.all([
      this.connection
        .collection('crm_quotes')
        .find({ organizationId }, { projection: { quoteNumber: 1, paymentStatus: 1, paymentInvoiceStatus: 1, quoteStatus: 1, dealId: 1, dataSourceId: 1, currency: 1 } })
        .limit(50_000)
        .toArray(),
      this.connection
        .collection(JOBS_COLLECTION)
        .find({ organizationId, 'statuses.payment': 'tbc_remittance_received' }, { projection: { quotationId: 1, number: 1, statusProofs: 1 } })
        .limit(5_000)
        .toArray(),
      this.connection.collection('crm_data_sources').find({ organizationId }, { projection: { provider: 1 } }).toArray(),
      this.connection.collection('crm_deals').find({ organizationId, 'sourceData.status': { $regex: 'remit', $options: 'i' } }, { projection: { sourceData: 1 } }).limit(50_000).toArray(),
    ]);
    const providerOf = new Map(sources.map((s) => [s._id.toString(), text(s.provider)]));
    const dealById = new Map(deals.map((d) => [d._id.toString(), d]));
    const signals: { source: RemittanceSource; sourceRecordId: string; quoteId: string; signal: string; evidence?: RemittanceEvidence }[] = [];
    for (const q of quotes) {
      const deal = dealById.get(text(q.dealId));
      const texts = crmPaymentTexts(q, deal).filter(saysRemittanceReceived);
      if (texts.length === 0) continue;
      const hoops = providerOf.get(text(q.dataSourceId)) === 'hoops' && !!deal && saysRemittanceReceived(deal.sourceData?.status);
      signals.push({ source: hoops ? 'hoops' : 'sales_board', sourceRecordId: `quote:${q._id.toString()}`, quoteId: q._id.toString(), signal: texts.join(' · ') });
    }
    for (const j of jobs) {
      const quoteId = text(j.quotationId);
      if (!quoteId) continue;
      const proof = text(j.statusProofs?.payment);
      signals.push({
        source: 'job_board',
        sourceRecordId: `job:${j._id.toString()}`,
        quoteId,
        signal: `Job ${text(j.number)}: TBC Remittance Received`,
        ...(proof ? { evidence: { kind: 'job_file' as const, fileId: proof, jobId: j._id.toString(), name: 'Job Board payment proof', addedBy: 'system:job-board', addedAt: now } } : {}),
      });
    }

    let created = 0;
    for (const s of signals) {
      const info = quoteInfo.get(s.quoteId);
      // A quotation no customer holds (archived source, a job whose quotation was removed): never an unlinked entry.
      if (!info) continue;
      // Already known from this very record: nothing to do (idempotent).
      if (await this.col().findOne({ organizationId, source: s.source, sourceRecordId: s.sourceRecordId }, { projection: { _id: 1 } })) continue;
      // Another source already raised this quotation's remittance: record the extra signal on it, not a second one.
      const open = await this.col().findOne({ organizationId, quoteId: s.quoteId, status: { $ne: 'rejected' } });
      if (open) {
        await this.col().updateOne(
          { _id: open._id, organizationId },
          {
            $addToSet: { signals: { source: s.source, sourceRecordId: s.sourceRecordId, signal: s.signal } },
            ...(s.evidence && !(open.evidence ?? []).some((e: Doc) => e.fileId === s.evidence!.fileId) ? { $push: { evidence: s.evidence } } : {}),
            $set: { updatedAt: now },
          } as Doc,
        );
        continue;
      }
      const quote = info?.quote;
      const doc = {
        organizationId,
        ...(info ? { customerId: info.customerId, customerName: info.customerName } : {}),
        quoteId: s.quoteId,
        quoteNumber: quote?.number,
        currency: quote?.payment?.currency,
        status: 'received' as RemittanceStatus,
        source: s.source,
        sourceRecordId: s.sourceRecordId,
        signals: [{ source: s.source, sourceRecordId: s.sourceRecordId, signal: s.signal }],
        evidence: s.evidence ? [s.evidence] : [],
        history: [{ at: now, by: `system:${s.source}`, byName: REMITTANCE_SOURCE_LABEL[s.source], action: 'detected', to: 'received', note: s.signal }],
        detectedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await this.col().insertOne(doc);
        created++;
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err; // a parallel run inserted it first
      }
    }
    const confirmed = await this.confirmFromProviders(organizationId, index, now);
    if (created + confirmed > 0) this.directory.invalidate(organizationId);
    return { created, confirmed };
  }

  /** Open and verified remittances an authoritative provider payment (Square / a ledger) now covers → Paid. */
  private async confirmFromProviders(organizationId: string, index: Awaited<ReturnType<CustomerDirectoryService['automationIndex']>>, now: Date): Promise<number> {
    const summaries = new Map<string, QuotePaymentSummary>();
    for (const c of index.customers) for (const q of c.quotations) if (q.payment) summaries.set(q.id, q.payment);
    const open = await this.col().find({ organizationId, status: { $in: ['received', 'awaiting_verification', 'verified'] }, quoteId: { $type: 'string' } }).toArray();
    let confirmed = 0;
    for (const r of open) {
      const hit = providerConfirmation({ status: r.status, quoteId: r.quoteId, amount: r.amount, paymentDate: r.paymentDate, reference: r.reference, evidence: r.evidence ?? [], quotePaymentId: r.quotePaymentId }, summaries.get(r.quoteId));
      if (!hit) continue;
      // Not yet verified but the provider shows the money: the provider payment is what counts, so nothing is recorded.
      const res = await this.col().updateOne(
        { _id: r._id, organizationId, status: r.status },
        {
          $set: {
            status: 'paid',
            settlement: { by: 'provider', provider: hit.provider, paymentId: hit.paymentId, amount: hit.amount, date: hit.date, at: now },
            ...(r.amount ? {} : { amount: hit.amount }),
            ...(r.paymentDate ? {} : { paymentDate: hit.date }),
            updatedAt: now,
          },
          $push: { history: { at: now, by: 'system:reconciliation', byName: hit.provider, action: 'settlement_confirmed', from: r.status, to: 'paid', note: `${hit.provider} payment ${hit.paymentId} shows this money.` } },
        } as Doc,
      );
      confirmed += res.modifiedCount;
    }
    return confirmed;
  }

  // ---- reading ---------------------------------------------------------------------------------------------------

  async list(caller: JwtPayload, filter: { customerId?: string; status?: string; unmatched?: boolean } = {}) {
    await this.ensureIndexes();
    const q: Doc = { organizationId: caller.organizationId };
    if (filter.status) q.status = filter.status;
    if (filter.unmatched) q.$or = [{ customerId: { $exists: false } }, { quoteId: { $exists: false } }];
    let docs = await this.col().find(q).sort({ updatedAt: -1 }).limit(2000).toArray();
    if (filter.customerId) {
      // Whose quotation it is TODAY (identities can merge as records arrive), falling back to the customer stored.
      const { customerOfQuote } = await this.directory.automationIndex(caller.organizationId);
      docs = docs.filter((d) => (customerOfQuote.get(String(d.quoteId)) ?? d.customerId) === filter.customerId);
    }
    return docs.slice(0, 500).map((d) => this.view(d, caller));
  }

  private view(d: Doc, caller: JwtPayload) {
    const status = d.status as RemittanceStatus;
    return {
      id: d._id.toString(),
      customerId: d.customerId,
      customerName: d.customerName,
      quoteId: d.quoteId,
      quoteNumber: d.quoteNumber,
      invoiceNumber: d.invoiceNumber,
      status,
      statusLabel: REMITTANCE_LABEL[status] ?? status,
      amount: d.amount,
      currency: d.currency,
      paymentDate: d.paymentDate,
      reference: d.reference,
      source: d.source,
      sourceLabel: REMITTANCE_SOURCE_LABEL[d.source as RemittanceSource] ?? d.source,
      signals: d.signals ?? [],
      evidence: (d.evidence ?? []).map((e: Doc) => ({ kind: e.kind, fileId: e.fileId, jobId: e.jobId, name: e.name, reference: e.reference, addedAt: e.addedAt })),
      verifiedBy: d.verifiedByName,
      verifiedAt: d.verifiedAt,
      rejectionReason: d.rejectionReason,
      rejectedAt: d.rejectedAt,
      settlement: d.settlement,
      countedInPayments: status === 'verified' || status === 'paid',
      gaps: verificationGaps(this.like(d), d.currency),
      history: d.history ?? [],
      canVerify: this.authorised(caller),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  }

  private like(d: Doc) {
    return { status: d.status as RemittanceStatus, quoteId: d.quoteId, amount: d.amount, paymentDate: d.paymentDate, reference: d.reference, currency: d.currency, evidence: d.evidence ?? [], quotePaymentId: d.quotePaymentId };
  }

  private authorised(caller: JwtPayload) {
    return caller.roles.some((r) => AUTHORISED_ROLES.includes(r));
  }

  private async found(organizationId: string, id: string): Promise<Doc> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Remittance not found.');
    const doc = await this.col().findOne({ _id: new Types.ObjectId(id), organizationId });
    if (!doc) throw new NotFoundException('Remittance not found.');
    return doc;
  }

  private async nameOf(caller: JwtPayload): Promise<string> {
    try {
      const user = Types.ObjectId.isValid(caller.sub) ? await this.connection.collection('users').findOne({ _id: new Types.ObjectId(caller.sub) }, { projection: { name: 1 } }) : null;
      return text(user?.name) || text(caller.email) || 'Team member';
    } catch {
      return text(caller.email) || 'Team member';
    }
  }

  /** Quote (and its customer) for an id or a quotation/invoice number — exact matches only; ambiguity links nothing. */
  private async resolveQuote(organizationId: string, input: { quoteId?: string; invoiceNumber?: string }) {
    const index = await this.directory.automationIndex(organizationId);
    const all = index.customers.flatMap((c) => c.quotations.map((q) => ({ customer: c, quote: q })));
    if (input.quoteId) {
      const hit = all.find((x) => x.quote.id === input.quoteId);
      if (!hit) throw new NotFoundException('That quotation isn’t one of this organization’s.');
      return hit;
    }
    const n = text(input.invoiceNumber).toLowerCase();
    if (!n) return undefined;
    const byQuote = all.filter((x) => text(x.quote.number).toLowerCase() === n);
    const byInvoice = index.customers.flatMap((c) => c.invoices.filter((i) => text(i.number).toLowerCase() === n && i.quotationId).map((i) => all.find((x) => x.quote.id === i.quotationId)!)).filter(Boolean);
    const hits = [...new Map([...byQuote, ...byInvoice].map((x) => [x.quote.id, x])).values()];
    return hits.length === 1 ? hits[0] : undefined;
  }

  // ---- changes ---------------------------------------------------------------------------------------------------

  private async change(caller: JwtPayload, doc: Doc, set: Doc, action: string, to: RemittanceStatus | undefined, note?: string, extra: Doc = {}) {
    const now = new Date();
    const byName = await this.nameOf(caller);
    const { $push: extraPush, ...rest } = extra;
    const res = await this.col().findOneAndUpdate(
      { _id: doc._id, organizationId: caller.organizationId, status: doc.status },
      {
        ...rest,
        $set: { ...set, ...(to ? { status: to } : {}), updatedAt: now },
        $push: { ...(extraPush ?? {}), history: { at: now, by: caller.sub, byName, action, from: doc.status, ...(to ? { to } : {}), ...(note ? { note } : {}) } },
      } as Doc,
      { returnDocument: 'after' },
    );
    if (!res) throw new ConflictException('Someone else changed this remittance just now. Reload and try again.');
    void this.audit?.log({ userId: caller.sub, organizationId: caller.organizationId, method: 'PATCH', route: '/customer-automation/remittances', statusCode: 200, durationMs: 0, action: `remittance.${action}`, metadata: { remittanceId: doc._id.toString(), from: doc.status, to: to ?? doc.status, quoteId: res.quoteId } });
    this.directory.invalidate(caller.organizationId);
    return this.view(res, caller);
  }

  /** A remittance added by hand (e.g. a remittance advice that arrived by email), linked by quotation or invoice number. */
  async create(caller: JwtPayload, input: RemittanceDetailsInput) {
    await this.ensureIndexes();
    const now = new Date();
    const hit = await this.resolveQuote(caller.organizationId, input);
    const doc: Doc = {
      organizationId: caller.organizationId,
      ...(hit ? { customerId: hit.customer.id, customerName: hit.customer.name, quoteId: hit.quote.id, quoteNumber: hit.quote.number, currency: hit.quote.payment?.currency } : {}),
      ...(input.invoiceNumber ? { invoiceNumber: text(input.invoiceNumber) } : {}),
      ...(typeof input.amount === 'number' ? { amount: Math.round(input.amount * 100) / 100 } : {}),
      ...(input.currency ? { currency: input.currency.toUpperCase() } : {}),
      ...(input.paymentDate ? { paymentDate: new Date(`${input.paymentDate}T00:00:00Z`) } : {}),
      ...(input.reference ? { reference: text(input.reference) } : {}),
      status: 'received',
      source: 'manual',
      signals: [],
      evidence: [],
      history: [{ at: now, by: caller.sub, byName: await this.nameOf(caller), action: 'created', to: 'received', ...(input.note ? { note: input.note } : {}) }],
      createdBy: caller.sub,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await this.col().insertOne(doc);
    return this.view({ ...doc, _id: insertedId }, caller);
  }

  /** Amount, date, reference, the quotation it pays. Completing them (with evidence) moves it to Awaiting Verification. */
  async updateDetails(caller: JwtPayload, id: string, input: RemittanceDetailsInput) {
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'submit')) throw new BadRequestException(`A ${REMITTANCE_LABEL[doc.status as RemittanceStatus]} remittance can’t be edited. Reject or reopen it first.`);
    const set: Doc = {};
    if (input.quoteId || input.invoiceNumber) {
      const hit = await this.resolveQuote(caller.organizationId, input);
      if (!hit) throw new BadRequestException('No single quotation or invoice has that number in this organization.');
      Object.assign(set, { customerId: hit.customer.id, customerName: hit.customer.name, quoteId: hit.quote.id, quoteNumber: hit.quote.number, currency: hit.quote.payment?.currency ?? doc.currency });
      if (input.invoiceNumber) set.invoiceNumber = text(input.invoiceNumber);
    }
    if (typeof input.amount === 'number') set.amount = Math.round(input.amount * 100) / 100;
    if (input.currency) set.currency = input.currency.toUpperCase();
    if (input.paymentDate) set.paymentDate = new Date(`${input.paymentDate}T00:00:00Z`);
    if (input.reference !== undefined) set.reference = text(input.reference);
    const next = statusAfterDetails(this.like({ ...doc, ...set }));
    return this.change(caller, doc, set, 'details_updated', next !== doc.status ? next : undefined, input.note);
  }

  /** Evidence: a file already uploaded to this customer (or to the job), checked to really be theirs; or a provider reference. */
  async addEvidence(caller: JwtPayload, id: string, input: RemittanceEvidenceInput) {
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'submit')) throw new BadRequestException('Evidence can only be added before the remittance is verified or rejected.');
    const now = new Date();
    let evidence: RemittanceEvidence;
    if (input.kind === 'provider_reference') {
      const reference = text(input.reference);
      if (!reference) throw new BadRequestException('Enter the provider’s attachment reference.');
      evidence = { kind: 'provider_reference', reference: reference.slice(0, 500), addedBy: caller.sub, addedAt: now };
    } else if (input.kind === 'job_file') {
      if (!input.jobId || !input.fileId || !this.jobs) throw new BadRequestException('Choose the job file.');
      const { stream, file } = await this.jobs.openFile(caller, input.jobId, input.fileId);
      (stream as unknown as { destroy?: () => void }).destroy?.();
      evidence = { kind: 'job_file', jobId: input.jobId, fileId: file.id, name: file.name, addedBy: caller.sub, addedAt: now };
    } else {
      if (!doc.customerId) throw new BadRequestException('Link the remittance to a customer first.');
      if (!input.fileId || !this.workspace) throw new BadRequestException('Choose the uploaded file.');
      const { stream, file } = await this.workspace.openFile(caller, doc.customerId, input.fileId);
      (stream as unknown as { destroy?: () => void }).destroy?.();
      evidence = { kind: 'customer_file', fileId: file.id, name: file.name, addedBy: caller.sub, addedAt: now };
    }
    const after = { ...doc, evidence: [...(doc.evidence ?? []), evidence] };
    const next = statusAfterDetails(this.like(after));
    return this.change(caller, doc, {}, 'evidence_added', next !== doc.status ? next : undefined, evidence.name ?? evidence.reference, { $push: { evidence } });
  }

  /** An authorised employee accepts the evidence: recorded as a quote payment (method "Remittance") — counted once. */
  async verify(caller: JwtPayload, id: string, note?: string) {
    if (!this.authorised(caller)) throw new ForbiddenException('Only an owner, admin or manager can verify a remittance.');
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'verify')) throw new BadRequestException(`A ${REMITTANCE_LABEL[doc.status as RemittanceStatus]} remittance can’t be verified.`);
    const index = await this.directory.automationIndex(caller.organizationId);
    const quote = index.customers.flatMap((c) => c.quotations).find((q) => q.id === doc.quoteId);
    const gaps = verificationGaps(this.like(doc), quote?.payment?.currency);
    if (!quote) gaps.unshift('Its quotation is no longer in this organization’s records.');
    if (gaps.length) throw new BadRequestException(gaps.join(' '));
    // The same remittance reference already counted on this quotation (another remittance, or a payment someone
    // recorded by hand): never counted twice.
    const reference = text(doc.reference);
    const twinRemittance = await this.col().findOne({ organizationId: caller.organizationId, quoteId: doc.quoteId, _id: { $ne: doc._id }, status: { $in: ['verified', 'paid'] }, reference: { $regex: `^${reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    if (twinRemittance) throw new ConflictException('A remittance with this reference is already verified on this quotation.');
    const existing = await this.connection.collection('crm_quote_payments').findOne({ organizationId: caller.organizationId, quoteId: doc.quoteId, voided: { $ne: true }, reference });
    // Already shown by a provider payment: confirm instead of recording a second copy of the same money.
    const hit = providerConfirmation(this.like(doc), quote!.payment);
    if (hit) {
      return this.change(caller, doc, { verifiedBy: caller.sub, verifiedByName: await this.nameOf(caller), verifiedAt: new Date(), settlement: { by: 'provider', provider: hit.provider, paymentId: hit.paymentId, amount: hit.amount, date: hit.date, at: new Date() } }, 'verified', 'paid', note ?? `Matches ${hit.provider} payment ${hit.paymentId}; that payment is what counts.`);
    }
    const payment = existing
      ? { _id: existing._id }
      : await this.quotePayments.recordPayment(
          caller.organizationId,
          doc.quoteId,
          { amount: doc.amount, paymentDate: new Date(doc.paymentDate).toISOString().slice(0, 10), paymentMethod: 'Remittance', reference },
          caller.sub,
        );
    try {
      return await this.change(caller, doc, { verifiedBy: caller.sub, verifiedByName: await this.nameOf(caller), verifiedAt: new Date(), quotePaymentId: payment._id.toString() }, 'verified', 'verified', note);
    } catch (err) {
      // The status changed under us: undo the payment just recorded so nothing is counted without a verified remittance.
      if (!existing) await this.quotePayments.voidPayment(caller.organizationId, doc.quoteId, payment._id.toString(), caller.sub, 'Remittance verification did not complete').catch(() => undefined);
      throw err;
    }
  }

  /** Rejected (with a reason). If it had been counted, its recorded payment is voided — kept for audit, never deleted. */
  async reject(caller: JwtPayload, id: string, reason: string) {
    if (!this.authorised(caller)) throw new ForbiddenException('Only an owner, admin or manager can reject a remittance.');
    if (!text(reason)) throw new BadRequestException('Give the reason for rejecting it.');
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'reject')) throw new BadRequestException('This remittance is already rejected.');
    if (doc.quotePaymentId && doc.quoteId) {
      const payment = await this.connection.collection('crm_quote_payments').findOne({ _id: new Types.ObjectId(doc.quotePaymentId), organizationId: caller.organizationId });
      if (payment && !payment.voided) await this.quotePayments.voidPayment(caller.organizationId, doc.quoteId, doc.quotePaymentId, caller.sub, `Remittance rejected: ${text(reason)}`.slice(0, 500));
    }
    return this.change(caller, doc, { rejectionReason: text(reason).slice(0, 1000), rejectedBy: caller.sub, rejectedAt: new Date() }, 'rejected', 'rejected', reason);
  }

  /** Settlement confirmed by an authorised person (e.g. the bank statement checked) when no connected source shows it. */
  async confirmSettlement(caller: JwtPayload, id: string, note: string) {
    if (!this.authorised(caller)) throw new ForbiddenException('Only an owner, admin or manager can confirm settlement.');
    if (!text(note)) throw new BadRequestException('Say how settlement was confirmed (e.g. “seen on the bank statement of 12 Dec”).');
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'confirm_settlement')) throw new BadRequestException('Only a verified remittance can be marked settled.');
    return this.change(caller, doc, { settlement: { by: 'manual', confirmedBy: caller.sub, confirmedByName: await this.nameOf(caller), note: text(note).slice(0, 500), at: new Date() } }, 'settlement_confirmed', 'paid', note);
  }

  async reopen(caller: JwtPayload, id: string, note?: string) {
    if (!this.authorised(caller)) throw new ForbiddenException('Only an owner, admin or manager can reopen a remittance.');
    const doc = await this.found(caller.organizationId, id);
    if (!canTransition(doc.status, 'reopen')) throw new BadRequestException('Only a rejected remittance can be reopened.');
    const next = statusAfterDetails(this.like({ ...doc, status: 'received', quotePaymentId: undefined }));
    return this.change(caller, doc, {}, 'reopened', next, note, { $unset: { quotePaymentId: '', rejectionReason: '', rejectedBy: '', rejectedAt: '', verifiedBy: '', verifiedByName: '', verifiedAt: '' } });
  }

  async act(caller: JwtPayload, id: string, action: RemittanceAction, body: { note?: string; reason?: string }) {
    switch (action) {
      case 'verify':
        return this.verify(caller, id, body.note);
      case 'reject':
        return this.reject(caller, id, body.reason ?? '');
      case 'confirm_settlement':
        return this.confirmSettlement(caller, id, body.note ?? '');
      case 'reopen':
        return this.reopen(caller, id, body.note);
      default:
        throw new BadRequestException('Unknown action.');
    }
  }
}
