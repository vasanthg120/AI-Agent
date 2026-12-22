import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomInt } from 'crypto';
import { Model } from 'mongoose';
import { EncryptionService } from '../common/encryption/encryption.service';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { GRAPH_HOST, MetaGraphClient } from './meta-graph.client';
import { MetaBusinessAsset, MetaBusinessAssetDocument, MetaMessage, MetaMessageDocument } from './schemas/meta.schemas';

export interface SendWhatsappInput {
  phoneNumberId?: string;
  to: string;
  text?: string;
  template?: { name: string; languageCode: string; components?: unknown[] };
  media?: { type: 'image' | 'document' | 'audio' | 'video'; link?: string; id?: string; caption?: string; filename?: string };
}

/** Meta lets a business answer with free-form content only within 24 hours of the customer's last message. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Sends WhatsApp messages through the calling organization's own connected number and token — never a shared one. */
@Injectable()
export class MetaWhatsappService {
  constructor(
    private metaConfig: MetaConfigService,
    private connections: MetaConnectionsService,
    private graph: MetaGraphClient,
    private encryption: EncryptionService,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaMessage.name) private messageModel: Model<MetaMessageDocument>,
  ) {}

  /** The organization's selected WhatsApp numbers (what the AI agent may send from). Never includes tokens. */
  async listNumbers(organizationId: string) {
    const rows = await this.assetModel.find({ organizationId, productKey: 'whatsapp', assetType: 'phone_number', selected: true }, { encryptedAccessToken: 0, encryptedPin: 0 });
    return rows.map((r) => ({ phoneNumberId: r.assetId, displayPhoneNumber: r.details?.displayPhoneNumber ?? r.name, verifiedName: r.details?.verifiedName ?? '', wabaId: r.parentAssetId }));
  }

  private async requireNumber(organizationId: string, phoneNumberId?: string) {
    // The number must be one THIS organization selected — the id in the request is only a lookup key.
    if (!phoneNumberId) {
      const all = await this.assetModel.find({ organizationId, productKey: 'whatsapp', assetType: 'phone_number', selected: true });
      if (all.length === 1) return all[0];
      throw new BadRequestException(all.length ? 'Several WhatsApp numbers are connected — say which phoneNumberId to send from.' : 'No WhatsApp number is connected to your organization.');
    }
    const phone = await this.assetModel.findOne({ organizationId, productKey: 'whatsapp', assetType: 'phone_number', assetId: phoneNumberId, selected: true });
    if (!phone) throw new ForbiddenException('That WhatsApp number is not connected to your organization.');
    return phone;
  }

  async send(organizationId: string, input: SendWhatsappInput): Promise<{ messageId?: string; phoneNumberId: string }> {
    const to = input.to.replace(/[^\d]/g, '');
    if (to.length < 7 || to.length > 15) throw new BadRequestException('Recipient must be a phone number in international format.');
    if (!input.text?.trim() && !input.template && !input.media) throw new BadRequestException('Provide a message text, a media item or a template.');
    if (input.media && !input.media.link && !input.media.id) throw new BadRequestException('Media needs a link or a Meta media id.');

    const phone = await this.requireNumber(organizationId, input.phoneNumberId);
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'WhatsApp is temporarily unavailable.' });

    // Free-form messages (text / media) are only allowed inside the customer service window.
    if (!input.template) {
      const lastInbound = await this.messageModel.findOne({ organizationId, productKey: 'whatsapp', assetId: phone.assetId, contactId: to, direction: 'in' }).sort({ occurredAt: -1 });
      if (!lastInbound || Date.now() - new Date(lastInbound.occurredAt).getTime() > SERVICE_WINDOW_MS) {
        throw new BadRequestException({ code: 'WHATSAPP_OUTSIDE_WINDOW', message: 'This contact has not written in the last 24 hours. WhatsApp only allows an approved template message now.' });
      }
    }

    const { token, connection } = await this.connections.getLiveToken(organizationId, 'whatsapp');
    const payload: Record<string, unknown> = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
    let type = 'text';
    let text: string | undefined;
    if (input.template) {
      type = 'template';
      payload.type = 'template';
      payload.template = { name: input.template.name, language: { code: input.template.languageCode }, ...(input.template.components ? { components: input.template.components } : {}) };
      text = `[template:${input.template.name}]`;
    } else if (input.media) {
      type = input.media.type;
      payload.type = input.media.type;
      payload[input.media.type] = {
        ...(input.media.id ? { id: input.media.id } : { link: input.media.link }),
        ...(input.media.caption && input.media.type !== 'audio' ? { caption: input.media.caption } : {}),
        ...(input.media.type === 'document' && input.media.filename ? { filename: input.media.filename } : {}),
      };
      text = input.media.caption;
    } else {
      payload.type = 'text';
      payload.text = { body: input.text!.trim(), preview_url: false };
      text = input.text!.trim();
    }
    try {
      const res = await this.graph.post<{ messages?: { id: string }[] }>(`${GRAPH_HOST}/${settings.graphApiVersion}/${phone.assetId}/messages`, payload, token);
      const messageId = res.messages?.[0]?.id;
      if (messageId) {
        await this.messageModel.updateOne(
          { organizationId, productKey: 'whatsapp', externalId: messageId },
          { $setOnInsert: { direction: 'out', assetId: phone.assetId, contactId: to, type, text, status: 'sent', handoff: 'none', occurredAt: new Date() } },
          { upsert: true },
        );
      }
      return { messageId, phoneNumberId: phone.assetId };
    } catch (err) {
      if (this.connections.isAuthFailure(err)) await this.connections.markNeedsReauth(connection._id, 'Meta rejected the WhatsApp token.');
      throw err;
    }
  }

  // ------------------------------------------------------------------ templates

  private async wabaOf(organizationId: string, phoneNumberId?: string): Promise<string> {
    const phone = await this.requireNumber(organizationId, phoneNumberId);
    if (!phone.parentAssetId) throw new NotFoundException('The WhatsApp Business Account of this number is unknown.');
    return phone.parentAssetId;
  }

  async listTemplates(organizationId: string, phoneNumberId?: string) {
    const waba = await this.wabaOf(organizationId, phoneNumberId);
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'WhatsApp is temporarily unavailable.' });
    const { token } = await this.connections.getLiveToken(organizationId, 'whatsapp');
    const res = await this.graph.get<{ data?: { id: string; name: string; status: string; category: string; language: string; components?: unknown[] }[] }>(
      `${GRAPH_HOST}/${settings.graphApiVersion}/${waba}/message_templates`,
      { fields: 'id,name,status,category,language,components', limit: 100 },
      token,
    );
    return res.data ?? [];
  }

  /** Submits a template for Meta's approval. Only ever called from an explicit customer action. */
  async createTemplate(organizationId: string, input: { phoneNumberId?: string; name: string; language: string; category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION'; components: unknown[] }) {
    const waba = await this.wabaOf(organizationId, input.phoneNumberId);
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'WhatsApp is temporarily unavailable.' });
    const { token } = await this.connections.getLiveToken(organizationId, 'whatsapp');
    return this.graph.post<{ id?: string; status?: string }>(
      `${GRAPH_HOST}/${settings.graphApiVersion}/${waba}/message_templates`,
      { name: input.name, language: input.language, category: input.category, components: input.components },
      token,
    );
  }

  // ------------------------------------------------------------------ phone registration

  /** (Re-)registers a number with the Cloud API, reusing the stored two-step PIN or creating one. */
  async registerNumber(organizationId: string, phoneNumberId: string): Promise<{ registered: true }> {
    const phone = await this.requireNumber(organizationId, phoneNumberId);
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'WhatsApp is temporarily unavailable.' });
    const { token } = await this.connections.getLiveToken(organizationId, 'whatsapp');
    const pin = phone.encryptedPin ? this.encryption.decrypt(phone.encryptedPin) : String(randomInt(100000, 1000000));
    await this.graph.post(`${GRAPH_HOST}/${settings.graphApiVersion}/${phone.assetId}/register`, { messaging_product: 'whatsapp', pin }, token);
    if (!phone.encryptedPin) await this.assetModel.updateOne({ _id: phone._id }, { $set: { encryptedPin: this.encryption.encrypt(pin) } });
    return { registered: true };
  }

  // ------------------------------------------------------------------ AI agent hand-off queue

  /** Inbound messages the AI agent has not handled yet, oldest first — scoped to the organization in the caller's token. */
  async pendingInbound(organizationId: string, productKey: 'whatsapp' | 'messenger' | 'instagram', limit = 20) {
    const rows = await this.messageModel.find({ organizationId, productKey, direction: 'in', handoff: 'pending' }).sort({ occurredAt: 1 }).limit(Math.min(Math.max(limit, 1), 100));
    return rows.map((m) => ({ id: String(m._id), productKey: m.productKey, assetId: m.assetId, contactId: m.contactId, contactName: m.contactName, type: m.type, text: m.text, occurredAt: m.occurredAt }));
  }

  async markHandled(organizationId: string, ids: string[]) {
    const r = await this.messageModel.updateMany({ organizationId, _id: { $in: ids }, handoff: 'pending' }, { $set: { handoff: 'handled' } });
    return { updated: r.modifiedCount };
  }
}
