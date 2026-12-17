import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { IntegrationsService } from '../integrations/integrations.service';
import {
  HUBSPOT_ACTIVITY_TYPES,
  HUBSPOT_API_BASE_URL,
  HUBSPOT_ASSOCIATIONS,
  HUBSPOT_MAX_PAGES_PER_OBJECT,
  HUBSPOT_MAX_PROPERTIES_PER_OBJECT,
  HUBSPOT_OBJECT_TYPES,
  HUBSPOT_PAGE_SIZE,
  HUBSPOT_PROVIDER,
} from './hubspot.constants';

interface HubspotPage {
  results?: Array<{ id: string; properties?: Record<string, unknown>; associations?: Record<string, { results?: Array<{ id: string; type?: string }> }>; archived?: boolean; updatedAt?: string }>;
  paging?: { next?: { after?: string } };
}

type SyncCounts = Record<string, number>;

// owners + deal/ticket pipelines + every object type + every activity type.
const TOTAL_STEPS = 1 + 2 + HUBSPOT_OBJECT_TYPES.length + HUBSPOT_ACTIVITY_TYPES.length;

/**
 * Supplementary HubSpot sync: what HaiVE's mirrored CRM model (deals, contacts,
 * companies — read by the existing python-agent HubSpot adapter) does not
 * carry: owners, pipelines and their stages, the portal's own property
 * definitions, tickets, activities (notes/calls/emails/meetings/tasks) and the
 * associations between records.
 *
 * Everything is discovered from HubSpot at run time — property names come from
 * the properties API, pipelines from the pipelines API — nothing about a
 * customer's portal is hard-coded. Data lands in HubSpot-only collections
 * (hubspot_records / hubspot_metadata / hubspot_sync_state, always keyed by
 * organizationId) and never touches the existing crm_* collections, so no other
 * CRM's data or behavior can be affected.
 */
@Injectable()
export class HubspotSyncService {
  private readonly logger = new Logger(HubspotSyncService.name);
  private readonly running = new Set<string>();

  constructor(
    private http: HttpService,
    private integrations: IntegrationsService,
    @InjectConnection() private connection: Connection,
  ) {}

  private get records() {
    return this.connection.collection('hubspot_records');
  }
  private get metadata() {
    return this.connection.collection('hubspot_metadata');
  }
  private get state() {
    return this.connection.collection('hubspot_sync_state');
  }

  // ---- HTTP -----------------------------------------------------------------------

  /** GET with the live (auto-refreshed) token. One retry on 429, honoring Retry-After. */
  private async get<T>(token: string, path: string, params?: Record<string, string | number | boolean>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await firstValueFrom(
          this.http.get<T>(`${HUBSPOT_API_BASE_URL}${path}`, { params, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: 30_000 }),
        );
        return data;
      } catch (err) {
        const res = (err as { response?: { status?: number; headers?: Record<string, string> } }).response;
        if (res?.status === 429 && attempt < 2) {
          const wait = Math.min(Number(res.headers?.['retry-after']) || 5, 30);
          await new Promise((resolve) => setTimeout(resolve, wait * 1000));
          continue;
        }
        throw err;
      }
    }
  }

  /** A scope the customer's app was not granted is skipped, not fatal. */
  private isMissingScope(err: unknown): boolean {
    const status = (err as { response?: { status?: number } }).response?.status;
    return status === 403 || status === 404;
  }

  // ---- discovery ------------------------------------------------------------------

  async discoverOwners(token: string): Promise<Array<Record<string, unknown>>> {
    const owners: Array<Record<string, unknown>> = [];
    let after: string | undefined;
    for (let page = 0; page < HUBSPOT_MAX_PAGES_PER_OBJECT; page++) {
      const body = await this.get<{ results?: Array<Record<string, unknown>>; paging?: HubspotPage['paging'] }>(token, '/crm/v3/owners', {
        limit: HUBSPOT_PAGE_SIZE,
        archived: false,
        ...(after ? { after } : {}),
      });
      owners.push(...(body.results ?? []));
      after = body.paging?.next?.after;
      if (!after) break;
    }
    return owners;
  }

  async discoverPipelines(token: string, objectType: 'deals' | 'tickets'): Promise<Array<Record<string, unknown>>> {
    const body = await this.get<{ results?: Array<Record<string, unknown>> }>(token, `/crm/v3/pipelines/${objectType}`);
    return body.results ?? [];
  }

  /** Every property HubSpot defines for an object type in THIS portal, custom ones included. */
  async discoverProperties(token: string, objectType: string): Promise<Array<{ name: string; label?: string; type?: string; fieldType?: string; hubspotDefined?: boolean }>> {
    const body = await this.get<{ results?: Array<{ name: string; label?: string; type?: string; fieldType?: string; hubspotDefined?: boolean; archived?: boolean }> }>(
      token,
      `/crm/v3/properties/${objectType}`,
      { archived: false },
    );
    return (body.results ?? []).filter((p) => !p.archived);
  }

  // ---- sync -----------------------------------------------------------------------

  async getState(organizationId: string): Promise<Record<string, unknown> | null> {
    return (await this.state.findOne({ organizationId }, { projection: { _id: 0 } })) as Record<string, unknown> | null;
  }

  /** What HubSpot-specific data has been synced (counts per kind) — for the manage view and AI tools. */
  async getSummary(organizationId: string) {
    const rows = await this.records.aggregate([{ $match: { organizationId } }, { $group: { _id: '$objectType', count: { $sum: 1 } } }]).toArray();
    const meta = await this.metadata.find({ organizationId }, { projection: { _id: 0, organizationId: 0 } }).toArray();
    return {
      records: Object.fromEntries(rows.map((r) => [String(r._id), r.count as number])),
      metadata: meta.map((m) => ({ kind: m.kind as string, count: Array.isArray(m.data) ? m.data.length : 0, syncedAt: m.syncedAt as Date })),
    };
  }

  /** Reads records of one type (contacts/companies/deals/tickets or an activity type) from the synced copy. */
  async listRecords(organizationId: string, objectType: string, limit = 50, after?: string): Promise<Record<string, unknown>[]> {
    const filter: Record<string, unknown> = { organizationId, objectType };
    if (after) filter.hubspotId = { $gt: after };
    return (await this.records
      .find(filter, { projection: { _id: 0, organizationId: 0 } })
      .sort({ hubspotId: 1 })
      .limit(Math.min(Math.max(limit, 1), 200))
      .toArray()) as Record<string, unknown>[];
  }

  async getMetadata(organizationId: string, kind: string): Promise<Record<string, unknown> | null> {
    const row = await this.metadata.findOne({ organizationId, kind }, { projection: { _id: 0, organizationId: 0 } });
    return (row as Record<string, unknown> | null) ?? null;
  }

  /** Runs one full supplementary sync for the organization. Never throws to the
   * caller for a per-object failure — each object type is recorded with its own
   * outcome so one missing scope does not hide everything else. */
  async syncOrganization(organizationId: string): Promise<{ status: 'success' | 'partial' | 'error'; counts: SyncCounts; errors: Record<string, string> }> {
    if (this.running.has(organizationId)) throw new BadRequestException('A HubSpot sync is already running.');
    this.running.add(organizationId);
    const startedAt = new Date();
    const counts: SyncCounts = {};
    const errors: Record<string, string> = {};
    await this.state.updateOne({ organizationId }, { $set: { organizationId, status: 'running', startedAt } }, { upsert: true });

    try {
      const auth = await this.integrations.resolveAuth(organizationId, HUBSPOT_PROVIDER);
      const token = auth?.credentials.accessToken ?? auth?.credentials.bearerToken;
      if (!auth || !token) throw new BadRequestException('HubSpot is not connected, or its access needs to be reauthorized.');

      await this.step('owners', errors, async () => {
        const owners = await this.discoverOwners(token);
        await this.saveMetadata(organizationId, 'owners', owners);
        counts.owners = owners.length;
      });
      for (const objectType of ['deals', 'tickets'] as const) {
        await this.step(`pipelines:${objectType}`, errors, async () => {
          const pipelines = await this.discoverPipelines(token, objectType);
          await this.saveMetadata(organizationId, `pipelines:${objectType}`, pipelines);
          counts[`pipelines_${objectType}`] = pipelines.length;
        });
      }

      for (const objectType of HUBSPOT_OBJECT_TYPES) {
        await this.step(objectType, errors, async () => {
          const properties = await this.discoverProperties(token, objectType);
          await this.saveMetadata(organizationId, `properties:${objectType}`, properties);
          const names = properties.map((p) => p.name).slice(0, HUBSPOT_MAX_PROPERTIES_PER_OBJECT);
          counts[objectType] = await this.syncObjects(organizationId, token, objectType, objectType, names, HUBSPOT_ASSOCIATIONS[objectType]);
        });
      }
      for (const activityType of HUBSPOT_ACTIVITY_TYPES) {
        await this.step(activityType, errors, async () => {
          const properties = await this.discoverProperties(token, activityType);
          const names = properties.map((p) => p.name).slice(0, HUBSPOT_MAX_PROPERTIES_PER_OBJECT);
          counts[activityType] = await this.syncObjects(organizationId, token, activityType, activityType, names, ['contacts', 'companies', 'deals']);
        });
      }

      const failed = Object.keys(errors).length;
      const status = failed === 0 ? 'success' : failed >= TOTAL_STEPS ? 'error' : 'partial';
      await this.state.updateOne(
        { organizationId },
        { $set: { status, finishedAt: new Date(), lastSyncAt: new Date(), counts, errors, ...(status !== 'error' ? { lastSuccessAt: new Date() } : {}) } },
      );
      return { status, counts, errors };
    } catch (err) {
      const message = this.describe(err);
      await this.state.updateOne({ organizationId }, { $set: { status: 'error', finishedAt: new Date(), lastSyncAt: new Date(), counts, errors: { ...errors, sync: message } } });
      this.logger.warn(`HubSpot sync failed for org ${organizationId}: ${message}`);
      return { status: 'error', counts, errors: { ...errors, sync: message } };
    } finally {
      this.running.delete(organizationId);
    }
  }

  private async step(name: string, errors: Record<string, string>, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      if (this.isMissingScope(err)) errors[name] = 'Not available — your HubSpot app was not granted access to this data.';
      else errors[name] = this.describe(err);
    }
  }

  private describe(err: unknown): string {
    const res = (err as { response?: { status?: number; data?: { message?: string } } }).response;
    if (res?.status === 401) return 'HubSpot rejected the saved access — reconnect HubSpot.';
    if (res?.status === 429) return 'HubSpot is rate limiting requests — try again shortly.';
    return res?.data?.message ?? (err as Error).message ?? 'Unknown error';
  }

  private async saveMetadata(organizationId: string, kind: string, data: unknown[]): Promise<void> {
    await this.metadata.updateOne({ organizationId, kind }, { $set: { organizationId, kind, data, syncedAt: new Date() } }, { upsert: true });
  }

  private async syncObjects(
    organizationId: string,
    token: string,
    objectType: string,
    storeAs: string,
    properties: string[],
    associations: string[],
  ): Promise<number> {
    let after: string | undefined;
    let total = 0;
    for (let page = 0; page < HUBSPOT_MAX_PAGES_PER_OBJECT; page++) {
      const body = await this.get<HubspotPage>(token, `/crm/v3/objects/${objectType}`, {
        limit: HUBSPOT_PAGE_SIZE,
        archived: false,
        ...(properties.length ? { properties: properties.join(',') } : {}),
        ...(associations.length ? { associations: associations.join(',') } : {}),
        ...(after ? { after } : {}),
      });
      const rows = body.results ?? [];
      if (rows.length) {
        await this.records.bulkWrite(
          rows.map((row) => ({
            updateOne: {
              filter: { organizationId, objectType: storeAs, hubspotId: row.id },
              update: {
                $set: {
                  organizationId,
                  objectType: storeAs,
                  hubspotId: row.id,
                  properties: row.properties ?? {},
                  // { companies: ['123', ...], deals: [...] }
                  associations: Object.fromEntries(Object.entries(row.associations ?? {}).map(([to, value]) => [to, (value.results ?? []).map((r) => r.id)])),
                  hubspotUpdatedAt: row.updatedAt ? new Date(row.updatedAt) : undefined,
                  syncedAt: new Date(),
                },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        );
        total += rows.length;
      }
      after = body.paging?.next?.after;
      if (!after) break;
    }
    return total;
  }
}
