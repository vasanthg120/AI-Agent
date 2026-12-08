import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SOURCE_ADAPTERS, SourceConnection, TaskSourceAdapter } from './adapters/task-source-adapter';
import { UNSUPPORTED_SOURCES } from './adapters/unsupported-sources';
import { AutomationConfigService } from './automation-config.service';
import { WorkSyncRun, WorkSyncRunDocument } from './schemas/work-sync.schema';
import { sourceEnabled } from './task-types';

export interface IntegrationStatus {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  connection: SourceConnection;
  lastRun: { status: 'ok' | 'partial' | 'failed'; at: Date; trigger: string; error?: string } | null;
  /** True when the source is on, connected for this person, and its last run did not fail. */
  healthy: boolean;
}

export interface IntegrationOverview {
  sources: IntegrationStatus[];
  /** Platforms that cannot be read at all today, with the exact reason (never pretended to work). */
  unsupported: { id: string; label: string; reason: string }[];
}

/**
 * Which integrations feed one employee's To-Do, discovered from the adapter
 * registry: whether each is switched on for the organization, connected for
 * this person, and how its last synchronization went. Used to show
 * disconnected / failing integrations instead of an unexplained empty list.
 */
@Injectable()
export class IntegrationStatusService {
  private readonly logger = new Logger(IntegrationStatusService.name);

  constructor(
    @Inject(SOURCE_ADAPTERS) private adapters: TaskSourceAdapter[],
    @InjectModel(WorkSyncRun.name) private runs: Model<WorkSyncRunDocument>,
    private config: AutomationConfigService,
  ) {}

  async forUser(organizationId: string, userId: string): Promise<IntegrationOverview> {
    const cfg = await this.config.get(organizationId);
    const recent = await this.runs
      .find({ organizationId, adapterId: { $in: this.adapters.map((a) => a.id) }, $or: [{ userId }, { userId: { $exists: false } }, { userId: null }] })
      .sort({ startedAt: -1 })
      .limit(200)
      .exec();
    const sources: IntegrationStatus[] = [];
    for (const a of this.adapters) {
      const enabled = cfg.enabled && sourceEnabled(cfg, a.id);
      let connection: SourceConnection;
      try {
        connection = await a.connection(organizationId, userId);
      } catch (err) {
        // A broken discovery check is itself shown, never hidden.
        this.logger.warn(`Connection check "${a.id}" failed for ${userId}: ${(err as Error).message}`);
        connection = { state: 'error', detail: 'Could not check this integration.' };
      }
      const last = recent.find((r) => r.adapterId === a.id);
      const lastRun = last ? { status: last.status, at: last.finishedAt, trigger: last.trigger, error: last.error } : null;
      sources.push({
        id: a.id,
        label: a.label,
        description: a.description,
        enabled,
        connection,
        lastRun,
        healthy: enabled && connection.state === 'connected' && lastRun?.status !== 'failed',
      });
    }
    return { sources, unsupported: UNSUPPORTED_SOURCES };
  }

  /** Short plain-language problems for the manager view ("Gmail needs to be reconnected", "CRM sync failed"). */
  async issuesFor(organizationId: string, userId: string): Promise<string[]> {
    const { sources } = await this.forUser(organizationId, userId);
    const out: string[] = [];
    for (const s of sources) {
      if (!s.enabled) continue;
      if (s.connection.state === 'needs_reauth' || s.connection.state === 'error') out.push(s.connection.detail ?? `${s.label}: ${s.connection.state.replace('_', ' ')}`);
      else if (s.lastRun?.status === 'failed') out.push(`${s.label}: last synchronization failed.`);
    }
    return out;
  }
}
