import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import { EmailSlaCalculatorService } from './email-sla-calculator.service';
import { EmailSlaPolicyService } from './email-sla-policy.service';
import { EmailSlaEvent, EmailSlaEventDocument, EmailSlaEventType } from './schemas/email-sla-event.schema';
import { EmailSlaRecord, EmailSlaRecordDocument, EmailSlaStatus } from './schemas/email-sla-record.schema';

const DUPLICATE_KEY_ERROR = 11000;
/** Why a record stopped counting when the inbox decided that no answer is owed. */
export const NO_REPLY_OWED = 'No reply is owed for this email.';
const OPEN_STATUSES: EmailSlaStatus[] = ['PENDING', 'IN_PROGRESS', 'BREACHED', 'ESCALATED'];

// The narrow subset of EmailIntelligenceItem this module actually needs —
// a local shape, not an import of email-intelligence's schema type, so this
// module stays genuinely isolated (email-intelligence imports email-sla,
// never the reverse — see email-sla.module.ts).
export interface SlaEligibleEmail {
  organizationId: string;
  emailId: string;
  assignedUserId: string;
  receivedAt: Date;
  priority: string;
  aiStatus: string;
  // Whether somebody owes this email an answer — the inbox's own decision
  // (deriveResponseStatus), never re-decided here. An escalation, a discarded
  // draft and mail the AI could not read are owed one without having a draft.
  // Absent from older callers: then an AI draft is the only sign there is.
  replyOwed?: boolean;
}

@Injectable()
export class EmailSlaService {
  private readonly logger = new Logger(EmailSlaService.name);

  constructor(
    @InjectModel(EmailSlaRecord.name) private recordModel: Model<EmailSlaRecordDocument>,
    @InjectModel(EmailSlaEvent.name) private eventModel: Model<EmailSlaEventDocument>,
    private calculator: EmailSlaCalculatorService,
    private policyService: EmailSlaPolicyService,
    private config: ConfigService,
  ) {}

  private isEnabled(): boolean {
    return this.config.get<boolean>('emailSla.enabled') ?? false;
  }

  /** Called (best-effort, from email-intelligence.service.ts) right after an
   * item is created/updated. No-ops entirely when the feature flag is off,
   * or when the item isn't eligible — never creates an SLA record for a
   * sent/draft-not-needed/internal/excluded email (spec §6), because
   * eligibility is exactly "the existing classification already decided
   * this needs a reply", nothing new invented here. Idempotent: upserts on
   * the unique {organizationId, emailId} index, so a duplicate sync event
   * or a second analyzeAndCreate call for the same email never creates a
   * second record. */
  async createOrUpdateRecordForItem(email: SlaEligibleEmail): Promise<void> {
    if (!this.isEnabled()) return;
    const owed = email.replyOwed ?? email.aiStatus === 'draft_ready';

    const existing = await this.recordModel.findOne({ organizationId: email.organizationId, emailId: email.emailId }).exec();
    if (!owed) {
      // Closed, or found to need no answer: stop the clock, so nobody is escalated for it.
      if (existing && OPEN_STATUSES.includes(existing.status)) await this.excludeRecord(email.organizationId, existing._id.toString(), NO_REPLY_OWED);
      return;
    }
    if (existing) {
      // Already tracked — slaDueAt is never worked out again after the fact. One
      // that was stopped because no answer seemed owed runs again as it was.
      if (existing.status === 'EXCLUDED' && existing.excludedReason === NO_REPLY_OWED) {
        existing.status = existing.breachedAt ? 'BREACHED' : 'PENDING';
        existing.excludedReason = undefined;
        await existing.save();
        await this.writeEvent(existing, 'created', { reopened: true });
        await this.showOnEmail(existing);
      }
      return;
    }

    const policy = await this.policyService.resolvePolicy(email.organizationId, email.priority);
    const hours = await this.policyService.resolveBusinessHours(email.organizationId);
    const slaDueAt = this.calculator.calculateDueAt(email.receivedAt, policy.firstResponseTimeMinutes, hours, policy.businessHoursEnabled);

    try {
      const record = await this.recordModel.create({
        organizationId: email.organizationId,
        emailId: email.emailId,
        assignedUserId: email.assignedUserId,
        receivedAt: email.receivedAt,
        slaStartedAt: email.receivedAt,
        slaDueAt,
        status: 'PENDING',
        priority: email.priority,
        businessHoursApplied: policy.businessHoursEnabled,
      });
      await this.writeEvent(record, 'created', {});
      await this.showOnEmail(record);
    } catch (err) {
      // Concurrent creation for the same email — the unique index is the
      // authoritative dedup guard, same pattern as
      // EmailIntelligenceService.analyzeAndCreate's own DUPLICATE_KEY_ERROR
      // handling.
      if ((err as { code?: number }).code === DUPLICATE_KEY_ERROR) return;
      throw err;
    }
  }

  /**
   * Copies the due time and escalation onto the email, so the inbox can show
   * and filter on them without asking this module for every row. This module
   * stays the owner; a failed copy never undoes the record itself.
   */
  async showOnEmail(record: EmailSlaRecordDocument): Promise<void> {
    if (!isValidObjectId(record.emailId)) return;
    const counts = record.status !== 'EXCLUDED';
    const set: Record<string, Date> = {};
    const unset: Record<string, ''> = {};
    if (counts) set.slaDueAt = record.slaDueAt;
    else unset.slaDueAt = '';
    if (counts && record.escalatedAt) set.slaEscalatedAt = record.escalatedAt;
    else unset.slaEscalatedAt = '';
    await this.recordModel.db
      .collection('email_intelligence_items')
      .updateOne(
        { _id: new Types.ObjectId(record.emailId), organizationId: record.organizationId },
        { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      )
      .catch((err: Error) => this.logger.error(`Could not show the response time on email ${record.emailId}: ${err.message}`));
  }

  /** Called (best-effort, from email-intelligence.service.ts's send()) right
   * after a real, successful Graph dispatch. Sets firstResponseAt from the
   * real send timestamp — never a draft/approval timestamp — and flips
   * isBreached by comparing against the slaDueAt that was already
   * calculated and stored (never recomputed at this point, so a later
   * policy change can't retroactively change whether a past response was
   * on time). */
  async recordFirstResponse(organizationId: string, emailId: string, sentAt: Date): Promise<void> {
    if (!this.isEnabled()) return;
    const record = await this.recordModel.findOne({ organizationId, emailId }).exec();
    if (!record || record.status === 'RESPONDED') return; // no record (not eligible) or already recorded

    record.firstResponseAt = sentAt;
    record.responseTimeSeconds = Math.max(0, Math.round((sentAt.getTime() - record.receivedAt.getTime()) / 1000));
    record.isBreached = sentAt.getTime() > record.slaDueAt.getTime();
    record.status = 'RESPONDED';
    await record.save();
    await this.writeEvent(record, 'responded', { responseTimeSeconds: record.responseTimeSeconds, isBreached: record.isBreached });
  }

  /** Read-only — the AI Follow-up Agent's trigger (backend/src/email-follow-up)
   * polls this on the same 5-minute cadence EmailSlaEscalationService's own
   * breach/escalation scan already runs on, as a second bounded query rather
   * than a second scheduler on the same records (spec's own "do not create
   * multiple schedulers for the same task" — this is a different task:
   * drafting a follow-up, not detecting/escalating a breach). Never mutates
   * anything here; email-sla stays the sole owner of SLA state. */
  listBreached(limit = 200) {
    return this.recordModel.find({ status: 'BREACHED' }).sort({ breachedAt: 1 }).limit(limit).exec();
  }

  listRecords(organizationId: string, filters: { status?: EmailSlaStatus; assignedUserId?: string } = {}) {
    return this.recordModel
      .find({ organizationId, ...filters })
      .sort({ slaDueAt: 1 })
      .exec();
  }

  async getRecord(organizationId: string, id: string): Promise<EmailSlaRecordDocument> {
    const record = await this.recordModel.findOne({ _id: id, organizationId }).exec();
    if (!record) throw new NotFoundException('SLA record not found.');
    return record;
  }

  listEvents(organizationId: string, recordId?: string) {
    return this.eventModel
      .find({ organizationId, ...(recordId ? { recordId } : {}) })
      .sort({ createdAt: -1 })
      .limit(200)
      .exec();
  }

  async resolveRecord(organizationId: string, id: string): Promise<EmailSlaRecordDocument> {
    const record = await this.getRecord(organizationId, id);
    record.status = 'RESPONDED';
    await record.save();
    await this.writeEvent(record, 'resolved', {});
    return record;
  }

  async excludeRecord(organizationId: string, id: string, reason?: string): Promise<EmailSlaRecordDocument> {
    const record = await this.getRecord(organizationId, id);
    record.status = 'EXCLUDED';
    record.excludedReason = reason;
    await record.save();
    await this.writeEvent(record, 'excluded', { reason });
    await this.showOnEmail(record);
    return record;
  }

  private async writeEvent(record: EmailSlaRecordDocument, type: EmailSlaEventType, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.eventModel.create({ organizationId: record.organizationId, recordId: record._id.toString(), type, metadata });
    } catch (err) {
      // An audit-trail write failure must never break the actual state
      // transition it's describing — same "persistence must never break the
      // real thing" instinct as tracing.py's execution_store writes.
      this.logger.error(`SLA event write failed (record ${record._id.toString()}, type ${type}): ${(err as Error).message}`);
    }
  }

  /** Real Mongo aggregations — every number here is computed from
   * EmailSlaRecord, never a static/mocked value (spec §14's own explicit
   * requirement). */
  async getDashboard(organizationId: string) {
    const [totals, responded, byPriority, byEmployee] = await Promise.all([
      this.recordModel.aggregate([
        { $match: { organizationId } },
        {
          $group: {
            _id: null,
            totalEligible: { $sum: 1 },
            breached: { $sum: { $cond: ['$isBreached', 1, 0] } },
            // Past due and still unanswered, escalated or not. Records that are merely open are not overdue.
            openOverdue: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $in: ['$status', ['BREACHED', 'ESCALATED']] },
                      { $and: [{ $in: ['$status', ['PENDING', 'IN_PROGRESS']] }, { $lt: ['$slaDueAt', new Date()] }] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            escalated: { $sum: { $cond: [{ $eq: ['$status', 'ESCALATED'] }, 1, 0] } },
            respondedCount: { $sum: { $cond: [{ $eq: ['$status', 'RESPONDED'] }, 1, 0] } },
            respondedWithinSla: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'RESPONDED'] }, { $eq: ['$isBreached', false] }] }, 1, 0] } },
          },
        },
      ]).exec(),
      this.recordModel
        .aggregate<{ _id: null; times: number[] }>([
          { $match: { organizationId, status: 'RESPONDED', responseTimeSeconds: { $ne: null } } },
          { $group: { _id: null, times: { $push: '$responseTimeSeconds' } } },
        ])
        .exec(),
      this.recordModel.aggregate([
        { $match: { organizationId } },
        { $group: { _id: '$priority', total: { $sum: 1 }, breached: { $sum: { $cond: ['$isBreached', 1, 0] } }, avgResponseSeconds: { $avg: '$responseTimeSeconds' } } },
      ]).exec(),
      this.recordModel.aggregate([
        { $match: { organizationId } },
        { $group: { _id: '$assignedUserId', total: { $sum: 1 }, breached: { $sum: { $cond: ['$isBreached', 1, 0] } } } },
      ]).exec(),
    ]);

    const t = totals[0] ?? { totalEligible: 0, breached: 0, openOverdue: 0, escalated: 0, respondedCount: 0, respondedWithinSla: 0 };
    const times: number[] = (responded[0]?.times ?? []).slice().sort((a, b) => a - b);
    const avgResponseSeconds = times.length ? times.reduce((s, v) => s + v, 0) / times.length : null;
    const medianResponseSeconds = times.length ? times[Math.floor((times.length - 1) / 2)] : null;

    return {
      totalEligible: t.totalEligible,
      respondedWithinSla: t.respondedWithinSla,
      compliancePct: t.respondedCount > 0 ? Math.round((t.respondedWithinSla / t.respondedCount) * 100) : null,
      breached: t.breached,
      openOverdue: t.openOverdue,
      escalated: t.escalated,
      avgResponseSeconds,
      medianResponseSeconds,
      byPriority: byPriority.map((r) => ({ priority: r._id, total: r.total, breached: r.breached, avgResponseSeconds: r.avgResponseSeconds ?? null })),
      byEmployee: byEmployee.map((r) => ({ assignedUserId: r._id, total: r.total, breached: r.breached })),
    };
  }
}
