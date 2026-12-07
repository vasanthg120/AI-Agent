import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { createHash } from 'crypto';
import { Connection, Types, isValidObjectId } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { DealInsightService } from '../deal-insight/deal-insight.service';
import { TeamActivityService } from '../team-activity/team-activity.service';
import { ActionLevel, policyOf, refusal } from './action-policy';
import { AgentRunsService } from './agent-runs.service';
import { IntelligenceAccessService } from './intelligence-access.service';
import { IntelligenceNotifierService } from './intelligence-notifier.service';
import { InsightsService } from './insights.service';
import { ActionKind, AgentId, Insight } from './insight.types';

// The Action Center (collection ai_actions): what Haive has prepared, waiting
// for a person's yes, and everything it then did.
//
// An action is prepared with its exact values (which deal, what title, which
// day) and runs only when someone who may do it approves it, with those values.
// It runs through the app's own services (Team Activity's tasks, the deal
// panel's actions), which check that person's permission again at that moment,
// so approving never lets anyone do more than they could do by hand. Every step
// is recorded on the action and in the audit log.

export const ACTIONS = 'ai_actions';

export type ActionStatus = 'proposed' | 'executing' | 'done' | 'failed' | 'rejected' | 'expired';

export interface AiAction {
  id: string;
  organizationId: string;
  businessName: string;
  kind: ActionKind;
  level: ActionLevel;
  title: string;
  detail?: string;
  params: Record<string, unknown>;
  status: ActionStatus;
  insightId?: string;
  insightTitle?: string;
  proposedBy: { agent: AgentId; userId?: string };
  createdAt: Date;
  decidedBy?: string;
  decidedByName?: string;
  decidedAt?: Date;
  result?: { summary: string; link?: string };
  error?: string;
  audit: { at: Date; event: string; by?: string; note?: string }[];
}

type Doc = Record<string, any>;

const MANAGERS_ONLY: ActionKind[] = ['give_task'];

function toAction(d: Doc): AiAction {
  return {
    id: d._id.toString(),
    organizationId: d.organizationId,
    businessName: d.businessName ?? '',
    kind: d.kind,
    level: d.level,
    title: d.title,
    detail: d.detail,
    params: d.params ?? {},
    status: d.status,
    insightId: d.insightId,
    insightTitle: d.insightTitle,
    proposedBy: d.proposedBy ?? { agent: 'action' },
    createdAt: d.createdAt,
    decidedBy: d.decidedBy,
    decidedByName: d.decidedByName,
    decidedAt: d.decidedAt,
    result: d.result,
    error: d.error,
    audit: d.audit ?? [],
  };
}

const stableHash = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 12);

/** The values an action runs with, cleaned: only what its kind uses, as strings. */
export function cleanParams(kind: ActionKind, params: Record<string, unknown>): Record<string, string> {
  const text = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
  const out: Record<string, string> = {};
  const set = (key: string, value: string) => value && (out[key] = value);
  set('title', text(params.title));
  set('dueDate', day(params.dueDate));
  if (kind === 'deal_follow_up_task') set('dealId', isValidObjectId(params.dealId as string) ? String(params.dealId) : '');
  if (kind === 'give_task') {
    set('assigneeId', isValidObjectId(params.assigneeId as string) ? String(params.assigneeId) : '');
    set('note', text(params.note, 1000));
  }
  return out;
}

@Injectable()
export class ActionsService implements OnModuleInit {
  private readonly logger = new Logger(ActionsService.name);

  constructor(
    @InjectConnection() private connection: Connection,
    private access: IntelligenceAccessService,
    private insights: InsightsService,
    private runs: AgentRunsService,
    private notifier: IntelligenceNotifierService,
    private audit: AuditService,
    private teamActivity: TeamActivityService,
    private dealInsight: DealInsightService,
  ) {}

  get collection() {
    return this.connection.collection(ACTIONS);
  }

  async onModuleInit(): Promise<void> {
    const warn = (err: Error) => this.logger.warn(`${ACTIONS} index: ${err.message}`);
    await this.collection.createIndex({ organizationId: 1, idempotencyKey: 1 }, { unique: true, name: 'once' }).catch(warn);
    await this.collection.createIndex({ organizationId: 1, status: 1, createdAt: -1 }, { name: 'by_status' }).catch(warn);
    await this.collection.createIndex({ insightId: 1, status: 1 }, { name: 'by_insight' }).catch(warn);
  }

  /** What the caller may see: actions on findings they may see, and the ones they prepared themselves. */
  private async visible(caller: JwtPayload): Promise<Doc> {
    const viewer = await this.access.viewer(caller);
    const ownOnly = viewer.filter.subjectUserId === caller.sub;
    const findings = ownOnly ? { ...viewer.filter, kind: { $nin: MANAGERS_ONLY } } : viewer.filter;
    return { $or: [findings, { 'proposedBy.userId': caller.sub }] };
  }

  /**
   * Prepares one of an insight's suggested actions (by its place in the list).
   * Called by the orchestrator for important findings (no person: "proposed by
   * the agent") and by a person who clicks "Prepare". The same action for the
   * same situation is prepared once; a rejected one is not prepared again until
   * the situation changes.
   */
  async proposeFromInsight(insight: Insight, index: number, caller?: JwtPayload, now = new Date()): Promise<AiAction> {
    const suggestion = insight.suggestedActions[index];
    if (!suggestion) throw new NotFoundException('That action isn’t offered for this finding.');
    const why = refusal(suggestion.kind);
    if (why) throw new ForbiddenException(why);
    const params = cleanParams(suggestion.kind, suggestion.params);
    if (!params.title) throw new BadRequestException('This action has nothing to do.');
    const idempotencyKey = `${insight.key}:${suggestion.kind}:${stableHash(params)}:${insight.fingerprint}`;
    const doc = {
      organizationId: insight.organizationId,
      businessName: insight.businessName,
      idempotencyKey,
      kind: suggestion.kind,
      level: policyOf(suggestion.kind)!.level,
      title: suggestion.label,
      detail: params.title,
      params,
      status: 'proposed' as ActionStatus,
      insightId: insight.id,
      insightTitle: insight.title,
      // Visibility follows the finding's (see visible()).
      subjectUserId: insight.subjectUserId,
      proposedBy: { agent: insight.agent, ...(caller ? { userId: caller.sub } : {}) },
      createdAt: now,
      audit: [{ at: now, event: caller ? 'Prepared on request' : `Prepared by the ${insight.agent} agent`, ...(caller ? { by: caller.sub } : {}) }],
    };
    try {
      const { insertedId } = await this.collection.insertOne(doc);
      void this.notifier.changed({ organizationId: insight.organizationId, reason: 'action', status: 'proposed' }, insight.subjectUserId ? [insight.subjectUserId] : []);
      return toAction({ ...doc, _id: insertedId });
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      const existing = await this.collection.findOne({ organizationId: insight.organizationId, idempotencyKey });
      return toAction(existing!);
    }
  }

  async list(caller: JwtPayload, options: { status?: ActionStatus | 'history' | 'all'; limit?: number } = {}): Promise<AiAction[]> {
    const status = options.status ?? 'proposed';
    const filter: Doc = { ...(await this.visible(caller)) };
    if (status === 'history') filter.status = { $in: ['done', 'failed', 'rejected', 'expired'] };
    else if (status !== 'all') filter.status = status;
    const docs = await this.collection
      .find(filter)
      .sort(status === 'proposed' ? { createdAt: -1 } : { decidedAt: -1, createdAt: -1 })
      .limit(Math.min(options.limit ?? 50, 200))
      .toArray();
    return docs.map(toAction);
  }

  async waitingCount(caller: JwtPayload): Promise<number> {
    return this.collection.countDocuments({ ...(await this.visible(caller)), status: 'proposed' });
  }

  private async load(caller: JwtPayload, id: string): Promise<Doc> {
    if (!isValidObjectId(id)) throw new NotFoundException('Action not found.');
    const doc = await this.collection.findOne({ _id: new Types.ObjectId(id), ...(await this.visible(caller)) });
    if (!doc) throw new NotFoundException('Action not found.');
    return doc;
  }

  private async nameOf(userId: string): Promise<string | undefined> {
    if (!isValidObjectId(userId)) return undefined;
    const u = await this.connection.collection('users').findOne({ _id: new Types.ObjectId(userId) }, { projection: { name: 1, email: 1 } });
    return u ? String(u.name || u.email) : undefined;
  }

  /**
   * Approves and runs one prepared action, exactly as prepared (a person may
   * change its title or day first). Claimed atomically: two clicks, or two
   * people, run it once.
   */
  async approve(caller: JwtPayload, id: string, changes: { title?: string; dueDate?: string } = {}, now = new Date()): Promise<AiAction> {
    const doc = await this.load(caller, id);
    if (doc.status !== 'proposed') throw new ConflictException(`This action was already ${doc.status === 'executing' ? 'started' : doc.status}.`);
    const why = refusal(doc.kind);
    if (why) throw new ForbiddenException(why);
    const params = cleanParams(doc.kind, { ...doc.params, ...(changes.title?.trim() ? { title: changes.title } : {}), ...(changes.dueDate ? { dueDate: changes.dueDate } : {}) });
    const decidedByName = await this.nameOf(caller.sub);
    const claimed = await this.collection.findOneAndUpdate(
      { _id: doc._id, status: 'proposed' },
      {
        $set: { status: 'executing', params, decidedBy: caller.sub, decidedByName, decidedAt: now },
        $push: { audit: { at: now, event: 'Approved', by: caller.sub } },
      } as never,
      { returnDocument: 'after' },
    );
    if (!claimed) throw new ConflictException('Someone else decided on this action a moment ago.');

    const runId = await this.runs.start({ organizationId: doc.organizationId, businessName: doc.businessName, agent: 'action', trigger: 'approval', summary: `Running: ${doc.title}` }, now);
    let status: ActionStatus = 'done';
    let result: AiAction['result'];
    let error: string | undefined;
    try {
      result = await this.execute(caller, claimed, params);
    } catch (err) {
      status = 'failed';
      error = err instanceof HttpException ? err.message : 'The action couldn’t be completed. Please try again.';
      if (!(err instanceof HttpException)) this.logger.error(`AI action ${doc.kind} ${id} failed: ${(err as Error).message}`);
    }
    const finished = new Date();
    await this.collection.updateOne(
      { _id: doc._id },
      {
        $set: { status, ...(result ? { result } : {}), ...(error ? { error } : {}), executedAt: finished },
        $push: { audit: { at: finished, event: status === 'done' ? 'Done' : 'Failed', note: result?.summary ?? error } },
      } as never,
    );
    await this.runs.finish(runId, { status: status === 'done' ? 'succeeded' : 'failed', summary: result?.summary ?? error ?? '', ...(error ? { error } : {}) }, finished);
    if (status === 'done' && doc.insightId) await this.insights.markActioned(doc.organizationId, doc.insightId, result!.summary, finished);
    void this.audit.log({
      userId: caller.loginUserId ?? caller.sub,
      organizationId: doc.organizationId,
      method: 'POST',
      route: '/intelligence/actions/:id/approve',
      statusCode: status === 'done' ? 200 : 500,
      durationMs: finished.getTime() - now.getTime(),
      action: `ai-action:${doc.kind}`,
      metadata: { actionId: id, insightId: doc.insightId, status, summary: result?.summary, error, params },
    });
    void this.notifier.changed({ organizationId: doc.organizationId, reason: 'action', status }, doc.subjectUserId ? [doc.subjectUserId] : []);
    return toAction((await this.collection.findOne({ _id: doc._id }))!);
  }

  private async execute(caller: JwtPayload, doc: Doc, params: Record<string, string>): Promise<{ summary: string; link?: string }> {
    switch (doc.kind as ActionKind) {
      case 'deal_follow_up_task': {
        if (!params.dealId) throw new BadRequestException('This action has no deal.');
        const done = await this.dealInsight.runAction(caller, params.dealId, { type: 'create_task', idempotencyKey: `ai-action:${doc._id.toString()}`, title: params.title, dueDate: params.dueDate });
        if (done.status === 'failed') throw new BadRequestException(done.error ?? 'The task couldn’t be created.');
        return { summary: done.summary, link: '/todo-eod' };
      }
      case 'give_task': {
        if (!params.assigneeId) throw new BadRequestException('This action has nobody to give the task to.');
        const task = await this.teamActivity.giveTask(caller, {
          organizationId: doc.organizationId,
          assigneeId: params.assigneeId,
          title: params.title,
          note: params.note,
          dueDate: params.dueDate,
          priority: 'normal',
        });
        return { summary: `Task given to ${task.personName}: ${params.title}`, link: '/employee-activity' };
      }
      case 'self_reminder': {
        const name = await this.nameOf(caller.sub);
        await this.connection.collection('customer_tasks').insertOne({
          organizationId: caller.organizationId,
          customerKeys: [],
          title: params.title,
          ...(params.dueDate ? { dueDate: new Date(`${params.dueDate}T09:00:00.000Z`) } : {}),
          assigneeId: caller.sub,
          assigneeName: name,
          status: 'open',
          priority: 'normal',
          source: 'haive',
          createdBy: caller.sub,
          createdByName: name,
          createdAt: new Date(),
        });
        return { summary: `Reminder set: ${params.title}`, link: '/todo-eod' };
      }
      default:
        throw new ForbiddenException('Haive doesn’t know how to do that.');
    }
  }

  async reject(caller: JwtPayload, id: string, note?: string, now = new Date()): Promise<AiAction> {
    const doc = await this.load(caller, id);
    const updated = await this.collection.findOneAndUpdate(
      { _id: doc._id, status: 'proposed' },
      {
        $set: { status: 'rejected', decidedBy: caller.sub, decidedByName: await this.nameOf(caller.sub), decidedAt: now },
        $push: { audit: { at: now, event: 'Not now', by: caller.sub, ...(note?.trim() ? { note: note.trim().slice(0, 300) } : {}) } },
      } as never,
      { returnDocument: 'after' },
    );
    if (!updated) throw new ConflictException(`This action was already ${doc.status}.`);
    void this.audit.log({
      userId: caller.loginUserId ?? caller.sub,
      organizationId: doc.organizationId,
      method: 'POST',
      route: '/intelligence/actions/:id/reject',
      statusCode: 200,
      durationMs: 0,
      action: `ai-action-rejected:${doc.kind}`,
      metadata: { actionId: id, insightId: doc.insightId },
    });
    void this.notifier.changed({ organizationId: doc.organizationId, reason: 'action', status: 'rejected' });
    return toAction(updated);
  }

  /** Prepared actions whose issue cleared before anyone approved them are no longer needed. */
  async expireForInsights(organizationId: string, insightIds: string[], now = new Date()): Promise<number> {
    if (insightIds.length === 0) return 0;
    const { modifiedCount } = await this.collection.updateMany(
      { organizationId, insightId: { $in: insightIds }, status: 'proposed' },
      { $set: { status: 'expired', decidedAt: now }, $push: { audit: { at: now, event: 'No longer needed: the issue cleared' } } } as never,
    );
    return modifiedCount;
  }
}
