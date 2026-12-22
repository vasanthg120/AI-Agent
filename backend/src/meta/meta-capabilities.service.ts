import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { EncryptionService } from '../common/encryption/encryption.service';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { GRAPH_HOST, MetaGraphClient, THREADS_HOST } from './meta-graph.client';
import { SERVICE_WINDOW_MS } from './meta-whatsapp.service';
import {
  MetaBusinessAsset,
  MetaBusinessAssetDocument,
  MetaCatalogItem,
  MetaCatalogItemDocument,
  MetaLead,
  MetaLeadDocument,
  MetaMessage,
  MetaMessageDocument,
} from './schemas/meta.schemas';

type Paged<T> = { data?: T[]; paging?: { cursors?: { after?: string } ; next?: string } };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const IDENT = /^[A-Za-z0-9_.:-]{1,80}$/;
const METRICS = /^[a-z_,]{1,200}$/;

/** Validates a Meta object id that came from a URL or body before it is placed in a Graph path. */
export function safeId(value: string, label = 'id'): string {
  if (!IDENT.test(value ?? '')) throw new BadRequestException(`Invalid ${label}.`);
  return value;
}

/**
 * Product features beyond connect/select: Pages, Messenger, Instagram, Threads, Ads (read-only), Lead Ads and Catalog.
 * Every call starts from `assetFor`, which only resolves an asset this organization selected under that exact product,
 * and uses that organization's own token. Write operations are only reachable from explicit customer/agent actions.
 */
@Injectable()
export class MetaCapabilitiesService {
  constructor(
    private metaConfig: MetaConfigService,
    private connections: MetaConnectionsService,
    private graph: MetaGraphClient,
    private encryption: EncryptionService,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaMessage.name) private messageModel: Model<MetaMessageDocument>,
    @InjectModel(MetaLead.name) private leadModel: Model<MetaLeadDocument>,
    @InjectModel(MetaCatalogItem.name) private catalogModel: Model<MetaCatalogItemDocument>,
  ) {}

  // ------------------------------------------------------------------ plumbing

  private async ctx(organizationId: string, productKey: string, assetType: string, assetId: string) {
    safeId(assetId, 'asset id');
    const asset = await this.assetModel.findOne({ organizationId, productKey, assetType, assetId, selected: true });
    if (!asset) throw new ForbiddenException('That account is not connected to your organization.');
    const settings = await this.metaConfig.findUsable(productKey);
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'This Meta service is temporarily unavailable.' });
    const live = await this.connections.getLiveToken(organizationId, productKey);
    const token = asset.encryptedAccessToken ? this.encryption.decrypt(asset.encryptedAccessToken) : live.token;
    return { asset, token, connection: live.connection, base: `${GRAPH_HOST}/${settings.graphApiVersion}`, version: settings.graphApiVersion };
  }

  /** Runs a Graph call; a rejected token flips the connection to "needs reconnect" for this organization only. */
  private async guard<T>(connection: { _id: never } | { _id: unknown }, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (this.connections.isAuthFailure(err)) await this.connections.markNeedsReauth(connection._id as never, 'Meta rejected the stored token.');
      throw err;
    }
  }

  private async record(organizationId: string, productKey: string, assetId: string, contactId: string, externalId: string | undefined, text: string) {
    if (!externalId) return;
    await this.messageModel.updateOne(
      { organizationId, productKey, externalId },
      { $setOnInsert: { direction: 'out', assetId, contactId, type: 'text', text, status: 'sent', handoff: 'none', occurredAt: new Date() } },
      { upsert: true },
    );
  }

  private async requireWindow(organizationId: string, productKey: string, assetId: string, contactId: string) {
    const last = await this.messageModel.findOne({ organizationId, productKey, assetId, contactId, direction: 'in' }).sort({ occurredAt: -1 });
    if (!last || Date.now() - new Date(last.occurredAt).getTime() > SERVICE_WINDOW_MS) {
      throw new BadRequestException({ code: 'MESSAGING_WINDOW_CLOSED', message: 'This person has not messaged in the last 24 hours, so Meta does not allow a reply now.' });
    }
  }

  // ------------------------------------------------------------------ Facebook Pages

  async pageInfo(org: string, pageId: string) {
    const c = await this.ctx(org, 'facebook_pages', 'page', pageId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${pageId}`, { fields: 'id,name,category,about,fan_count,link,picture{url}' }, c.token));
  }

  async pageFeed(org: string, pageId: string, limit = 10, after?: string) {
    const c = await this.ctx(org, 'facebook_pages', 'page', pageId);
    return this.guard(c.connection, () =>
      this.graph.get(`${c.base}/${pageId}/posts`, { fields: 'id,message,created_time,permalink_url,is_published', limit: Math.min(limit, 50), after }, c.token),
    );
  }

  async pageComments(org: string, pageId: string, postId: string, limit = 25) {
    const c = await this.ctx(org, 'facebook_pages', 'page', pageId);
    safeId(postId, 'post id');
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${postId}/comments`, { fields: 'id,message,from,created_time', limit: Math.min(limit, 100) }, c.token));
  }

  async replyToComment(org: string, pageId: string, commentId: string, message: string) {
    const c = await this.ctx(org, 'facebook_pages', 'page', pageId);
    safeId(commentId, 'comment id');
    return this.guard(c.connection, () => this.graph.post(`${c.base}/${commentId}/comments`, { message }, c.token));
  }

  async publishPost(org: string, pageId: string, message: string, link?: string) {
    const c = await this.ctx(org, 'facebook_pages', 'page', pageId);
    return this.guard(c.connection, () => this.graph.post(`${c.base}/${pageId}/feed`, { message, ...(link ? { link } : {}) }, c.token));
  }

  // ------------------------------------------------------------------ Messenger

  async sendMessenger(org: string, pageId: string, recipientId: string, text: string) {
    const c = await this.ctx(org, 'messenger', 'page', pageId);
    safeId(recipientId, 'recipient id');
    await this.requireWindow(org, 'messenger', pageId, recipientId);
    const res = await this.guard(c.connection, () =>
      this.graph.post<{ message_id?: string }>(`${c.base}/${pageId}/messages`, { recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } }, c.token),
    );
    await this.record(org, 'messenger', pageId, recipientId, res.message_id, text);
    return { messageId: res.message_id };
  }

  // ------------------------------------------------------------------ Instagram (professional accounts linked to a Page)

  async instagramInfo(org: string, igId: string) {
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${igId}`, { fields: 'id,username,name,biography,followers_count,follows_count,media_count,profile_picture_url' }, c.token));
  }

  async sendInstagram(org: string, igId: string, recipientId: string, text: string) {
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    safeId(recipientId, 'recipient id');
    await this.requireWindow(org, 'instagram', igId, recipientId);
    const target = c.asset.parentAssetId ?? igId; // Messaging goes through the linked Page.
    const res = await this.guard(c.connection, () =>
      this.graph.post<{ message_id?: string }>(`${c.base}/${target}/messages`, { recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } }, c.token),
    );
    await this.record(org, 'instagram', igId, recipientId, res.message_id, text);
    return { messageId: res.message_id };
  }

  async instagramMedia(org: string, igId: string, limit = 12) {
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${igId}/media`, { fields: 'id,caption,media_type,permalink,timestamp,like_count,comments_count', limit: Math.min(limit, 50) }, c.token));
  }

  async instagramComments(org: string, igId: string, mediaId: string) {
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    safeId(mediaId, 'media id');
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${mediaId}/comments`, { fields: 'id,text,username,timestamp', limit: 50 }, c.token));
  }

  async instagramReply(org: string, igId: string, commentId: string, message: string) {
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    safeId(commentId, 'comment id');
    return this.guard(c.connection, () => this.graph.post(`${c.base}/${commentId}/replies`, { message }, c.token));
  }

  /** Two-step publish (container → publish). Only a public https image URL is accepted, as Instagram requires. */
  async instagramPublish(org: string, igId: string, imageUrl: string, caption?: string) {
    if (!/^https:\/\//i.test(imageUrl)) throw new BadRequestException('Instagram needs a public https image URL.');
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    return this.guard(c.connection, async () => {
      const container = await this.graph.post<{ id: string }>(`${c.base}/${igId}/media`, { image_url: imageUrl, ...(caption ? { caption } : {}) }, c.token);
      return this.graph.post<{ id: string }>(`${c.base}/${igId}/media_publish`, { creation_id: container.id }, c.token);
    });
  }

  async instagramInsights(org: string, igId: string, metric = 'reach', period = 'day') {
    if (!METRICS.test(metric) || !/^(day|week|days_28|lifetime)$/.test(period)) throw new BadRequestException('Invalid metric or period.');
    const c = await this.ctx(org, 'instagram', 'instagram_account', igId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${igId}/insights`, { metric, period }, c.token));
  }

  // ------------------------------------------------------------------ Threads

  private async threads(org: string, threadsUserId: string) {
    const c = await this.ctx(org, 'threads', 'threads_account', threadsUserId);
    return { ...c, base: THREADS_HOST };
  }

  async threadsProfile(org: string, id: string) {
    const c = await this.threads(org, id);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${id}`, { fields: 'id,username,name,threads_profile_picture_url,threads_biography' }, c.token));
  }

  async threadsPublish(org: string, id: string, text: string, imageUrl?: string) {
    if (imageUrl && !/^https:\/\//i.test(imageUrl)) throw new BadRequestException('Threads needs a public https image URL.');
    const c = await this.threads(org, id);
    return this.guard(c.connection, async () => {
      const container = await this.graph.post<{ id: string }>(`${c.base}/${id}/threads`, { media_type: imageUrl ? 'IMAGE' : 'TEXT', text, ...(imageUrl ? { image_url: imageUrl } : {}) }, c.token);
      return this.graph.post<{ id: string }>(`${c.base}/${id}/threads_publish`, { creation_id: container.id }, c.token);
    });
  }

  async threadsInsights(org: string, id: string, metric = 'views,likes,replies,reposts,quotes') {
    if (!METRICS.test(metric)) throw new BadRequestException('Invalid metric.');
    const c = await this.threads(org, id);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${id}/threads_insights`, { metric }, c.token));
  }

  // ------------------------------------------------------------------ Meta Ads (read-only)

  private async adCtx(org: string, accountId: string) {
    return this.ctx(org, 'ads', 'ad_account', accountId.startsWith('act_') ? accountId : `act_${accountId}`);
  }

  async adsList(org: string, accountId: string, level: 'campaigns' | 'adsets' | 'ads', limit = 50, after?: string) {
    const fields = { campaigns: 'id,name,status,objective,daily_budget,start_time,stop_time', adsets: 'id,name,status,campaign_id,daily_budget,optimization_goal', ads: 'id,name,status,adset_id,campaign_id,creative{id,name}' }[level];
    const c = await this.adCtx(org, accountId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${c.asset.assetId}/${level}`, { fields, limit: Math.min(limit, 100), after }, c.token));
  }

  async adsInsights(org: string, accountId: string, opts: { since?: string; until?: string; level?: 'campaign' | 'adset' | 'ad' | 'account'; datePreset?: string }) {
    if ((opts.since && !DATE.test(opts.since)) || (opts.until && !DATE.test(opts.until))) throw new BadRequestException('Dates must be YYYY-MM-DD.');
    if (opts.datePreset && !/^[a-z0-9_]{1,30}$/.test(opts.datePreset)) throw new BadRequestException('Invalid date preset.');
    const c = await this.adCtx(org, accountId);
    const params: Record<string, string | number | undefined> = {
      fields: 'campaign_id,campaign_name,spend,impressions,reach,clicks,cpc,ctr,actions,cost_per_action_type',
      level: opts.level ?? 'campaign',
      limit: 100,
    };
    if (opts.since && opts.until) params.time_range = JSON.stringify({ since: opts.since, until: opts.until });
    else params.date_preset = opts.datePreset ?? 'last_30d';
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${c.asset.assetId}/insights`, params, c.token));
  }

  // ------------------------------------------------------------------ Lead Ads

  async leadForms(org: string, pageId: string) {
    const c = await this.ctx(org, 'lead_ads', 'page', pageId);
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${pageId}/leadgen_forms`, { fields: 'id,name,status,leads_count,created_time', limit: 50 }, c.token));
  }

  /** Pulls a form's existing leads through the same idempotent path webhook leads use (no duplicates, no duplicate CRM contacts). */
  async leadsFromForm(org: string, pageId: string, formId: string) {
    const c = await this.ctx(org, 'lead_ads', 'page', pageId);
    safeId(formId, 'form id');
    const res = await this.guard(c.connection, () => this.graph.get<Paged<{ id: string; created_time?: string; field_data?: { name?: string; values?: string[] }[]; ad_id?: string }>>(`${c.base}/${formId}/leads`, { fields: 'id,created_time,field_data,ad_id', limit: 100 }, c.token));
    let added = 0;
    for (const l of res.data ?? []) {
      const fields: Record<string, string> = {};
      for (const f of l.field_data ?? []) if (f.name) fields[f.name.toLowerCase()] = (f.values ?? []).join(', ');
      const r = await this.leadModel.updateOne(
        { organizationId: org, leadgenId: l.id },
        { $setOnInsert: { pageId, formId, adId: l.ad_id, fields, createdTime: l.created_time ? new Date(l.created_time) : new Date(), status: 'fetched' } },
        { upsert: true },
      );
      if (r.upsertedCount) added += 1;
    }
    return { fetched: (res.data ?? []).length, added };
  }

  async listLeads(org: string, opts: { status?: string; limit?: number } = {}) {
    const q: Record<string, unknown> = { organizationId: org };
    if (opts.status && ['new', 'fetched', 'handed_off', 'failed'].includes(opts.status)) q.status = opts.status;
    return this.leadModel.find(q).sort({ createdTime: -1 }).limit(Math.min(opts.limit ?? 50, 200));
  }

  // ------------------------------------------------------------------ Catalog (read + sync, never writes to Meta)

  private catalogCtx(org: string, catalogId: string) {
    return this.ctx(org, 'catalog', 'catalog', catalogId);
  }

  async catalogProducts(org: string, catalogId: string, limit = 25, after?: string) {
    const c = await this.catalogCtx(org, catalogId);
    return this.guard(c.connection, () =>
      this.graph.get(`${c.base}/${catalogId}/products`, { fields: 'id,retailer_id,name,price,availability,url,image_url,brand', limit: Math.min(limit, 100), after }, c.token),
    );
  }

  async catalogProduct(org: string, catalogId: string, productId: string) {
    const c = await this.catalogCtx(org, catalogId);
    safeId(productId, 'product id');
    return this.guard(c.connection, () => this.graph.get(`${c.base}/${productId}`, { fields: 'id,retailer_id,name,description,price,sale_price,availability,condition,url,image_url,brand,category' }, c.token));
  }

  /**
   * Full, resumable-by-rerun synchronization into meta_catalog_items. Meta's product edge has no reliable "changed since"
   * filter, so it is a full pull with idempotent upserts; products Meta no longer returns are removed after a complete run.
   */
  async syncCatalog(org: string, catalogId: string): Promise<{ synced: number; removed: number }> {
    const c = await this.catalogCtx(org, catalogId);
    if (c.asset.sync?.status === 'running' && c.asset.sync.lastRunAt && Date.now() - new Date(c.asset.sync.lastRunAt).getTime() < 10 * 60_000) {
      throw new BadRequestException('A sync for this catalog is already running.');
    }
    const started = new Date();
    await this.assetModel.updateOne({ _id: c.asset._id }, { $set: { sync: { status: 'running', lastRunAt: started, count: 0 } } });
    try {
      let after: string | undefined;
      let count = 0;
      do {
        const page = await this.guard(c.connection, () =>
          this.graph.get<Paged<Record<string, unknown> & { id: string }>>(`${c.base}/${catalogId}/products`, { fields: 'id,retailer_id,name,description,price,availability,url,image_url,brand', limit: 100, after }, c.token),
        );
        for (const p of page.data ?? []) {
          await this.catalogModel.updateOne({ organizationId: org, catalogId, productId: p.id }, { $set: { data: p, syncedAt: started } }, { upsert: true });
          count += 1;
        }
        after = page.paging?.next ? page.paging?.cursors?.after : undefined;
      } while (after);
      const removed = (await this.catalogModel.deleteMany({ organizationId: org, catalogId, syncedAt: { $lt: started } })).deletedCount ?? 0;
      await this.assetModel.updateOne({ _id: c.asset._id }, { $set: { sync: { status: 'ok', lastRunAt: started, lastSuccessAt: new Date(), count } } });
      return { synced: count, removed };
    } catch (err) {
      await this.assetModel.updateOne({ _id: c.asset._id }, { $set: { 'sync.status': 'failed', 'sync.error': (err as Error).message.slice(0, 300) } });
      throw err;
    }
  }

  async catalogSyncStatus(org: string, catalogId: string) {
    safeId(catalogId, 'catalog id');
    const asset = await this.assetModel.findOne({ organizationId: org, productKey: 'catalog', assetType: 'catalog', assetId: catalogId, selected: true }, { encryptedAccessToken: 0 });
    if (!asset) throw new ForbiddenException('That catalog is not connected to your organization.');
    return { ...(asset.sync ?? { status: 'idle' }), items: await this.catalogModel.countDocuments({ organizationId: org, catalogId }) };
  }

  async catalogItems(org: string, catalogId: string, limit = 50) {
    safeId(catalogId, 'catalog id');
    return this.catalogModel.find({ organizationId: org, catalogId }).limit(Math.min(limit, 200));
  }
}
