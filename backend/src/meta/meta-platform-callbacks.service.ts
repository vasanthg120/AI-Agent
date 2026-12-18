import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomBytes } from 'crypto';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { MetaConfigService } from './meta-config.service';
import { MetaSignedRequestPayload, parseSignedRequest } from './meta-signed-request';
import {
  MetaBusinessAsset,
  MetaBusinessAssetDocument,
  MetaDeletionRequest,
  MetaDeletionRequestDocument,
  MetaOrganizationConnection,
  MetaOrganizationConnectionDocument,
  MetaWebhookEvent,
  MetaWebhookEventDocument,
  MetaWebhookSubscription,
  MetaWebhookSubscriptionDocument,
} from './schemas/meta.schemas';

const CODE_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

export interface MetaDeletionCounts {
  connections: number;
  assets: number;
  subscriptions: number;
  webhookEvents: number;
}

/**
 * Meta's two mandatory app callbacks:
 *  - deauthorize: the user removed the app in Facebook settings → the affected connections stop working.
 *  - data deletion: the user asked Meta to delete their data → we delete the Meta connection data we hold for that user.
 *
 * Both are public POSTs. The ONLY thing trusted is the signed_request, verified against the saved App Secrets; the
 * Meta user id inside it is matched to connections created by that same Meta app. No organization id is ever read
 * from the request — each affected organization is taken from its own connection row, and nothing else of theirs is touched.
 */
@Injectable()
export class MetaPlatformCallbacksService {
  private readonly logger = new Logger(MetaPlatformCallbacksService.name);

  constructor(
    private config: ConfigService,
    private metaConfig: MetaConfigService,
    private audit: AuditService,
    @InjectModel(MetaOrganizationConnection.name) private connectionModel: Model<MetaOrganizationConnectionDocument>,
    @InjectModel(MetaBusinessAsset.name) private assetModel: Model<MetaBusinessAssetDocument>,
    @InjectModel(MetaWebhookSubscription.name) private subscriptionModel: Model<MetaWebhookSubscriptionDocument>,
    @InjectModel(MetaWebhookEvent.name) private eventModel: Model<MetaWebhookEventDocument>,
    @InjectModel(MetaDeletionRequest.name) private deletionModel: Model<MetaDeletionRequestDocument>,
  ) {}

  // ------------------------------------------------------------------ signed_request

  /**
   * Verifies the signed_request against every saved App Secret. Returns the Meta user id plus the ids of the app
   * configuration rows whose secret signed it (so only connections made through that very app can match).
   * Throws 401 with a generic message otherwise.
   */
  async verify(signedRequest: unknown): Promise<{ payload: MetaSignedRequestPayload; configIds: Types.ObjectId[] }> {
    const secrets = await this.metaConfig.allAppSecretsWithConfigIds();
    let payload: MetaSignedRequestPayload | null = null;
    const configIds: Types.ObjectId[] = [];
    for (const { configId, secret } of secrets) {
      const parsed = parseSignedRequest(signedRequest, secret);
      if (parsed) {
        payload = parsed;
        configIds.push(new Types.ObjectId(configId));
      }
    }
    if (!payload) throw new UnauthorizedException('Invalid signed request.');
    return { payload, configIds };
  }

  // ------------------------------------------------------------------ deauthorize

  async deauthorize(signedRequest: unknown): Promise<{ received: true }> {
    const { payload, configIds } = await this.verify(signedRequest);
    const connections = await this.connectionModel.find({
      metaUserId: payload.user_id,
      metaAppConfigurationId: { $in: configIds },
      connectionStatus: { $ne: 'disconnected' },
    });
    for (const conn of connections) {
      const { organizationId, productKey } = conn;
      // Meta has already revoked the grant, so nothing is called at Meta: only this connection's own rows change.
      await this.assetModel.deleteMany({ organizationId, productKey, connectionId: conn._id });
      await this.subscriptionModel.updateMany({ organizationId, productKey }, { $set: { status: 'removed' } });
      await this.connectionModel.updateOne(
        { _id: conn._id },
        {
          $set: { connectionStatus: 'disconnected', disconnectedAt: new Date(), statusReason: 'The app was removed by the user in Meta.' },
          $unset: { encryptedAccessToken: 1, encryptedRefreshToken: 1, tokenExpiry: 1 },
        },
      );
      await this.logAudit(organizationId, 'meta.connection.deauthorized', productKey);
    }
    this.logger.log(`Meta deauthorize callback processed (${connections.length} connection(s) disconnected)`);
    return { received: true };
  }

  // ------------------------------------------------------------------ data deletion

  /** Public base used to build the status URL Meta shows to the user. */
  private statusUrl(code: string): string {
    const base = (this.config.get<string>('PUBLIC_API_BASE_URL') ?? '').trim().replace(/\/+$/, '');
    if (!base) {
      this.logger.error('PUBLIC_API_BASE_URL is not set: cannot build the Meta data-deletion status URL.');
      throw new ServiceUnavailableException('Data deletion is not configured on this server.');
    }
    return `${base}/meta/data-deletion/status?code=${encodeURIComponent(code)}`;
  }

  async requestDeletion(signedRequest: unknown): Promise<{ url: string; confirmation_code: string }> {
    const { payload, configIds } = await this.verify(signedRequest);
    const code = randomBytes(24).toString('base64url');
    const url = this.statusUrl(code); // fail before recording anything if the server cannot give Meta a status URL
    await this.deletionModel.create({
      confirmationCode: code,
      metaUserIdHash: createHash('sha256').update(payload.user_id).digest('hex'),
      status: 'processing',
    });
    try {
      const deleted = await this.deleteDataFor(payload.user_id, configIds);
      await this.deletionModel.updateOne({ confirmationCode: code }, { $set: { status: 'completed', deleted, completedAt: new Date() } });
    } catch (err) {
      // Meta still gets its confirmation code; the failed state is visible on the status URL and can be re-run.
      this.logger.error(`Meta data deletion failed: ${(err as Error).message.slice(0, 200)}`);
      await this.deletionModel.updateOne({ confirmationCode: code }, { $set: { status: 'failed', error: 'Deletion could not be completed.' } });
    }
    return { url, confirmation_code: code };
  }

  /**
   * Deletes Meta connection data for one Meta user, scoped per connection to the organization that owns it:
   * the connection row (tokens, names, ids), its discovered assets, its webhook subscriptions and the stored webhook
   * events routed to that organization for those assets. Everything else of the organization is left alone.
   */
  async deleteDataFor(metaUserId: string, configIds: Types.ObjectId[]): Promise<MetaDeletionCounts> {
    const totals: MetaDeletionCounts = { connections: 0, assets: 0, subscriptions: 0, webhookEvents: 0 };
    const connections = await this.connectionModel.find({ metaUserId, metaAppConfigurationId: { $in: configIds } });
    for (const conn of connections) {
      const { organizationId, productKey } = conn;
      const assets = await this.assetModel.find({ organizationId, productKey, connectionId: conn._id }, { assetId: 1 });
      const subs = await this.subscriptionModel.find({ organizationId, productKey }, { assetId: 1 });
      const assetIds = [...new Set([...assets.map((a) => a.assetId), ...subs.map((s) => s.assetId)])];
      if (assetIds.length) {
        // Events are only removed when they were routed to this organization alone.
        const ev = await this.eventModel.deleteMany({ assetId: { $in: assetIds }, organizationIds: [organizationId] });
        totals.webhookEvents += ev.deletedCount ?? 0;
      }
      totals.assets += (await this.assetModel.deleteMany({ organizationId, productKey, connectionId: conn._id })).deletedCount ?? 0;
      totals.subscriptions += (await this.subscriptionModel.deleteMany({ organizationId, productKey })).deletedCount ?? 0;
      totals.connections += (await this.connectionModel.deleteOne({ _id: conn._id })).deletedCount ?? 0;
      await this.logAudit(organizationId, 'meta.data.deleted', productKey);
    }
    return totals;
  }

  /** Public status lookup by confirmation code. Returns only the state and counts — no identifiers. */
  async deletionStatus(code: string | undefined) {
    if (!code || !CODE_PATTERN.test(code)) throw new BadRequestException('A valid confirmation code is required.');
    const doc = await this.deletionModel.findOne({ confirmationCode: code });
    if (!doc) throw new NotFoundException('No data deletion request was found for this code.');
    return {
      confirmationCode: doc.confirmationCode,
      status: doc.status,
      requestedAt: (doc as unknown as { createdAt?: Date }).createdAt ?? null,
      completedAt: doc.completedAt ?? null,
      deleted: doc.status === 'completed' ? doc.deleted : undefined,
      message:
        doc.status === 'completed'
          ? 'Your Meta connection data has been deleted from Haive.'
          : doc.status === 'failed'
            ? 'The deletion could not be completed automatically. Contact support with this confirmation code.'
            : 'Your data deletion request is being processed.',
    };
  }

  private async logAudit(organizationId: string, action: string, productKey: string) {
    await this.audit
      .log({ userId: 'meta-platform', organizationId, method: 'META', route: `/meta/${productKey}`, statusCode: 200, durationMs: 0, action, metadata: { productKey } })
      .catch(() => undefined);
  }
}
