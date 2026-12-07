import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AgentId } from './insight.types';

// What every agent did, when, and how it went (collection ai_agent_runs): the
// "Active AI operations" on the Command Center and the history on Agent
// Workforce. One run per agent per business per look, and one per action run.

export const AGENT_RUNS = 'ai_agent_runs';
const KEEP_DAYS = 30;
// A run still "running" after this long died with its server: shown as failed.
const STUCK_MS = 10 * 60 * 1000;

export type RunTrigger = 'schedule' | 'event' | 'manual' | 'approval';
export type RunStatus = 'running' | 'succeeded' | 'failed';

export interface AgentRun {
  id: string;
  organizationId: string;
  businessName?: string;
  agent: AgentId;
  trigger: RunTrigger;
  status: RunStatus;
  summary: string;
  found?: number;
  created?: number;
  resolved?: number;
  error?: string;
  startedAt: Date;
  finishedAt?: Date;
  durationMs?: number;
}

export interface AgentStats {
  agent: AgentId;
  runs: number;
  failed: number;
  found: number;
  avgMs: number | null;
  lastRunAt: Date | null;
  lastStatus: RunStatus | null;
}

type Doc = Record<string, any>;

function toRun(d: Doc, now: Date): AgentRun {
  const stuck = d.status === 'running' && now.getTime() - new Date(d.startedAt).getTime() > STUCK_MS;
  return {
    id: d._id.toString(),
    organizationId: d.organizationId,
    businessName: d.businessName,
    agent: d.agent,
    trigger: d.trigger,
    status: stuck ? 'failed' : d.status,
    summary: stuck ? 'Stopped without finishing' : (d.summary ?? ''),
    found: d.found,
    created: d.created,
    resolved: d.resolved,
    error: d.error,
    startedAt: d.startedAt,
    finishedAt: d.finishedAt,
    durationMs: d.durationMs,
  };
}

@Injectable()
export class AgentRunsService implements OnModuleInit {
  private readonly logger = new Logger(AgentRunsService.name);

  constructor(@InjectConnection() private connection: Connection) {}

  private get runs() {
    return this.connection.collection(AGENT_RUNS);
  }

  async onModuleInit(): Promise<void> {
    const warn = (err: Error) => this.logger.warn(`${AGENT_RUNS} index: ${err.message}`);
    await this.runs.createIndex({ organizationId: 1, startedAt: -1 }, { name: 'per_business' }).catch(warn);
    await this.runs.createIndex({ startedAt: 1 }, { expireAfterSeconds: KEEP_DAYS * 24 * 60 * 60, name: 'expire' }).catch(warn);
  }

  async start(input: { organizationId: string; businessName?: string; agent: AgentId; trigger: RunTrigger; summary: string }, now = new Date()): Promise<Types.ObjectId> {
    const _id = new Types.ObjectId();
    await this.runs.insertOne({ _id, ...input, status: 'running', startedAt: now });
    return _id;
  }

  async finish(id: Types.ObjectId, result: { status: 'succeeded' | 'failed'; summary: string; found?: number; created?: number; resolved?: number; error?: string }, now = new Date()): Promise<void> {
    const run = await this.runs.findOne({ _id: id }, { projection: { startedAt: 1 } });
    await this.runs.updateOne(
      { _id: id },
      { $set: { ...result, finishedAt: now, durationMs: run ? now.getTime() - new Date(run.startedAt).getTime() : undefined } },
    );
  }

  /** The newest runs in these businesses (running ones first). */
  async recent(organizationIds: string[], limit = 30, now = new Date()): Promise<AgentRun[]> {
    const docs = await this.runs.find({ organizationId: { $in: organizationIds } }).sort({ startedAt: -1 }).limit(limit).toArray();
    const runs = docs.map((d) => toRun(d, now));
    return [...runs.filter((r) => r.status === 'running'), ...runs.filter((r) => r.status !== 'running')];
  }

  /** Each agent's work over the last days, for Agent Workforce. */
  async stats(organizationIds: string[], days = 7, now = new Date()): Promise<AgentStats[]> {
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const rows = await this.runs
      .aggregate<Doc>([
        { $match: { organizationId: { $in: organizationIds }, startedAt: { $gte: since } } },
        { $sort: { startedAt: -1 } },
        {
          $group: {
            _id: '$agent',
            runs: { $sum: 1 },
            failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
            found: { $sum: { $ifNull: ['$found', 0] } },
            avgMs: { $avg: '$durationMs' },
            lastRunAt: { $first: '$startedAt' },
            lastStatus: { $first: '$status' },
          },
        },
      ])
      .toArray();
    return rows.map((r) => ({
      agent: r._id,
      runs: r.runs,
      failed: r.failed,
      found: r.found,
      avgMs: r.avgMs === null || r.avgMs === undefined ? null : Math.round(r.avgMs),
      lastRunAt: r.lastRunAt ?? null,
      lastStatus: r.lastStatus ?? null,
    }));
  }
}
