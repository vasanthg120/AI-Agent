import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { assertPublicHttpUrl } from '../common/security/ssrf-guard';
import { IntegrationResourcesService, ProviderResourceDefinition } from '../integrations/integration-resources.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { PANTHERAS_POS, PANTHERAS_POS_LABEL, PosQuotation } from './pantheras-pos-payments';
import { PantherasPosPayment, PantherasPosPaymentDocument } from './schemas/pantheras-pos-payment.schema';
import { PantherasPosSyncState, PantherasPosSyncStateDocument } from './schemas/pantheras-pos-sync-state.schema';

export interface PosCredentials {
  baseUrl: string;
  apiKey: string;
}

interface PosAccount {
  tenantId?: string;
  businessName?: string;
  currency?: string;
}

export interface PantherasPosStatus {
  connected: boolean;
  baseUrl?: string;
  businessName?: string;
  currency?: string;
  lastSyncAt?: Date;
  lastError?: string;
  paymentCount?: number;
}

export const POS_PAGE_SIZE = 100;
const MAX_RATE_LIMIT_RETRIES = 3;

/** What the AI agent may read live from the POS (integration_capabilities / integration_execute). Read-only. */
export const POS_AGENT_RESOURCES: ProviderResourceDefinition[] = [
  {
    key: 'quotations',
    name: 'Pantheras POS quotations and payments',
    description: 'Quotations in Pantheras POS with the amount paid, balance due, payment method and date, and pipeline stage.',
    endpoints: [
      {
        key: 'list',
        name: 'List quotations',
        path: '/quotations',
        description:
          'Quotations with status.payment (pending, failed, partially_paid, paid), amounts.paid, amounts.balanceDue, payment.method and payment.paidAt. ' +
          'Query: page, limit (max 100), number (exact quotation number), createdFrom, createdTo, updatedSince (ISO 8601), sort (createdAt, -createdAt, amount, -amount, syncedAt, -syncedAt). ' +
          'There is NO filter for payment status, stage or customer: the POS ignores unknown parameters and returns everything, so check those fields on each row, and read every page (meta.hasMore) before giving a total.',
        queryParams: ['page', 'limit', 'number', 'createdFrom', 'createdTo', 'updatedSince', 'sort'],
      },
      { key: 'get', name: 'Get one quotation', path: '/quotations/{id}', description: 'One quotation by its POS id (the id field from list, not the quotation number).' },
    ],
  },
];

/** The API root: https only, no credentials or query in it. A bare host gets the API's own path. */
export function normalizePosBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new BadRequestException('Enter the full POS API address, e.g. https://pos.pantheras.io/api/v1');
  }
  if (url.protocol !== 'https:') throw new BadRequestException('The POS API address must start with https://');
  if (url.username || url.password || url.search || url.hash) throw new BadRequestException('Enter only the POS API address, without a key or other parameters in it.');
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path || '/api/v1'}`;
}

/** Plain words for a failed POS call. Never includes the request, which carries the API key. */
export function posErrorMessage(err: unknown): string {
  if (err instanceof BadRequestException) return err.message;
  const e = err as { response?: { status?: number }; posMessage?: string };
  if (e.posMessage) return e.posMessage;
  const status = e.response?.status;
  if (status === 401) return 'Pantheras POS rejected this API key. Check that it is complete and still active in the POS.';
  if (status === 403) return 'This API key is not allowed to read quotations. Give it read access in the POS.';
  if (status === 404) return 'No POS API was found at that address. It normally ends in /api/v1.';
  if (status === 429) return 'Pantheras POS is limiting requests right now. Try again in a minute.';
  if (status && status >= 300 && status < 400) return 'That address redirects somewhere else. Enter the POS API address itself.';
  if (status) return `Pantheras POS answered with an error (HTTP ${status}).`;
  return 'Could not reach Pantheras POS. Check the address and try again.';
}

const unexpected = (posMessage: string) => Object.assign(new Error(posMessage), { posMessage });

/**
 * Pantheras POS connection — one per organization: its API address and an API key, kept encrypted by
 * IntegrationsService like every other credential. Built on the POS Integration API v1, whose only available resource
 * is GET /quotations (sales, orders, customers, products, inventory and reports answer 501 "planned"). Read-only: HaiVE
 * never writes to the POS. Payments are pulled by PantherasPosSyncService; the POS offers no webhooks.
 */
@Injectable()
export class PantherasPosService {
  constructor(
    private http: HttpService,
    private integrations: IntegrationsService,
    private resources: IntegrationResourcesService,
    @InjectModel(PantherasPosPayment.name) private paymentModel: Model<PantherasPosPaymentDocument>,
    @InjectModel(PantherasPosSyncState.name) private stateModel: Model<PantherasPosSyncStateDocument>,
  ) {}

  private async get<T>(creds: PosCredentials, path: string, params: Record<string, string | number> = {}, retryWhenLimited = false): Promise<T> {
    const url = `${creds.baseUrl}${path}`;
    await assertPublicHttpUrl(url);
    for (let attempt = 0; ; attempt += 1) {
      try {
        // No redirects: the key must only ever reach the address that was checked above.
        const { data } = await firstValueFrom(this.http.get<T>(url, { params, headers: { Authorization: `Bearer ${creds.apiKey}` }, maxRedirects: 0 }));
        return data;
      } catch (err) {
        const response = (err as { response?: { status?: number; headers?: Record<string, string> } }).response;
        if (!retryWhenLimited || response?.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) throw err;
        const wait = Number(response.headers?.['retry-after'] ?? response.headers?.['ratelimit-reset'] ?? 5);
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number.isFinite(wait) ? wait : 5, 1), 60) * 1000));
      }
    }
  }

  /** Proves the key works: the API root names the account, and one real read shows the key may see quotations. */
  private async verify(creds: PosCredentials): Promise<{ account: PosAccount; quotations: number }> {
    const root = await this.get<{ data?: { account?: PosAccount } }>(creds, '');
    if (!root?.data?.account) throw unexpected('That address answered, but not as the Pantheras POS API. It normally ends in /api/v1.');
    const page = await this.quotationPage(creds, { page: 1, limit: 1 });
    return { account: root.data.account, quotations: page.total };
  }

  async testConnection(baseUrl: string, apiKey: string): Promise<{ ok: boolean; message: string }> {
    try {
      const { account, quotations } = await this.verify({ baseUrl: normalizePosBaseUrl(baseUrl), apiKey });
      return { ok: true, message: `Connected to ${account.businessName ?? 'your POS account'}: ${quotations} quotation${quotations === 1 ? '' : 's'} found.` };
    } catch (err) {
      return { ok: false, message: posErrorMessage(err) };
    }
  }

  async connect(organizationId: string, baseUrlInput: string, apiKey: string): Promise<PantherasPosStatus> {
    const baseUrl = normalizePosBaseUrl(baseUrlInput);
    let account: PosAccount;
    try {
      ({ account } = await this.verify({ baseUrl, apiKey }));
    } catch (err) {
      throw new BadRequestException(posErrorMessage(err));
    }
    await this.integrations.connectWithAuth(organizationId, PANTHERAS_POS, { authType: 'bearer', credentials: { bearerToken: apiKey }, baseUrl }, { skipSync: true });
    // A new connection starts with a full read, whatever an earlier one had reached.
    await this.stateModel.updateOne(
      { organizationId },
      { $set: { tenantId: account.tenantId, businessName: account.businessName, currency: account.currency }, $unset: { lastSuccessAt: 1, lastStatus: 1, lastError: 1 } },
      { upsert: true },
    );
    await this.resources.syncProviderResources(organizationId, PANTHERAS_POS, POS_AGENT_RESOURCES);
    return this.getStatus(organizationId);
  }

  async getStatus(organizationId: string): Promise<PantherasPosStatus> {
    const saved = await this.integrations.status(organizationId, PANTHERAS_POS);
    if (!saved.connected) return { connected: false };
    const [state, paymentCount] = await Promise.all([
      this.stateModel.findOne({ organizationId }).lean(),
      this.paymentModel.countDocuments({ organizationId, paymentStatus: { $ne: 'cancelled' } }),
    ]);
    return {
      connected: true,
      baseUrl: saved.baseUrl,
      businessName: state?.businessName,
      currency: state?.currency,
      lastSyncAt: state?.lastSuccessAt,
      lastError: state?.lastStatus === 'error' ? state.lastError : undefined,
      paymentCount,
    };
  }

  /** Removes the key and the agent's access. Payments already synced stay as history, as with every other source. */
  async disconnect(organizationId: string): Promise<void> {
    await this.resources.removeProviderResources(organizationId, PANTHERAS_POS);
    await this.integrations.disconnect(organizationId, PANTHERAS_POS);
    await this.stateModel.deleteOne({ organizationId });
  }

  /** The newest synced payments, for the Integrations page. */
  listPayments(organizationId: string) {
    return this.paymentModel
      .find({ organizationId })
      .sort({ paymentDate: -1 })
      .limit(100)
      .select({ _id: 0, providerPaymentId: 1, quotationNumber: 1, customerName: 1, amount: 1, quotationTotal: 1, currency: 1, paymentStatus: 1, paymentMethodType: 1, paymentDate: 1 })
      .lean();
  }

  async credentials(organizationId: string): Promise<PosCredentials> {
    const auth = await this.integrations.resolveAuth(organizationId, PANTHERAS_POS);
    if (!auth?.credentials.bearerToken || !auth.baseUrl) throw new BadRequestException(`${PANTHERAS_POS_LABEL} isn’t connected for this organization.`);
    return { baseUrl: normalizePosBaseUrl(auth.baseUrl), apiKey: auth.credentials.bearerToken };
  }

  async quotationPage(
    creds: PosCredentials,
    params: Record<string, string | number>,
    options: { retryWhenLimited?: boolean } = {},
  ): Promise<{ quotations: PosQuotation[]; total: number; hasMore: boolean }> {
    const body = await this.get<{ data?: PosQuotation[]; meta?: { total?: number; hasMore?: boolean } }>(creds, '/quotations', params, options.retryWhenLimited);
    if (!Array.isArray(body?.data) || typeof body.meta?.hasMore !== 'boolean') throw unexpected('Pantheras POS sent quotations in a format HaiVE does not recognise.');
    return { quotations: body.data, total: body.meta.total ?? body.data.length, hasMore: body.meta.hasMore };
  }
}
