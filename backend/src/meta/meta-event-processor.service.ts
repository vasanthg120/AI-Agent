import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CrmService } from '../crm/crm.service';
import { runWithDataSourceScope } from '../data-sources/data-source-context';
import { DataSourcesService } from '../data-sources/data-sources.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { MetaConfigService } from './meta-config.service';
import { GRAPH_HOST, MetaGraphClient } from './meta-graph.client';
import type { WebhookItem } from './meta-webhook.service';
import {
  MetaBusinessAsset,
  MetaBusinessAssetDocument,
  MetaLead,
  MetaLeadDocument,
  MetaMessage,
  MetaMessageDocument,
} from './schemas/meta.schemas';

export type ProcessOutcome = 'handled' | 'ignored';

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta payloads are untyped JSON

const STATUS_RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

/** Pure: a WhatsApp message object → the text we keep. */
export function whatsappText(m: Raw): string | undefined {
  switch (m.type) {
    case 'text':
      return m.text?.body;
    case 'button':
      return m.button?.text;
    case 'interactive':
      return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
    case 'image':
    case 'video':
    case 'document':
    case 'audio':
      return m[m.type]?.caption;
    default:
      return undefined;
  }
}

/** Pure: Lead Ads `field_data` → flat name/value map (lower-cased keys). */
export function leadFields(fieldData: { name?: string; values?: string[] }[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fieldData ?? []) if (f.name) out[f.name.toLowerCase()] = (f.values ?? []).join(', ');
  return out;
}

/** Pure: the CRM contact payload a lead maps to. */
export function leadToContact(fields: Record<string, string>): Record<string, unknown> {
  const first = fields.first_name, last = fields.last_name;
  const name = fields.full_name || [first, last].filter(Boolean).join(' ') || undefined;
  return {
    ...(name ? { name } : {}),
    ...(first ? { first_name: first } : {}),
    ...(last ? { last_name: last } : {}),
    ...(fields.email ? { email: fields.email } : {}),
    ...((fields.phone_number || fields.phone) ? { phone: fields.phone_number || fields.phone } : {}),
    tags: ['meta-lead'],
  };
}

/**
 * Turns a verified, organization-routed webhook item into Haive business records. Every write is keyed by the
 * organization the asset belongs to and by Meta's own id, so a redelivered event cannot create a second message, lead or
 * CRM contact. A thrown error leaves the event `failed` so it is retried — an event is never reported processed unless
 * something was actually done with it.
 */
@Injectable()
export class MetaEventProcessor {
  private readonly logger = new Logger(MetaEventProcessor.name);

  constructor(
    private graph: MetaGraphClient,
    private metaConfig: MetaConfigService,
    private encryption: EncryptionService,
    private crm: CrmService,
    private dataSources: DataSourcesService,
    @InjectModel(MetaMessage.name) private messageModel: Model<MetaMessageDocument>,
    @InjectModel(MetaLead.name) private leadModel: Model<MetaLeadDocument>,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
  ) {}

  async process(item: Pick<WebhookItem, 'assetType' | 'assetId' | 'eventType' | 'raw' | 'products'>, organizationIds: string[]): Promise<ProcessOutcome> {
    let handled = false;
    for (const organizationId of organizationIds) {
      for (const productKey of item.products) {
        // Only the organization that selected this asset under this product handles the event.
        const owns = await this.assetModel.exists({ organizationId, productKey, assetType: item.assetType, assetId: item.assetId, selected: true });
        const ownsViaWaba = !owns && productKey === 'whatsapp' ? await this.assetModel.exists({ organizationId, productKey, assetType: 'waba', assetId: item.assetId, selected: true }) : null;
        if (!owns && !ownsViaWaba) continue;
        if (await this.dispatch(organizationId, productKey, item)) handled = true;
      }
    }
    return handled ? 'handled' : 'ignored';
  }

  private async dispatch(organizationId: string, productKey: string, item: Pick<WebhookItem, 'assetId' | 'eventType' | 'raw'>): Promise<boolean> {
    const raw = item.raw as Raw;
    if (productKey === 'whatsapp') {
      if (item.eventType === 'message') return this.whatsappInbound(organizationId, raw);
      if (item.eventType.startsWith('status.')) return this.whatsappStatus(organizationId, raw);
      return false;
    }
    if (productKey === 'messenger' || productKey === 'instagram') {
      if (item.eventType === 'messaging') return this.messagingEvent(organizationId, productKey, item.assetId, raw.messaging as Raw);
      return false;
    }
    if (productKey === 'lead_ads' && item.eventType === 'change.leadgen') return this.leadgen(organizationId, raw.change?.value as Raw);
    return false;
  }

  // ------------------------------------------------------------------ WhatsApp

  private async whatsappInbound(organizationId: string, raw: Raw): Promise<boolean> {
    const m = raw.message as Raw;
    if (!m?.id || !m.from) return false;
    const type = String(m.type ?? 'text');
    await this.messageModel.updateOne(
      { organizationId, productKey: 'whatsapp', externalId: String(m.id) },
      {
        $setOnInsert: {
          direction: 'in',
          assetId: String(raw.metadata?.phone_number_id ?? raw.entryId ?? ''),
          contactId: String(m.from),
          contactName: raw.contacts?.[0]?.profile?.name,
          type,
          text: whatsappText(m),
          media: ['image', 'video', 'document', 'audio', 'sticker'].includes(type) ? { id: m[type]?.id, mimeType: m[type]?.mime_type, filename: m[type]?.filename } : undefined,
          status: 'received',
          handoff: 'pending',
          occurredAt: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
        },
      },
      { upsert: true },
    );
    return true;
  }

  private async whatsappStatus(organizationId: string, raw: Raw): Promise<boolean> {
    const st = raw.status as Raw;
    if (!st?.id) return false;
    return this.applyStatus(organizationId, 'whatsapp', String(st.id), String(st.status ?? ''), st.errors?.[0] ? `${st.errors[0].code ?? ''} ${st.errors[0].title ?? ''}`.trim() : undefined);
  }

  /** Statuses only move forward (sent → delivered → read); `failed` always wins and keeps Meta's error. */
  private async applyStatus(organizationId: string, productKey: string, externalId: string, status: string, error?: string): Promise<boolean> {
    if (status === 'failed') {
      const r = await this.messageModel.updateOne({ organizationId, productKey, externalId, direction: 'out' }, { $set: { status: 'failed', error: (error ?? 'Delivery failed').slice(0, 300) } });
      return r.modifiedCount > 0 || r.matchedCount > 0;
    }
    const rank = STATUS_RANK[status];
    if (!rank) return false;
    const lower = Object.keys(STATUS_RANK).filter((k) => STATUS_RANK[k] < rank);
    const r = await this.messageModel.updateOne({ organizationId, productKey, externalId, direction: 'out', status: { $in: [...lower] } }, { $set: { status } });
    return r.matchedCount > 0;
  }

  // ------------------------------------------------------------------ Messenger / Instagram

  private async messagingEvent(organizationId: string, productKey: string, assetId: string, m: Raw): Promise<boolean> {
    if (!m) return false;
    if (m.message && !m.message.is_echo && m.message.mid) {
      await this.messageModel.updateOne(
        { organizationId, productKey, externalId: String(m.message.mid) },
        {
          $setOnInsert: {
            direction: 'in',
            assetId,
            contactId: String(m.sender?.id ?? ''),
            type: m.message.attachments?.length ? String(m.message.attachments[0].type ?? 'attachment') : 'text',
            text: m.message.text,
            media: m.message.attachments?.length ? { attachments: m.message.attachments.map((a: Raw) => ({ type: a.type, url: a.payload?.url })) } : undefined,
            status: 'received',
            handoff: 'pending',
            occurredAt: m.timestamp ? new Date(Number(m.timestamp)) : new Date(),
          },
        },
        { upsert: true },
      );
      return true;
    }
    if (m.postback) {
      const id = String(m.postback.mid ?? `postback:${m.sender?.id}:${m.timestamp}`);
      await this.messageModel.updateOne(
        { organizationId, productKey, externalId: id },
        { $setOnInsert: { direction: 'in', assetId, contactId: String(m.sender?.id ?? ''), type: 'postback', text: m.postback.title ?? m.postback.payload, status: 'received', handoff: 'pending', occurredAt: m.timestamp ? new Date(Number(m.timestamp)) : new Date() } },
        { upsert: true },
      );
      return true;
    }
    if (m.delivery?.mids?.length) {
      let any = false;
      for (const mid of m.delivery.mids) any = (await this.applyStatus(organizationId, productKey, String(mid), 'delivered')) || any;
      return any;
    }
    if (m.read?.watermark) {
      const r = await this.messageModel.updateMany(
        { organizationId, productKey, assetId, contactId: String(m.sender?.id ?? ''), direction: 'out', status: { $in: ['sent', 'delivered'] }, occurredAt: { $lte: new Date(Number(m.read.watermark)) } },
        { $set: { status: 'read' } },
      );
      return r.matchedCount > 0;
    }
    return false; // echoes and unknown messaging events
  }

  // ------------------------------------------------------------------ Lead Ads

  private async leadgen(organizationId: string, value: Raw | undefined): Promise<boolean> {
    const leadgenId = value?.leadgen_id ? String(value.leadgen_id) : '';
    if (!leadgenId) return false;
    const now = new Date();
    // Insert-once: a redelivery finds the row and only continues the work that is still outstanding.
    const lead = await this.leadModel.findOneAndUpdate(
      { organizationId, leadgenId },
      { $setOnInsert: { pageId: value!.page_id ? String(value!.page_id) : undefined, formId: value!.form_id ? String(value!.form_id) : undefined, adId: value!.ad_id ? String(value!.ad_id) : undefined, createdTime: value!.created_time ? new Date(Number(value!.created_time) * 1000) : now, status: 'new' } },
      { upsert: true, new: true },
    );
    if (lead.status === 'handed_off') return true;

    try {
      if (lead.status === 'new' || !lead.fields) {
        const token = await this.pageToken(organizationId, 'lead_ads', lead.pageId ?? String(value!.page_id ?? ''));
        const settings = await this.metaConfig.findUsable('lead_ads');
        const version = settings?.graphApiVersion ?? 'v21.0';
        const detail = await this.graph.get<{ field_data?: { name?: string; values?: string[] }[]; ad_id?: string; form_id?: string }>(
          `${GRAPH_HOST}/${version}/${leadgenId}`,
          { fields: 'created_time,field_data,ad_id,form_id' },
          token,
        );
        lead.fields = leadFields(detail.field_data);
        lead.adId = lead.adId ?? detail.ad_id;
        lead.formId = lead.formId ?? detail.form_id;
        lead.status = 'fetched';
        await lead.save();
      }
      const contact = leadToContact(lead.fields ?? {});
      if (contact.email || contact.phone) {
        const scope = await this.dataSources.resolveScope(organizationId, undefined);
        // Written to the organization's own Haive workspace source only; upsert by email/phone prevents duplicate contacts.
        const saved = await runWithDataSourceScope(scope, () => this.crm.upsertContact(organizationId, contact));
        lead.crmContactId = String((saved.contact as { _id?: unknown } | null)?._id ?? '');
      }
      lead.status = 'handed_off';
      lead.error = undefined;
      await lead.save();
      return true;
    } catch (err) {
      lead.status = lead.status === 'new' ? 'new' : lead.status;
      lead.error = (err as Error).message.slice(0, 300);
      await lead.save().catch(() => undefined);
      throw err; // the webhook event becomes `failed` and is retried
    }
  }

  private async pageToken(organizationId: string, productKey: string, pageId: string): Promise<string> {
    const asset = await this.assetModel.findOne({ organizationId, productKey, assetType: 'page', assetId: pageId, selected: true });
    if (!asset?.encryptedAccessToken) throw new Error('No page token is stored for this Page.');
    return this.encryption.decrypt(asset.encryptedAccessToken);
  }
}
