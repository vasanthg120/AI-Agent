// Deciding central approval requests (6.2). python-agent opens them and, at the
// moment of execution, uses one up and checks it all again
// (app/agent/governance/approvals.py). A decision here runs nothing.

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { AuditTrailService } from './audit-trail.service';
import { ApprovalDecisionDto } from './dto/agent-governance.dto';
import { APPROVALS, ApproverLevel } from './governance.constants';

// An approval that isn't used within this time can't be used.
export const APPROVED_USE_WINDOW_MS = 24 * 3600_000;

export interface ApprovalRecord {
  _id: string;
  organizationId: string;
  requestedBy: string;
  tool: string;
  category: string;
  approverLevel: ApproverLevel;
  allowSelfApproval: boolean;
  payload: Record<string, unknown>;
  payloadHash: string;
  dedupeKey: string;
  workflowId: string;
  stepId: string;
  correlationId: string;
  agentId: string;
  status: string;
  open: boolean;
  createdAt: Date;
  expiresAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  comment: string;
  consumedAt: Date | null;
}

export const isAdmin = (user: Pick<JwtPayload, 'roles'>) => user.roles.includes('owner') || user.roles.includes('admin');
export const isApprover = (user: Pick<JwtPayload, 'roles'>) => isAdmin(user) || user.roles.includes('manager');

/** Whether this person's role and relation to the request let them decide it.
 * `user.roles` come from the database on this request (JwtStrategy), not the token. */
export function mayDecide(user: Pick<JwtPayload, 'sub' | 'roles'>, record: Pick<ApprovalRecord, 'approverLevel' | 'requestedBy' | 'allowSelfApproval'>): boolean {
  const roleAllows = record.approverLevel === 'manager' ? isApprover(user) : isAdmin(user);
  return roleAllows && (record.requestedBy !== user.sub || record.allowSelfApproval === true);
}

const STATUS_AFTER = { approve: 'approved', reject: 'rejected', request_changes: 'changes_requested' } as const;

@Injectable()
export class ApprovalsService {
  constructor(
    @InjectConnection() private connection: Connection,
    private audit: AuditTrailService,
  ) {}

  private approvals() {
    return this.connection.collection<ApprovalRecord>(APPROVALS);
  }

  private async expireStale(organizationId: string): Promise<void> {
    await this.approvals().updateMany(
      { organizationId, open: true, expiresAt: { $lte: new Date() } },
      { $set: { status: 'expired', open: false } },
    );
  }

  private async names(organizationId: string, ids: string[]): Promise<Map<string, string>> {
    const valid = [...new Set(ids)].filter((id) => isValidObjectId(id)).map((id) => new Types.ObjectId(id));
    const users = valid.length
      ? await this.connection.collection('users').find({ _id: { $in: valid }, organizationId }, { projection: { name: 1, email: 1 } }).toArray()
      : [];
    return new Map(users.map((u) => [String(u._id), String(u.name ?? u.email)]));
  }

  private present(user: JwtPayload, record: ApprovalRecord, names: Map<string, string>) {
    // `notified` is governance-notifications.service.ts's own bookkeeping.
    const { dedupeKey: _key, _id, notified: _notified, ...rest } = record as ApprovalRecord & { notified?: unknown };
    return {
      id: _id,
      ...rest,
      requestedByName: names.get(record.requestedBy) ?? 'Unknown person',
      decidedByName: record.decidedBy ? names.get(record.decidedBy) ?? 'Unknown person' : null,
      canDecide: record.status === 'pending' && mayDecide(user, record),
      canCancel: ['pending', 'approved'].includes(record.status) && (record.requestedBy === user.sub || isAdmin(user)),
    };
  }

  async list(user: JwtPayload, view: 'mine' | 'to_decide' | 'all' = 'mine', status?: string) {
    await this.expireStale(user.organizationId);
    const query: Record<string, unknown> = {};
    if (status) query.status = status;
    if (view === 'all') {
      if (!isAdmin(user)) throw new ForbiddenException('Only an owner or admin can see every approval.');
    } else if (view === 'to_decide') {
      if (!isApprover(user)) return [];
      query.status = 'pending';
      if (!isAdmin(user)) query.approverLevel = 'manager';
    } else {
      query.requestedBy = user.sub;
    }
    query.organizationId = user.organizationId;
    let rows = await this.approvals().find(query).sort({ createdAt: -1 }).limit(200).toArray();
    if (view === 'to_decide') rows = rows.filter((r) => mayDecide(user, r));
    const names = await this.names(user.organizationId, rows.flatMap((r) => [r.requestedBy, r.decidedBy ?? '']));
    return rows.map((r) => this.present(user, r, names));
  }

  /** Found only in the person's own organization, and shown only to the one who
   * asked, those who could decide it, and owners and admins. */
  private async visible(user: JwtPayload, id: string): Promise<ApprovalRecord> {
    await this.expireStale(user.organizationId);
    const record = await this.approvals().findOne({ _id: String(id), organizationId: user.organizationId });
    const allowed =
      record && (record.requestedBy === user.sub || isAdmin(user) || (record.approverLevel === 'manager' && isApprover(user)));
    if (!record || !allowed) throw new NotFoundException('That approval request wasn’t found.');
    return record;
  }

  async get(user: JwtPayload, id: string) {
    const record = await this.visible(user, id);
    return this.present(user, record, await this.names(user.organizationId, [record.requestedBy, record.decidedBy ?? '']));
  }

  async decide(user: JwtPayload, id: string, dto: ApprovalDecisionDto) {
    const record = await this.visible(user, id);
    if (!mayDecide(user, record)) {
      throw new ForbiddenException(
        record.requestedBy === user.sub
          ? 'You can’t decide your own request.'
          : 'Your role can’t decide this request.',
      );
    }
    const comment = (dto.comment ?? '').trim();
    if (dto.decision === 'request_changes' && !comment) throw new BadRequestException('Say what should change.');
    const status = STATUS_AFTER[dto.decision];
    const now = new Date();
    // The one update that decides: only a request still pending and unexpired.
    const result = await this.approvals().updateOne(
      { _id: record._id, organizationId: user.organizationId, status: 'pending', expiresAt: { $gt: now } },
      {
        $set: {
          status,
          open: status === 'approved',
          decidedBy: user.sub,
          decidedAt: now,
          comment,
          ...(status === 'approved'
            ? { expiresAt: new Date(Math.min(record.expiresAt.getTime(), now.getTime() + APPROVED_USE_WINDOW_MS)) }
            : {}),
        },
      },
    );
    if (!result.modifiedCount) {
      throw new ConflictException('This request is no longer waiting: it was decided, cancelled or it expired.');
    }
    await this.audit.record(user.organizationId, 'approval_decided', {
      actorUserId: user.sub, outcome: status, tool: record.tool, category: record.category, agentId: record.agentId,
      correlationId: record.correlationId, parentExecutionId: record.workflowId, executionId: record.stepId,
      reason: comment, details: { approvalId: record._id, requestedBy: record.requestedBy },
    });
    return this.get(user, record._id);
  }

  async cancel(user: JwtPayload, id: string) {
    const record = await this.visible(user, id);
    if (record.requestedBy !== user.sub && !isAdmin(user)) {
      throw new ForbiddenException('Only the person who asked, or an admin, can cancel it.');
    }
    const result = await this.approvals().updateOne(
      { _id: record._id, organizationId: user.organizationId, status: { $in: ['pending', 'approved'] } },
      { $set: { status: 'cancelled', open: false, decidedAt: new Date() } },
    );
    if (!result.modifiedCount) throw new ConflictException('This request can’t be cancelled any more.');
    await this.audit.record(user.organizationId, 'approval_cancelled', {
      actorUserId: user.sub, outcome: 'cancelled', tool: record.tool, correlationId: record.correlationId,
      parentExecutionId: record.workflowId, executionId: record.stepId, details: { approvalId: record._id },
    });
    return this.get(user, record._id);
  }
}
