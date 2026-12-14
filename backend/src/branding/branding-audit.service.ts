import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AdminAccount, AdminAccountDocument } from '../auth/schemas/admin-account.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { BRANDING_AUDIT_PREFIXES } from './branding.constants';

export type BrandingAuditAction =
  | 'branding.draft_saved'
  | 'branding.draft_discarded'
  | 'branding.published'
  | 'branding.rolled_back'
  | 'branding.asset_uploaded'
  | 'branding.asset_deleted'
  | 'industry.updated'
  | 'industry.template_applied'
  | 'ai_config.updated'
  | 'domain.added'
  | 'domain.verified'
  | 'domain.verification_failed'
  | 'domain.ssl_checked'
  | 'domain.ssl_retried'
  | 'domain.primary_set'
  | 'domain.removed'
  | 'domain.released_by_platform'
  | 'domain.reassigned'
  | 'domain.reassigned_away'
  | 'domain.suspended'
  | 'domain.resumed'
  | 'branding.admin_changed';

export interface BrandingAuditEntry {
  id: string;
  action: string;
  at: Date;
  actor: { id: string; name?: string; email?: string };
  details: Record<string, unknown>;
}

// Who changed the organization's branding, domains and AI configuration, and
// what. Entries go into the shared audit trail (audit_logs) with an action name,
// next to the route-level entries AuditInterceptor writes for every request.
@Injectable()
export class BrandingAuditService {
  constructor(
    private readonly audit: AuditService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(AdminAccount.name) private readonly adminModel: Model<AdminAccountDocument>,
  ) {}

  /** Never fails the change it records — AuditService.log already swallows write errors. */
  record(organizationId: string, userId: string, action: BrandingAuditAction, details: Record<string, unknown> = {}, route = '/v1/branding'): Promise<void> {
    return this.audit.log({
      userId,
      organizationId,
      method: 'EVENT',
      route,
      statusCode: 200,
      durationMs: 0,
      action,
      metadata: details,
    });
  }

  async history(organizationId: string, opts: { limit?: number; before?: Date; prefixes?: readonly string[] } = {}): Promise<BrandingAuditEntry[]> {
    const entries = await this.audit.listActions(organizationId, opts.prefixes ?? BRANDING_AUDIT_PREFIXES, opts);
    const ids = [...new Set(entries.map((e) => e.userId).filter((id) => /^[0-9a-f]{24}$/i.test(id)))];
    // Names are looked up inside the same organization only.
    const users = ids.length
      ? await this.userModel.find({ _id: { $in: ids }, organizationId }).select({ name: 1, email: 1 }).lean().exec()
      : [];
    const byId = new Map(users.map((u) => [String(u._id), u as unknown as { name?: string; email?: string }]));
    // Changes made by HaiVE's own administrators are recorded as "platform:<adminId>".
    const adminIds = [...new Set(entries.map((e) => e.userId).filter((id) => id.startsWith('platform:') && /^[0-9a-f]{24}$/i.test(id.slice(9))).map((id) => id.slice(9)))];
    const admins = adminIds.length ? await this.adminModel.find({ _id: { $in: adminIds } }).select({ name: 1, email: 1 }).lean().exec() : [];
    for (const a of admins) byId.set(`platform:${a._id}`, { name: `${a.name} (HaiVE)`, email: a.email });
    return entries.map((e) => {
      const u = byId.get(e.userId);
      return {
        id: String(e._id),
        action: e.action as string,
        at: (e as unknown as { createdAt: Date }).createdAt,
        actor: { id: e.userId, name: u?.name, email: u?.email },
        details: (e.metadata as Record<string, unknown>) ?? {},
      };
    });
  }
}
