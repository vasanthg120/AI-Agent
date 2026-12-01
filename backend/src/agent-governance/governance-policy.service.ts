// The organization's policy (6.4) and permission rules (6.1). python-agent
// enforces them when something runs. Every change is written to the audit trail
// BEFORE it is applied, so there is no unrecorded change, and that is the
// permission history.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { AuditTrailService } from './audit-trail.service';
import { PermissionRuleDto, UpdatePolicyDto } from './dto/agent-governance.dto';
import {
  BUILT_IN_AGENTS,
  CATALOG,
  DEFAULT_RETENTION_DAYS,
  GOVERNED_ROLES,
  POLICIES,
  RESOURCE_TYPES,
  RULES,
  SubjectType,
  SUBJECT_TYPES,
} from './governance.constants';

export const POLICY_DEFAULTS = {
  enabled: false,
  autonomyLevel: 'standard',
  maxDelegationDepth: null as number | null,
  maxExecutionSeconds: null as number | null,
  maxWorkflowCredits: null as number | null,
  budgetTimezone: 'UTC',
  businessHours: { enabled: false, scope: 'writes', timezone: 'UTC', days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
  dataAccessRules: [] as unknown[],
  approvalRules: [] as unknown[],
  auditRetentionDays: DEFAULT_RETENTION_DAYS,
  version: 0,
};
type PolicyDocument = { _id: string; version?: number; updatedBy?: string; updatedAt?: Date } & Record<string, unknown>;

export interface PermissionRule {
  _id: string;
  organizationId: string;
  subjectType: SubjectType;
  subjectId: string;
  allow: Record<string, string[]>;
  deny: Record<string, string[]>;
  updatedBy: string;
  updatedAt: Date;
}

function assertTimezone(value: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
  } catch {
    throw new BadRequestException(`'${value}' isn’t a time zone. Use a name like Asia/Kolkata.`);
  }
}

/** Only the lists that restrict something, as plain objects. */
function lists(input: object | undefined, kind: 'allow' | 'deny'): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const type of RESOURCE_TYPES) {
    const value = (input as Record<string, unknown> | undefined)?.[type];
    // An empty allow list means "nothing"; an empty deny list means nothing is denied.
    if (Array.isArray(value) && (kind === 'allow' || value.length)) result[type] = value.map(String);
  }
  return result;
}

@Injectable()
export class GovernancePolicyService {
  constructor(
    @InjectConnection() private connection: Connection,
    private audit: AuditTrailService,
  ) {}

  private policies() {
    return this.connection.collection<PolicyDocument>(POLICIES);
  }

  private rules() {
    return this.connection.collection<PermissionRule>(RULES);
  }

  async getPolicy(organizationId: string) {
    const stored = await this.policies().findOne({ _id: organizationId });
    const { _id: _ignored, ...values } = stored ?? ({ _id: organizationId } as PolicyDocument);
    return { ...POLICY_DEFAULTS, ...values };
  }

  async updatePolicy(organizationId: string, actorUserId: string, patch: UpdatePolicyDto) {
    if (patch.budgetTimezone) assertTimezone(patch.budgetTimezone);
    if (patch.businessHours) assertTimezone(patch.businessHours.timezone);
    // Plain objects: the driver and the audit trail mustn't see class instances.
    const changes = Object.fromEntries(
      Object.entries(JSON.parse(JSON.stringify(patch)) as Record<string, unknown>).filter(([, v]) => v !== undefined),
    );
    // "required" switches can't be cleared by sending null.
    for (const key of ['enabled', 'autonomyLevel', 'businessHours', 'dataAccessRules', 'approvalRules', 'auditRetentionDays', 'budgetTimezone']) {
      if (changes[key] === null) delete changes[key];
    }
    if (!Object.keys(changes).length) throw new BadRequestException('Nothing to change.');
    const before = await this.getPolicy(organizationId);
    const changed = Object.keys(changes);
    await this.audit.append(organizationId, 'policy_changed', {
      actorUserId,
      outcome: 'applied',
      details: {
        fields: changed.join(','),
        before: JSON.stringify(Object.fromEntries(changed.map((k) => [k, (before as Record<string, unknown>)[k]]))),
        after: JSON.stringify(changes),
      },
    });
    await this.policies().updateOne(
      { _id: organizationId },
      { $set: { ...changes, updatedBy: actorUserId, updatedAt: new Date() }, $inc: { version: 1 } as Record<string, number> as never },
      { upsert: true },
    );
    return this.getPolicy(organizationId);
  }

  // --- permission rules ---

  async listRules(organizationId: string): Promise<Omit<PermissionRule, '_id'>[]> {
    const rows = await this.rules().find({ organizationId }, { projection: { _id: 0 } }).sort({ subjectType: 1, subjectId: 1 }).toArray();
    return rows as unknown as Omit<PermissionRule, '_id'>[];
  }

  private async assertSubject(organizationId: string, subjectType: string, subjectId: string): Promise<void> {
    if (!(SUBJECT_TYPES as readonly string[]).includes(subjectType)) throw new BadRequestException('Unknown kind of rule.');
    if (subjectType === 'organization' && subjectId !== organizationId) {
      throw new NotFoundException('That organization wasn’t found.');
    }
    if (subjectType === 'role' && !(GOVERNED_ROLES as readonly string[]).includes(subjectId)) {
      throw new BadRequestException('Unknown role.');
    }
    if (subjectType === 'agent' && !/^(specialist:)?[A-Za-z0-9_-]{1,80}$/.test(subjectId)) {
      throw new BadRequestException('Unknown agent.');
    }
    if (subjectType === 'user') {
      const user = isValidObjectId(subjectId)
        ? await this.connection.collection('users').findOne({ _id: new Types.ObjectId(subjectId), organizationId }, { projection: { _id: 1 } })
        : null;
      // Another organization's user reads as unknown.
      if (!user) throw new NotFoundException('That person wasn’t found.');
    }
  }

  /** Sets one subject's rule. One with no restriction left is removed. */
  async putRule(organizationId: string, actorUserId: string, subjectType: string, subjectId: string, dto: PermissionRuleDto) {
    await this.assertSubject(organizationId, subjectType, subjectId);
    const allow = lists(dto.allow, 'allow');
    const deny = lists(dto.deny, 'deny');
    if (!Object.keys(allow).length && !Object.keys(deny).length) {
      await this.removeRule(organizationId, actorUserId, subjectType, subjectId);
      return { removed: true };
    }
    const id = `${organizationId}:${subjectType}:${subjectId}`;
    const before = await this.rules().findOne({ _id: id, organizationId });
    await this.audit.append(organizationId, 'permission_changed', {
      actorUserId,
      outcome: 'applied',
      category: subjectType,
      details: {
        subjectId,
        before: before ? JSON.stringify({ allow: before.allow, deny: before.deny }) : 'no rule',
        after: JSON.stringify({ allow, deny }),
      },
    });
    const rule = {
      organizationId, subjectType: subjectType as SubjectType, subjectId, allow, deny, updatedBy: actorUserId, updatedAt: new Date(),
    };
    await this.rules().updateOne({ _id: id }, { $set: rule }, { upsert: true });
    return rule;
  }

  async removeRule(organizationId: string, actorUserId: string, subjectType: string, subjectId: string) {
    await this.assertSubject(organizationId, subjectType, subjectId);
    const id = `${organizationId}:${subjectType}:${subjectId}`;
    const before = await this.rules().findOne({ _id: id, organizationId });
    if (!before) return { removed: false };
    await this.audit.append(organizationId, 'permission_changed', {
      actorUserId,
      outcome: 'removed',
      category: subjectType,
      details: { subjectId, before: JSON.stringify({ allow: before.allow, deny: before.deny }), after: 'no rule' },
    });
    await this.rules().deleteOne({ _id: id, organizationId });
    return { removed: true };
  }

  /** What the settings screens can choose from, for this organization only. */
  async catalog(organizationId: string) {
    const [roles, users] = await Promise.all([
      this.connection.collection('agent_roles').find({ organizationId }, { projection: { slug: 1, name: 1 } }).toArray(),
      this.connection
        .collection('users')
        .find({ organizationId, active: { $ne: false } }, { projection: { name: 1, email: 1, roles: 1 } })
        .limit(1000)
        .toArray(),
    ]);
    return {
      organizationId,
      tools: Object.entries(CATALOG.tools).map(([id, tool]) => ({ id, ...tool })),
      integrations: CATALOG.integrations,
      dataCategories: CATALOG.dataCategories,
      approvalCategories: CATALOG.approvalCategories,
      capabilities: CATALOG.capabilities,
      agents: [
        ...BUILT_IN_AGENTS.map((id) => ({ id, name: id === 'default' ? 'Default assistant' : id.replace(/_/g, ' ') })),
        ...roles.map((r) => ({ id: String(r.slug), name: String(r.name ?? r.slug) })),
        ...CATALOG.specialists.map((s) => ({ id: `specialist:${s.id}`, name: `${s.name} (specialist)` })),
      ],
      roles: GOVERNED_ROLES,
      users: users.map((u) => ({ id: String(u._id), name: String(u.name ?? u.email), email: String(u.email ?? ''), roles: u.roles })),
    };
  }
}
