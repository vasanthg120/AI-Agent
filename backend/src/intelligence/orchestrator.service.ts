import { ForbiddenException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { Connection } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { AGENT_BY_ID, EVENT_AGENTS, SCANNING_AGENTS } from './agents';
import { ActionsService } from './actions.service';
import { AgentRunsService, RunTrigger } from './agent-runs.service';
import { BusinessRef } from './detectors';
import { IntelligenceEventsService, MAX_ATTEMPTS } from './events/intelligence-events.service';
import { IntelligenceAccessService } from './intelligence-access.service';
import { IntelligenceNotifierService } from './intelligence-notifier.service';
import { InsightsService } from './insights.service';
import { AgentId, InsightKind } from './insight.types';
import { SignalsService } from './signals.service';

// The orchestrator of Haive's background intelligence: receive → decide who
// looks → look → keep one finding per issue → prepare actions → tell people →
// watch for the issue to clear.
//
//  - Events (ai_events) are picked up within seconds of being published, and
//    on a one-minute tick as a safety net. The events of one business in a
//    batch become one look by the agents they concern.
//  - Every 30 minutes every business is looked at by every agent, for what no
//    single event shows (a deal going quiet is the absence of events).
//  - A business is looked at by one server at a time (a lease in ai_scan_locks).
//  - No AI anywhere in here: the detectors count. The AI is used when a person
//    opens a finding.
// Kill switch: INTELLIGENCE_ENABLED=false (on by default).

const LOCKS = 'ai_scan_locks';
const LEASE_MS = 5 * 60 * 1000;
const EVENT_BATCH = 100;
// Important findings get their actions prepared for approval at once.
const PREPARE_FOR: ReadonlySet<string> = new Set(['critical', 'high']);
const MAX_PREPARED_PER_INSIGHT = 3;

export interface ScanOutcome {
  businessId: string;
  ran: boolean;
  ok: boolean;
  created: number;
  resolved: number;
  reopened: number;
  prepared: number;
}

const KIND_AGENT = new Map<InsightKind, AgentId>();
for (const id of SCANNING_AGENTS) for (const kind of AGENT_BY_ID.get(id)!.finds) KIND_AGENT.set(kind, id);

@Injectable()
export class IntelligenceOrchestratorService implements OnModuleInit {
  private readonly logger = new Logger(IntelligenceOrchestratorService.name);
  private processing = false;
  private scheduled = false;
  private kickTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectConnection() private connection: Connection,
    private config: ConfigService,
    private signals: SignalsService,
    private insights: InsightsService,
    private actions: ActionsService,
    private runs: AgentRunsService,
    private notifier: IntelligenceNotifierService,
    private events: IntelligenceEventsService,
    private access: IntelligenceAccessService,
  ) {}

  get enabled(): boolean {
    return String(this.config.get('INTELLIGENCE_ENABLED') ?? 'true').toLowerCase() !== 'false';
  }

  onModuleInit(): void {
    this.events.onPublished(() => this.kick());
  }

  /** Soon after an event (a few seconds, so a burst of events becomes one look). */
  kick(delayMs = 3000): void {
    if (!this.enabled || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.processEvents().catch((err: Error) => this.logger.error(`Intelligence events failed: ${err.message}`));
    }, delayMs);
    this.kickTimer.unref?.();
  }

  @Cron('* * * * *')
  @ReportsJobFailures('intelligence_events')
  async eventTick(): Promise<void> {
    if (!this.enabled) return;
    await this.processEvents().catch((err: Error) => this.logger.error(`Intelligence events failed: ${err.message}`));
  }

  @Cron('*/30 * * * *')
  @ReportsJobFailures('intelligence_scan')
  async scheduledScan(): Promise<void> {
    if (!this.enabled || this.scheduled) return;
    this.scheduled = true;
    try {
      const outcomes = await this.scanAll('schedule');
      const found = outcomes.reduce((s, o) => s + o.created + o.reopened, 0);
      if (found) this.logger.log(`Haive's agents found ${found} new issue(s) across ${outcomes.length} business(es)`);
    } catch (err) {
      this.logger.error(`Scheduled intelligence scan failed: ${(err as Error).message}`);
    } finally {
      this.scheduled = false;
    }
  }

  /** Every business, every agent (or only some businesses, for the tests and "look now"). */
  async scanAll(trigger: RunTrigger, now = new Date(), organizationIds?: string[]): Promise<ScanOutcome[]> {
    const businesses = await this.signals.businesses(organizationIds);
    const out: ScanOutcome[] = [];
    // One business at a time: the reads are light, and this keeps the database calm.
    for (const b of businesses) out.push(await this.scanBusiness(b, SCANNING_AGENTS, trigger, now));
    return out;
  }

  private async lease(businessId: string, now: Date): Promise<boolean> {
    try {
      await this.connection.collection(LOCKS).updateOne({ _id: businessId as never, until: { $lt: now } }, { $set: { until: new Date(now.getTime() + LEASE_MS) } }, { upsert: true });
      return true;
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) return false;
      throw err;
    }
  }

  private async release(businessId: string): Promise<void> {
    await this.connection
      .collection(LOCKS)
      .updateOne({ _id: businessId as never }, { $set: { until: new Date(0) } })
      .catch(() => undefined);
  }

  /** One look at one business by some agents. `ran` is false when another server is already looking. */
  async scanBusiness(business: BusinessRef, agents: AgentId[], trigger: RunTrigger, now = new Date()): Promise<ScanOutcome> {
    const outcome: ScanOutcome = { businessId: business.id, ran: false, ok: false, created: 0, resolved: 0, reopened: 0, prepared: 0 };
    if (!(await this.lease(business.id, now))) return outcome;
    outcome.ran = true;
    const runIds = new Map<AgentId, Awaited<ReturnType<AgentRunsService['start']>>>();
    try {
      for (const agent of agents) {
        runIds.set(agent, await this.runs.start({ organizationId: business.id, businessName: business.name, agent, trigger, summary: 'Looking…' }, now));
      }
      void this.notifier.changed({ organizationId: business.id, reason: 'run', status: 'running' });

      const findings = await this.signals.findings(business, agents, now);
      const applied = await this.insights.apply(business, findings, now);
      outcome.ok = findings.some((f) => f.ok);
      outcome.created = applied.created;
      outcome.resolved = applied.resolved;
      outcome.reopened = applied.reopened;

      const freshByAgent = new Map<AgentId, number>();
      for (const i of applied.fresh) freshByAgent.set(i.agent, (freshByAgent.get(i.agent) ?? 0) + 1);
      const resolvedByAgent = new Map<AgentId, number>();
      for (const [kind, n] of Object.entries(applied.resolvedByKind)) {
        const agent = KIND_AGENT.get(kind as InsightKind);
        if (agent) resolvedByAgent.set(agent, (resolvedByAgent.get(agent) ?? 0) + (n ?? 0));
      }
      const finished = new Date();
      for (const f of findings) {
        const runId = runIds.get(f.agent);
        if (!runId) continue;
        runIds.delete(f.agent);
        const created = freshByAgent.get(f.agent) ?? 0;
        const resolved = resolvedByAgent.get(f.agent) ?? 0;
        await this.runs.finish(
          runId,
          f.ok
            ? {
                status: 'succeeded',
                summary: `Read ${f.read || 'the records'}: ${f.insights.length ? `${f.insights.length} issue${f.insights.length === 1 ? '' : 's'} open` : 'nothing needs attention'}${
                  created ? `, ${created} new` : ''
                }${resolved ? `, ${resolved} cleared` : ''}.`,
                found: f.insights.length,
                created,
                resolved,
              }
            : { status: 'failed', summary: 'Couldn’t read the records this time; earlier findings kept.', error: f.error },
          finished,
        );
      }

      await this.actions.expireForInsights(business.id, applied.resolvedIds, finished);
      for (const insight of applied.fresh.filter((i) => PREPARE_FOR.has(i.priority))) {
        for (let i = 0; i < Math.min(insight.suggestedActions.length, MAX_PREPARED_PER_INSIGHT); i++) {
          await this.actions
            .proposeFromInsight(insight, i, undefined, finished)
            .then(() => (outcome.prepared += 1))
            .catch((err: Error) => this.logger.warn(`Action not prepared for ${insight.key}: ${err.message}`));
        }
      }
      const subjects = [...applied.fresh.map((i) => i.subjectUserId ?? ''), ...applied.resolvedSubjects].filter(Boolean);
      void this.notifier.changed({ organizationId: business.id, reason: 'scan', status: outcome.ok ? 'succeeded' : 'failed' }, subjects);
      return outcome;
    } catch (err) {
      // Whatever broke, no run is left looking as if it were still going.
      for (const runId of runIds.values()) {
        await this.runs.finish(runId, { status: 'failed', summary: 'Stopped by an error; earlier findings kept.', error: (err as Error).message }).catch(() => undefined);
      }
      throw err;
    } finally {
      await this.release(business.id);
    }
  }

  /** Picks up waiting events, groups them by business, and looks once per business. */
  async processEvents(now = new Date()): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    try {
      const col = this.events.collection;
      const claimed: Record<string, any>[] = [];
      for (let i = 0; i < EVENT_BATCH; i++) {
        const doc = await col.findOneAndUpdate(
          { $or: [{ status: 'pending', availableAt: { $lte: now } }, { status: 'processing', lockedUntil: { $lt: now } }] },
          { $set: { status: 'processing', lockedUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
          { sort: { availableAt: 1 }, returnDocument: 'after' },
        );
        if (!doc) break;
        claimed.push(doc);
      }
      const byBusiness = new Map<string, Record<string, any>[]>();
      for (const e of claimed) byBusiness.set(e.organizationId, [...(byBusiness.get(e.organizationId) ?? []), e]);

      for (const [organizationId, events] of byBusiness) {
        const ids = events.map((e) => e._id);
        const agents = [...new Set(events.flatMap((e) => EVENT_AGENTS[e.type] ?? []))] as AgentId[];
        const trigger: RunTrigger = events.some((e) => e.type === 'manual.scan') ? 'manual' : 'event';
        try {
          const business = await this.signals.business(organizationId);
          if (!business || agents.length === 0) {
            await col.updateMany({ _id: { $in: ids } }, { $set: { status: 'processed', processedAt: new Date(), note: business ? 'No agent concerned' : 'Business not found' } });
            continue;
          }
          const outcome = await this.scanBusiness(business, agents, trigger, new Date());
          if (!outcome.ran) {
            // Another server is looking at this business right now: try again shortly, without counting an attempt.
            await col.updateMany({ _id: { $in: ids } }, { $set: { status: 'pending', availableAt: new Date(Date.now() + 30_000) }, $inc: { attempts: -1 } });
            continue;
          }
          if (!outcome.ok) throw new Error('No agent could read the records');
          await col.updateMany({ _id: { $in: ids } }, { $set: { status: 'processed', processedAt: new Date() }, $unset: { lockedUntil: '' } });
        } catch (err) {
          const message = (err as Error).message;
          this.logger.warn(`Intelligence events for ${organizationId} failed: ${message}`);
          for (const e of events) {
            const dead = (e.attempts ?? 1) >= MAX_ATTEMPTS;
            await col.updateOne(
              { _id: e._id },
              dead
                ? { $set: { status: 'dead', lastError: message, deadAt: new Date() }, $unset: { lockedUntil: '' } }
                : { $set: { status: 'pending', lastError: message, availableAt: new Date(Date.now() + 2 ** (e.attempts ?? 1) * 60_000) }, $unset: { lockedUntil: '' } },
            );
          }
        }
      }
      return claimed.length;
    } finally {
      this.processing = false;
    }
  }

  /** "Look now": every business the caller sees whole, as soon as possible. */
  async requestScan(caller: JwtPayload, now = new Date()): Promise<{ queued: number }> {
    const viewer = await this.access.viewer(caller);
    if (!viewer.wholeBusiness) throw new ForbiddenException('Only an owner or admin can ask Haive to look at the whole business now.');
    let queued = 0;
    const minute = now.toISOString().slice(0, 16);
    for (const organizationId of viewer.organizationIds) {
      if (await this.events.publish({ organizationId, type: 'manual.scan', userId: caller.sub, idempotencyKey: `manual:${organizationId}:${minute}` }, now)) queued += 1;
    }
    return { queued };
  }

  /** The event inbox's state, for Agent Workforce (how much is waiting, what failed for good). */
  async eventHealth(organizationIds: string[]): Promise<{ pending: number; dead: number; processedToday: number; lastProcessedAt: Date | null }> {
    const col = this.events.collection;
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [pending, dead, processedToday, last] = await Promise.all([
      col.countDocuments({ organizationId: { $in: organizationIds }, status: { $in: ['pending', 'processing'] } }),
      col.countDocuments({ organizationId: { $in: organizationIds }, status: 'dead' }),
      col.countDocuments({ organizationId: { $in: organizationIds }, status: 'processed', processedAt: { $gte: dayAgo } }),
      col.findOne({ organizationId: { $in: organizationIds }, status: 'processed' }, { sort: { processedAt: -1 }, projection: { processedAt: 1 } }),
    ]);
    return { pending, dead, processedToday, lastProcessedAt: last?.processedAt ?? null };
  }
}
