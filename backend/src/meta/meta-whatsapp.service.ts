import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { MetaConfigService } from './meta-config.service';
import { MetaConnectionsService } from './meta-connections.service';
import { GRAPH_HOST, MetaGraphClient } from './meta-graph.client';
import { MetaBusinessAsset, MetaBusinessAssetDocument } from './schemas/meta.schemas';

export interface SendWhatsappInput {
  phoneNumberId: string;
  to: string;
  text?: string;
  template?: { name: string; languageCode: string; components?: unknown[] };
}

/** Sends WhatsApp messages through the calling organization's own connected number and token — never a shared one. */
@Injectable()
export class MetaWhatsappService {
  constructor(
    private metaConfig: MetaConfigService,
    private connections: MetaConnectionsService,
    private graph: MetaGraphClient,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
  ) {}

  async send(organizationId: string, input: SendWhatsappInput): Promise<{ messageId?: string }> {
    const to = input.to.replace(/[^\d]/g, '');
    if (to.length < 7 || to.length > 15) throw new BadRequestException('Recipient must be a phone number in international format.');
    if (!input.text?.trim() && !input.template) throw new BadRequestException('Provide a message text or a template.');

    // The phone number must be one THIS organization selected — the id in the request is only a lookup key.
    const phone = await this.assetModel.findOne({ organizationId, productKey: 'whatsapp', assetType: 'phone_number', assetId: input.phoneNumberId, selected: true });
    if (!phone) throw new ForbiddenException('That WhatsApp number is not connected to your organization.');
    const settings = await this.metaConfig.findUsable('whatsapp');
    if (!settings) throw new BadRequestException({ code: 'META_NOT_AVAILABLE', message: 'WhatsApp is temporarily unavailable.' });

    const { token, connection } = await this.connections.getLiveToken(organizationId, 'whatsapp');
    const payload: Record<string, unknown> = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
    if (input.template) {
      payload.type = 'template';
      payload.template = { name: input.template.name, language: { code: input.template.languageCode }, ...(input.template.components ? { components: input.template.components } : {}) };
    } else {
      payload.type = 'text';
      payload.text = { body: input.text!.trim(), preview_url: false };
    }
    try {
      const res = await this.graph.post<{ messages?: { id: string }[] }>(`${GRAPH_HOST}/${settings.graphApiVersion}/${phone.assetId}/messages`, payload, token);
      return { messageId: res.messages?.[0]?.id };
    } catch (err) {
      if (this.connections.isAuthFailure(err)) await this.connections.markNeedsReauth(connection._id, 'Meta rejected the WhatsApp token.');
      throw err;
    }
  }
}
