import { ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, timingSafeEqual } from 'crypto';
import { Model } from 'mongoose';
import { MetaConfigService } from './meta-config.service';
import { MetaEventProcessor } from './meta-event-processor.service';
import { isValidMetaSignature } from './meta-graph.client';
import { MetaBusinessAsset, MetaBusinessAssetDocument, MetaOrganizationConnection, MetaOrganizationConnectionDocument, MetaWebhookEvent, MetaWebhookEventDocument } from './schemas/meta.schemas';

interface WebhookEnvelope {
  object?: string;
  entry?: Record<string, unknown>[];
}

/** One routable item pulled out of an entry: which asset it concerns and what happened. */
export interface WebhookItem {
  assetType: 'waba' | 'phone_number' | 'page' | 'instagram_account';
  assetId: string;
  /** Fallback when the primary id (a phone number id) is not registered: the entry's WhatsApp Business Account. */
  fallback?: { assetType: 'waba'; assetId: string };
  eventType: string;
  raw: Record<string, unknown>;
  /** Products whose subscription may receive this event. An asset selected under any other product is never a recipient. */
  products: string[];
}

/** Which product owns a Page webhook change: lead generation belongs to Lead Ads, everything else on the feed to Pages. */
export function pageChangeProducts(field: string | undefined): string[] {
  return field === 'leadgen' ? ['lead_ads'] : ['facebook_pages'];
}

export const MAX_ATTEMPTS = 5;

export interface WebhookResult {
  received: number;
  processed: number;
  ignored: number;
  duplicates: number;
  unrouted: number;
  failed: number;
}

const OBJECTS = new Set(['whatsapp_business_account', 'page', 'instagram']);

export function constantTimeEquals(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

/** Pure: splits a verified webhook body into routable items. Never reads an organization id from the payload. */
export function extractWebhookItems(body: WebhookEnvelope): WebhookItem[] {
  if (!body.object || !OBJECTS.has(body.object) || !Array.isArray(body.entry)) return [];
  const items: WebhookItem[] = [];
  for (const entry of body.entry) {
    const entryId = String(entry.id ?? '');
    if (!entryId) continue;
    if (body.object === 'whatsapp_business_account') {
      for (const change of (entry.changes as { field?: string; value?: Record<string, unknown> }[] | undefined) ?? []) {
        const value = change.value ?? {};
        const phoneId = String((value.metadata as { phone_number_id?: string } | undefined)?.phone_number_id ?? '');
        const target = phoneId ? { assetType: 'phone_number' as const, assetId: phoneId } : { assetType: 'waba' as const, assetId: entryId };
        const fallback = phoneId ? { assetType: 'waba' as const, assetId: entryId } : undefined;
        const messages = (value.messages as Record<string, unknown>[] | undefined) ?? [];
        const statuses = (value.statuses as Record<string, unknown>[] | undefined) ?? [];
        for (const m of messages) items.push({ ...target, fallback, products: ['whatsapp'], eventType: 'message', raw: { entryId, field: change.field, metadata: value.metadata, contacts: value.contacts, message: m } });
        // delivered / read / sent / failed
        for (const s of statuses) items.push({ ...target, fallback, products: ['whatsapp'], eventType: `status.${String(s.status ?? 'unknown')}`, raw: { entryId, field: change.field, metadata: value.metadata, status: s } });
        if (!messages.length && !statuses.length) items.push({ ...target, fallback, products: ['whatsapp'], eventType: `change.${change.field ?? 'unknown'}`, raw: { entryId, change } });
      }
      continue;
    }
    const assetType = body.object === 'instagram' ? ('instagram_account' as const) : ('page' as const);
    for (const m of (entry.messaging as Record<string, unknown>[] | undefined) ?? []) items.push({ assetType, assetId: entryId, products: body.object === 'instagram' ? ['instagram'] : ['messenger'], eventType: 'messaging', raw: { entryId, messaging: m } });
    for (const c of (entry.changes as { field?: string }[] | undefined) ?? []) items.push({ assetType, assetId: entryId, products: body.object === 'instagram' ? ['instagram'] : pageChangeProducts(c.field), eventType: `change.${c.field ?? 'unknown'}`, raw: { entryId, change: c } });
  }
  return items;
}

/** Stable key for "have we already seen exactly this event" — a redelivery is byte-identical. */
export function eventKeyFor(object: string, item: WebhookItem): string {
  return createHash('sha256').update(`${object}\n${item.assetType}\n${item.assetId}\n${JSON.stringify(item.raw)}`).digest('hex');
}

/**
 * One public webhook endpoint for every Meta product. Authenticity comes from Meta's HMAC signature over the raw body;
 * the owning organization comes from the asset a customer selected (a stored, verified mapping) — never from anything
 * the request says about an organization.
 */
@Injectable()
export class MetaWebhookService {
  private readonly logger = new Logger(MetaWebhookService.name);

  constructor(
    private metaConfig: MetaConfigService,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaOrganizationConnection.name) private connectionModel: Model<MetaOrganizationConnectionDocument>,
    @InjectModel(MetaWebhookEvent.name) private eventModel: Model<MetaWebhookEventDocument>,
    private processor: MetaEventProcessor,
  ) {}

  /** GET handshake: echo the challenge only when the verify token matches one the admin saved. */
  async verifyHandshake(mode?: string, token?: string, challenge?: string): Promise<string> {
    if (mode !== 'subscribe' || !token || !challenge) throw new ForbiddenException();
    const tokens = await this.metaConfig.allVerifyTokens();
    // Compare against every saved token without short-circuiting on the first match.
    let ok = false;
    for (const t of tokens) ok = constantTimeEquals(t, token) || ok;
    if (!ok) throw new ForbiddenException();
    return challenge;
  }

  async verifySignature(rawBody: Buffer | undefined, header: string | undefined): Promise<boolean> {
    if (!rawBody || !header) return false;
    const secrets = await this.metaConfig.allAppSecrets();
    let ok = false;
    for (const s of secrets) ok = isValidMetaSignature(rawBody, header, s) || ok;
    return ok;
  }

  /** Verifies, routes, de-duplicates and records every event in the delivery. Always safe to receive twice. */
  async ingest(rawBody: Buffer | undefined, signature: string | undefined): Promise<WebhookResult> {
    if (!(await this.verifySignature(rawBody, signature))) throw new UnauthorizedException('Invalid signature.');
    let body: WebhookEnvelope;
    try {
      body = JSON.parse(rawBody!.toString('utf8')) as WebhookEnvelope;
    } catch {
      return { received: 0, processed: 0, ignored: 0, duplicates: 0, unrouted: 0, failed: 0 };
    }
    const result: WebhookResult = { received: 0, processed: 0, ignored: 0, duplicates: 0, unrouted: 0, failed: 0 };
    for (const item of extractWebhookItems(body)) {
      result.received += 1;
      const outcome = await this.record(body.object!, item);
      result[outcome] += 1;
    }
    return result;
  }

  private async record(object: string, item: WebhookItem): Promise<'processed' | 'ignored' | 'duplicates' | 'unrouted' | 'failed'> {
    const eventKey = eventKeyFor(object, item);
    try {
      await this.eventModel.create({ eventKey, object, assetId: item.assetId, assetType: item.assetType, products: item.products, eventType: item.eventType, payload: item.raw, receivedAt: new Date(), status: 'received', attempts: 1 });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      const prior = await this.eventModel.findOne({ eventKey });
      // A delivery that failed earlier is retried; anything else is a duplicate and is dropped.
      if (prior?.status !== 'failed') return 'duplicates';
      await this.eventModel.updateOne({ eventKey }, { $inc: { attempts: 1 } });
    }
    try {
      const orgIds = await this.resolveOrganizations(item);
      if (!orgIds.length) {
        await this.eventModel.updateOne({ eventKey }, { $set: { status: 'unrouted' } });
        return 'unrouted';
      }
      // 'processed' only when a business record was actually written; a stored-but-unused event is 'ignored'.
      const outcome = await this.processor.process(item, orgIds);
      if (outcome === 'handled') await this.connectionModel.updateMany({ organizationId: { $in: orgIds }, connectionStatus: 'connected' }, { $set: { lastSyncedAt: new Date() } });
      await this.eventModel.updateOne({ eventKey }, { $set: { status: outcome === 'handled' ? 'processed' : 'ignored', organizationIds: orgIds }, $unset: { error: 1 } });
      return outcome === 'handled' ? 'processed' : 'ignored';
    } catch (err) {
      this.logger.error(`Meta webhook processing failed: ${(err as Error).message}`);
      await this.eventModel.updateOne({ eventKey }, { $set: { status: 'failed', error: (err as Error).message.slice(0, 300) } });
      // Retried by Meta's redelivery and by the background retry job; the response stays 200 so Meta does not disable the endpoint.
      return 'failed';
    }
  }

  /** Re-runs events that failed earlier (background job). After MAX_ATTEMPTS the event is parked as 'dead' for an operator. */
  async retryFailed(limit = 50): Promise<{ retried: number; recovered: number; dead: number }> {
    const events = await this.eventModel.find({ status: 'failed' }).sort({ receivedAt: 1 }).limit(limit);
    const out = { retried: 0, recovered: 0, dead: 0 };
    for (const ev of events) {
      if ((ev.attempts ?? 0) >= MAX_ATTEMPTS) {
        await this.eventModel.updateOne({ _id: ev._id }, { $set: { status: 'dead' } });
        out.dead += 1;
        continue;
      }
      out.retried += 1;
      const item = { assetType: (ev.assetType ?? 'page') as WebhookItem['assetType'], assetId: ev.assetId ?? '', eventType: ev.eventType ?? '', raw: (ev.payload ?? {}) as Record<string, unknown>, products: ev.products ?? [] };
      try {
        const orgs = await this.resolveOrganizations(item);
        const outcome = orgs.length ? await this.processor.process(item, orgs) : 'ignored';
        await this.eventModel.updateOne({ _id: ev._id }, { $set: { status: !orgs.length ? 'unrouted' : outcome === 'handled' ? 'processed' : 'ignored', organizationIds: orgs }, $inc: { attempts: 1 }, $unset: { error: 1 } });
        out.recovered += 1;
      } catch (err) {
        await this.eventModel.updateOne({ _id: ev._id }, { $set: { error: (err as Error).message.slice(0, 300) }, $inc: { attempts: 1 } });
      }
    }
    return out;
  }

  /** Organizations that selected this asset. Zero or more — an unknown asset routes to nobody. */
  async resolveOrganizations(item: WebhookItem): Promise<string[]> {
    // Product-aware: the asset must have been selected under a product that actually subscribes to this event.
    const find = async (assetType: string, assetId: string) => this.assetModel.distinct('organizationId', { assetType, assetId, selected: true, productKey: { $in: item.products } });
    let orgs = await find(item.assetType, item.assetId);
    if (!orgs.length && item.fallback) orgs = await find(item.fallback.assetType, item.fallback.assetId);
    return orgs as string[];
  }
}
