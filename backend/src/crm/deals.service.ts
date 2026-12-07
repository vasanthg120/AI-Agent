import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model } from 'mongoose';
import { Deal, DealDocument } from './schemas/deal.schema';
import { CreateDealDto } from './dto/create-deal.dto';
import { UpdateDealDto } from './dto/update-deal.dto';
import { DealFilterQueryDto } from './dto/deal-filter-query.dto';
import { ListDealsQueryDto } from './dto/list-deals-query.dto';
import { businessTimeZone } from '../common/business-day';
import { buildDealMatchStage, countedDayOf } from './deal-filter.util';
import { CrmActivityService } from './crm-activity.service';

/** Who changed a deal's owner, and why — kept for the deal panel and Deal Assignment. */
export interface AssignmentActor {
  userId: string;
  reason?: string;
}

export const ASSIGNMENT_HISTORY_COLLECTION = 'deal_assignment_history';

// Fields the external CRM sync writes on every run (crm_mongo_sync.py _deal_update). On a deal synced from a CRM
// (externalId set) an edit to one of them would be silently overwritten by the next sync, so it is refused (400),
// the same rule quotes.service.ts applies to its own SYNC_OWNED_FIELDS. Change these in the CRM itself; the sync
// brings the change into Haive. Native deals (no externalId) are unaffected. Owner has its own flow (assignOwner).
export const DEAL_SYNC_OWNED_FIELDS = ['name', 'dealStatus', 'monetaryValue', 'expectedClosingDate', 'stageId', 'pipelineId'] as const;

@Injectable()
export class DealsService {
  private readonly logger = new Logger(DealsService.name);

  // Optional: specs build this service with the deal model alone. The CRM
  // activity log is written after the change and never fails or slows it.
  constructor(
    @InjectModel(Deal.name) private dealModel: Model<DealDocument>,
    @Optional() private activity?: CrmActivityService,
  ) {}

  private logActivity(work: Promise<void> | undefined): void {
    work?.catch((err: Error) => this.logger.warn(`CRM activity log: ${err.message}`));
  }

  list(organizationId: string, storeId?: string) {
    return this.dealModel
      .find({ organizationId, ...(storeId ? { storeId } : {}) })
      .sort({ expectedClosingDate: -1 })
      .exec();
  }

  // storeId, when passed, scopes the match itself (not just the input) —
  // a manager can only ever touch a deal that's actually in their own store,
  // regardless of what the caller claims.
  // A row per change of owner (deal_assignment_history): from, to, by whom, when, why. A
  // "change" to the owner it already has is not a change and leaves no row.
  private async recordAssignments(organizationId: string, changes: { dealId: string; from?: string; to: string | null }[], actor?: AssignmentActor) {
    const rows = changes.filter((c) => (c.from ?? null) !== c.to);
    if (rows.length === 0 || !actor) return;
    const at = new Date();
    const reason = actor.reason?.trim() || undefined;
    await this.dealModel.db.collection(ASSIGNMENT_HISTORY_COLLECTION).insertMany(
      rows.map((c) => ({ organizationId, dealId: c.dealId, fromOwnerId: c.from ?? null, toOwnerId: c.to, assignedBy: actor.userId, ...(reason ? { reason } : {}), at })),
    );
  }

  async assignOwner(id: string, organizationId: string, ownerId: string | null, storeId?: string, actor?: AssignmentActor) {
    const filter = { _id: id, organizationId, ...(storeId ? { storeId } : {}) };
    // ownerAssignedManually marks this as a deliberate human assignment —
    // see deal.schema.ts's own comment on the field: a background CRM
    // re-sync checks it before ever applying a mapped owner, so it never
    // silently overwrites what's set here. Unassigning clears it too,
    // which deliberately opts the deal back into automatic resolution.
    const update = ownerId ? { $set: { ownerId, ownerAssignedManually: true } } : { $unset: { ownerId: '', ownerAssignedManually: '' } };
    const before = await this.dealModel.findOneAndUpdate(filter, update).select({ ownerId: 1 }).exec();
    if (!before) throw new NotFoundException('Deal not found');
    await this.recordAssignments(organizationId, [{ dealId: id, from: before.ownerId, to: ownerId }], actor).catch((err: Error) => this.logger.warn(`Assignment history: ${err.message}`));
    return (await this.dealModel.findById(id).exec())!;
  }

  /** Gives many deals the same owner (or none) in one write. Returns how many
   * of the requested deals were found — a deal from another organization (or,
   * for a manager, another store) is simply not among them. */
  async assignOwnerBulk(ids: string[], organizationId: string, ownerId: string | null, storeId?: string, actor?: AssignmentActor): Promise<{ requested: number; assigned: number }> {
    const unique = [...new Set(ids)];
    const filter = { _id: { $in: unique }, organizationId, ...(storeId ? { storeId } : {}) };
    const update = ownerId ? { $set: { ownerId, ownerAssignedManually: true } } : { $unset: { ownerId: '', ownerAssignedManually: '' } };
    const before = actor ? await this.dealModel.find(filter).select({ ownerId: 1 }).lean().exec() : [];
    const result = await this.dealModel.updateMany(filter, update).exec();
    await this.recordAssignments(
      organizationId,
      before.map((d) => ({ dealId: String(d._id), from: d.ownerId, to: ownerId })),
      actor,
    ).catch((err: Error) => this.logger.warn(`Assignment history: ${err.message}`));
    return { requested: unique.length, assigned: result.matchedCount };
  }

  // actorUserId: the person signed in — the CRM activity log credits the deal to them.
  async create(organizationId: string, dto: CreateDealDto, storeConstraint?: string, actorUserId?: string) {
    const closed = dto.dealStatus === 'won' || dto.dealStatus === 'lost';
    const deal = await this.dealModel.create({ organizationId, ...dto, storeId: storeConstraint ?? dto.storeId, ...(closed ? { closedAt: new Date() } : {}) });
    this.logActivity(this.activity?.dealCreated(deal.toObject(), actorUserId));
    return deal;
  }

  async update(id: string, organizationId: string, dto: UpdateDealDto, storeConstraint?: string, actorUserId?: string) {
    const filter = { _id: id, organizationId, ...(storeConstraint ? { storeId: storeConstraint } : {}) };
    const attempted = DEAL_SYNC_OWNED_FIELDS.filter((f) => dto[f] !== undefined);
    if (attempted.length > 0) {
      // Scope first (404 for a deal out of reach), then the sync-owned-field rule (400).
      const current = await this.dealModel.findOne(filter).select({ externalId: 1 }).lean().exec();
      if (!current) throw new NotFoundException('Deal not found');
      if (current.externalId) {
        throw new BadRequestException(`Cannot edit ${attempted.join(', ')} on a deal synced from the external CRM — the sync owns these fields. Change it in the CRM.`);
      }
    }
    // lostReasonSource is never client-settable (see UpdateDealDto's
    // comment) — server-stamped 'rep_reported' the moment a real reason
    // arrives, reserving 'ai_inferred' for a future inference job only.
    let update: Record<string, unknown> = dto.lostReason?.trim() ? { ...dto, lostReasonSource: 'rep_reported' as const } : { ...dto };

    // A deal marked won/lost shows today as its closing date unless the caller
    // sent one in this same request. Revenue no longer depends on it: it
    // counts by closedAt below (deal-filter.util.ts's countedDayExpr); the
    // closing date only stands in for a closed deal with no closedAt.
    if ((dto.dealStatus === 'won' || dto.dealStatus === 'lost') && dto.expectedClosingDate === undefined) {
      update = { ...update, expectedClosingDate: new Date().toISOString().slice(0, 10) };
    }

    // closedAt (see deal.schema.ts) moves only when the status really changes:
    // re-saving a won deal must not make it look closed again today.
    let unset: Record<string, ''> | undefined;
    let statusBefore: string | undefined;
    if (dto.dealStatus !== undefined) {
      const before = await this.dealModel.findOne(filter).select({ dealStatus: 1 }).lean().exec();
      statusBefore = before?.dealStatus;
      if (before && before.dealStatus !== dto.dealStatus) {
        if (dto.dealStatus === 'open') unset = { closedAt: '' };
        else update = { ...update, closedAt: new Date() };
      }
    }

    const updated = await this.dealModel.findOneAndUpdate(filter, { $set: update, ...(unset ? { $unset: unset } : {}) }, { new: true }).exec();
    if (!updated) throw new NotFoundException('Deal not found');
    if (dto.dealStatus !== undefined && statusBefore !== undefined && statusBefore !== updated.dealStatus) {
      this.logActivity(this.activity?.dealStatusChanged(updated.toObject(), statusBefore, actorUserId));
    }
    return updated;
  }

  async findOne(id: string, organizationId: string, storeConstraint?: string) {
    const filter = { _id: id, organizationId, ...(storeConstraint ? { storeId: storeConstraint } : {}) };
    const deal = await this.dealModel.findOne(filter).exec();
    if (!deal) throw new NotFoundException('Deal not found');
    return deal;
  }

  // extraMatch merges additional raw Mongo conditions on top of the
  // filter-derived match — used by deal-owner-mapping.service.ts's
  // listDealsForAssignment to add its "needs mapping" condition (a real
  // condition on the ownerId field, not a DealFilterQueryDto concept every
  // other caller of this method should have to know about) without
  // duplicating this method's own pagination logic.
  /** The business's own time zone: the day a closed deal counts on depends on it (deal-filter.util.ts). */
  timeZoneOf(organizationId: string): Promise<string> {
    return businessTimeZone(this.dealModel.db, organizationId);
  }

  /** Deals as the app receives them, each won or lost one with closedOn: the
   * "YYYY-MM-DD" day it closed — the day its revenue counts on (countedDayOf). */
  async withClosingDay(organizationId: string, deals: DealDocument[]) {
    const timeZone = await this.timeZoneOf(organizationId);
    return deals.map((deal) => {
      const json = deal.toJSON();
      return deal.dealStatus === 'won' || deal.dealStatus === 'lost' ? { ...json, closedOn: countedDayOf(deal, timeZone) } : json;
    });
  }

  async listFiltered(organizationId: string, query: ListDealsQueryDto, storeConstraint?: string, extraMatch?: FilterQuery<Deal>) {
    const timeZone = await this.timeZoneOf(organizationId);
    const match = { ...buildDealMatchStage(organizationId, query, storeConstraint, { timeZone }), ...extraMatch };
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const sortBy = query.sortBy ?? 'expectedClosingDate';
    const sortDir = query.sortDir === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      this.dealModel
        .find(match)
        .sort({ [sortBy]: sortDir })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.dealModel.countDocuments(match).exec(),
    ]);
    return { items, total, page, pageSize };
  }

  // Ignores client-supplied pagination — export always pulls up to `cap`
  // rows in one pass, with an explicit truncated flag rather than a silent
  // partial result.
  async listForExport(organizationId: string, filters: DealFilterQueryDto, storeConstraint: string | undefined, cap: number) {
    const match = buildDealMatchStage(organizationId, filters, storeConstraint, { timeZone: await this.timeZoneOf(organizationId) });
    const items = await this.dealModel
      .find(match)
      .sort({ expectedClosingDate: -1 })
      .limit(cap + 1)
      .exec();
    const truncated = items.length > cap;
    return { items: truncated ? items.slice(0, cap) : items, truncated };
  }
}
