import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { AGENT_BY_ID } from './agents';
import { BusinessRef } from './detectors';
import { IntelligenceAccessService } from './intelligence-access.service';
import { Insight, InsightDraft, InsightKind, InsightStatus, PRIORITY_RANK } from './insight.types';
import { AgentFindings } from './signals.service';

// Haive's findings, kept (collection ai_insights): one record per issue per
// business (its key), updated every time it is found again, and closed on its
// own when the condition is gone — that is how Haive "watches whether it gets
// resolved". A person can dismiss one; it stays dismissed until the situation
// changes materially (its fingerprint), then it comes back.

export const INSIGHTS = 'ai_insights';
// Resolved and dismissed insights are kept a while, for "recent intelligence" and the feedback.
const KEEP_CLOSED_DAYS = 60;

export interface ApplyResult {
  created: number;
  updated: number;
  resolved: number;
  reopened: number;
  // New or back again: what Haive may tell people about.
  fresh: Insight[];
  resolvedIds: string[];
  // Who the resolved ones were about, so they hear of it too.
  resolvedSubjects: string[];
  resolvedByKind: Partial<Record<InsightKind, number>>;
}

export interface InsightCounts {
  open: number;
  byPriority: Record<string, number>;
  byAgent: Record<string, number>;
  resolvedThisWeek: number;
}

type Doc = Record<string, any>;

export function toInsight(d: Doc): Insight {
  return {
    id: d._id.toString(),
    organizationId: d.organizationId,
    businessName: d.businessName ?? '',
    kind: d.kind,
    agent: d.agent,
    key: d.key,
    priority: d.priority,
    tone: d.tone,
    confidence: d.confidence,
    title: d.title,
    whyItMatters: d.whyItMatters,
    evidence: d.evidence ?? [],
    entity: d.entity,
    subjectUserId: d.subjectUserId,
    link: d.link,
    discussPrompt: d.discussPrompt,
    suggestedActions: d.suggestedActions ?? [],
    metrics: d.metrics,
    fingerprint: d.fingerprint,
    status: d.status,
    firstSeenAt: d.firstSeenAt,
    lastSeenAt: d.lastSeenAt,
    resolvedAt: d.resolvedAt,
    dismissedAt: d.dismissedAt,
    dismissedBy: d.dismissedBy,
    feedback: d.feedback,
  };
}

/** The fields a finding writes each time it is found. */
function drafted(d: InsightDraft): Doc {
  return {
    kind: d.kind,
    agent: d.agent,
    priority: d.priority,
    tone: d.tone,
    confidence: d.confidence,
    title: d.title,
    whyItMatters: d.whyItMatters,
    evidence: d.evidence,
    entity: d.entity,
    subjectUserId: d.subjectUserId,
    link: d.link,
    discussPrompt: d.discussPrompt,
    suggestedActions: d.suggestedActions,
    metrics: d.metrics,
    fingerprint: d.fingerprint,
  };
}

@Injectable()
export class InsightsService implements OnModuleInit {
  private readonly logger = new Logger(InsightsService.name);

  constructor(
    @InjectConnection() private connection: Connection,
    private access: IntelligenceAccessService,
  ) {}

  get collection() {
    return this.connection.collection(INSIGHTS);
  }

  async onModuleInit(): Promise<void> {
    const warn = (err: Error) => this.logger.warn(`${INSIGHTS} index: ${err.message}`);
    await this.collection.createIndex({ organizationId: 1, key: 1 }, { unique: true, name: 'one_per_issue' }).catch(warn);
    await this.collection.createIndex({ organizationId: 1, status: 1, kind: 1 }, { name: 'open_by_kind' }).catch(warn);
    await this.collection.createIndex({ organizationId: 1, subjectUserId: 1, status: 1 }, { name: 'per_person' }).catch(warn);
    await this.collection.createIndex(
      { closedAt: 1 },
      { expireAfterSeconds: KEEP_CLOSED_DAYS * 24 * 60 * 60, partialFilterExpression: { closedAt: { $type: 'date' } }, name: 'expire_closed' },
    ).catch(warn);
  }

  /**
   * Writes what the agents found in one business. Only the kinds of agents that
   * looked successfully are closed when not found again: an agent that failed to
   * read leaves its findings as they were.
   */
  async apply(business: BusinessRef, findings: AgentFindings[], now = new Date()): Promise<ApplyResult> {
    const result: ApplyResult = { created: 0, updated: 0, resolved: 0, reopened: 0, fresh: [], resolvedIds: [], resolvedSubjects: [], resolvedByKind: {} };
    const seen = new Set<string>();
    const covered = new Set<InsightKind>();
    for (const f of findings) {
      if (!f.ok) continue;
      for (const kind of AGENT_BY_ID.get(f.agent)?.finds ?? []) covered.add(kind);
      for (const draft of f.insights) {
        if (seen.has(draft.key)) continue;
        seen.add(draft.key);
        await this.upsert(business, draft, now, result);
      }
    }
    if (covered.size > 0) {
      const gone = await this.collection
        .find({ organizationId: business.id, status: 'open', kind: { $in: [...covered] }, key: { $nin: [...seen] } }, { projection: { _id: 1, kind: 1, subjectUserId: 1 } })
        .toArray();
      if (gone.length) {
        await this.collection.updateMany(
          { _id: { $in: gone.map((g) => g._id) }, status: 'open' },
          { $set: { status: 'resolved', resolvedAt: now, closedAt: now, resolution: 'Not found any more: the condition cleared.' } },
        );
        result.resolved = gone.length;
        result.resolvedIds = gone.map((g) => g._id.toString());
        result.resolvedSubjects = gone.map((g) => g.subjectUserId).filter(Boolean);
        for (const g of gone) result.resolvedByKind[g.kind as InsightKind] = (result.resolvedByKind[g.kind as InsightKind] ?? 0) + 1;
      }
    }
    return result;
  }

  private async upsert(business: BusinessRef, draft: InsightDraft, now: Date, result: ApplyResult): Promise<void> {
    const where = { organizationId: business.id, key: draft.key };
    const fields = { ...drafted(draft), businessName: business.name, lastSeenAt: now };
    const existing = await this.collection.findOne(where, { projection: { status: 1, fingerprint: 1 } });
    if (!existing) {
      try {
        const doc = { ...where, ...fields, status: 'open' as InsightStatus, firstSeenAt: now };
        const { insertedId } = await this.collection.insertOne(doc);
        result.created += 1;
        result.fresh.push(toInsight({ ...doc, _id: insertedId }));
        return;
      } catch (err) {
        // Another server found it at the same moment: theirs stands, this becomes an update.
        if ((err as { code?: number })?.code !== 11000) throw err;
      }
    }
    const status: InsightStatus | undefined = existing?.status;
    const changed = existing?.fingerprint !== draft.fingerprint;
    const reopen = status === 'resolved' || (status === 'dismissed' && changed);
    const update: Doc = { $set: { ...fields, ...(reopen ? { status: 'open', reopenedAt: now } : {}) } };
    if (reopen) update.$unset = { resolvedAt: '', closedAt: '', dismissedAt: '', dismissedBy: '', resolution: '' };
    const after = await this.collection.findOneAndUpdate(where, update, { returnDocument: 'after' });
    if (reopen) {
      result.reopened += 1;
      if (after) result.fresh.push(toInsight(after));
    } else {
      result.updated += 1;
    }
  }

  /** What the caller may see, most important first (open ones by default). */
  async list(caller: JwtPayload, options: { status?: InsightStatus | 'all'; limit?: number; organizationId?: string } = {}): Promise<Insight[]> {
    const viewer = await this.access.viewer(caller);
    const status = options.status ?? 'open';
    const filter: Doc = { ...viewer.filter, ...(status === 'all' ? {} : { status }) };
    if (options.organizationId && options.organizationId !== 'all') {
      if (!viewer.organizationIds.includes(options.organizationId)) return [];
      filter.organizationId = options.organizationId;
    }
    const sort: Record<string, 1 | -1> = status === 'open' ? { lastSeenAt: -1 } : { resolvedAt: -1, lastSeenAt: -1 };
    const docs = await this.collection.find(filter).sort(sort).limit(Math.min(options.limit ?? 100, 300)).toArray();
    const insights = docs.map(toInsight);
    if (status !== 'open') return insights;
    return insights.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.confidence - a.confidence || +new Date(b.firstSeenAt) - +new Date(a.firstSeenAt));
  }

  /** One insight, if the caller may see it. */
  async get(caller: JwtPayload, id: string): Promise<Insight> {
    if (!isValidObjectId(id)) throw new NotFoundException('Not found.');
    const viewer = await this.access.viewer(caller);
    const doc = await this.collection.findOne({ _id: new Types.ObjectId(id), ...viewer.filter });
    if (!doc) throw new NotFoundException('Not found.');
    return toInsight(doc);
  }

  /** Newly found and newly resolved, newest first: "recent intelligence". */
  async recent(caller: JwtPayload, days = 7, limit = 20, now = new Date()): Promise<Insight[]> {
    const viewer = await this.access.viewer(caller);
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const docs = await this.collection
      .find({ ...viewer.filter, $or: [{ firstSeenAt: { $gte: since } }, { resolvedAt: { $gte: since } }, { reopenedAt: { $gte: since } }] })
      .sort({ lastSeenAt: -1 })
      .limit(limit)
      .toArray();
    return docs.map(toInsight);
  }

  async counts(caller: JwtPayload, now = new Date()): Promise<InsightCounts> {
    const viewer = await this.access.viewer(caller);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const [open, resolvedThisWeek] = await Promise.all([
      this.collection.find({ ...viewer.filter, status: 'open' }, { projection: { priority: 1, agent: 1 } }).toArray(),
      this.collection.countDocuments({ ...viewer.filter, status: 'resolved', resolvedAt: { $gte: weekAgo } }),
    ]);
    const byPriority: Record<string, number> = {};
    const byAgent: Record<string, number> = {};
    for (const i of open) {
      byPriority[i.priority] = (byPriority[i.priority] ?? 0) + 1;
      byAgent[i.agent] = (byAgent[i.agent] ?? 0) + 1;
    }
    return { open: open.length, byPriority, byAgent, resolvedThisWeek };
  }

  async dismiss(caller: JwtPayload, id: string, now = new Date()): Promise<Insight> {
    const insight = await this.get(caller, id);
    await this.collection.updateOne({ _id: new Types.ObjectId(insight.id), status: 'open' }, { $set: { status: 'dismissed', dismissedAt: now, dismissedBy: caller.sub, closedAt: now } });
    return this.get(caller, id);
  }

  async restore(caller: JwtPayload, id: string): Promise<Insight> {
    const insight = await this.get(caller, id);
    await this.collection.updateOne({ _id: new Types.ObjectId(insight.id), status: 'dismissed' }, { $set: { status: 'open' }, $unset: { dismissedAt: '', dismissedBy: '', closedAt: '' } });
    return this.get(caller, id);
  }

  /** Was this useful? Kept on the insight (one answer per person), for tuning the detectors. */
  async feedback(caller: JwtPayload, id: string, useful: boolean, note: string | undefined, now = new Date()): Promise<Insight> {
    const insight = await this.get(caller, id);
    const _id = new Types.ObjectId(insight.id);
    await this.collection.updateOne({ _id }, { $pull: { feedback: { by: caller.sub } } } as never);
    await this.collection.updateOne({ _id }, { $push: { feedback: { useful, by: caller.sub, at: now, ...(note?.trim() ? { note: note.trim().slice(0, 500) } : {}) } } } as never);
    return this.get(caller, id);
  }

  /** Marks that an action was taken on it (shown on the card; the next look decides whether it is resolved). */
  async markActioned(organizationId: string, insightId: string, summary: string, now = new Date()): Promise<void> {
    if (!isValidObjectId(insightId)) return;
    await this.collection.updateOne({ _id: new Types.ObjectId(insightId), organizationId }, { $set: { lastAction: { summary, at: now } } });
  }

  /** The people who should hear that something changed in a business: whoever may see it. */
  async audience(organizationId: string, subjectUserIds: string[]): Promise<string[]> {
    const users = this.connection.collection('users');
    const org = isValidObjectId(organizationId) ? await this.connection.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) }, { projection: { parentOrganizationId: 1 } }) : null;
    const orgs = [organizationId, ...(org?.parentOrganizationId ? [String(org.parentOrganizationId)] : [])];
    const managers = await users
      .find({ organizationId: { $in: orgs }, active: { $ne: false }, roles: { $in: ['owner', 'admin', 'manager'] } }, { projection: { _id: 1, organizationId: 1, roles: 1 } })
      .toArray();
    // The parent business's people only matter if they are its owner (the Main Account owner sees every business).
    const ids = managers.filter((u) => u.organizationId === organizationId || (u.roles ?? []).includes('owner')).map((u) => u._id.toString());
    return [...new Set([...ids, ...subjectUserIds.filter(Boolean)])];
  }
}
