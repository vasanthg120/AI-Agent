import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ACCOUNTING_PROVIDER_LABEL, ACCOUNTING_PROVIDERS } from '../customer-intelligence/accounting-payments';
import { CRM_PROVIDERS } from '../data-sources/provider-catalog';
import { ACCOUNTING_PAYMENTS, ACCOUNTING_SYNC_STATE } from './accounting-payments.service';
import { AUTOMATION_SETTINGS } from './follow-up-automation.service';
import { GMAIL_SYNC_STATE } from './gmail-customer-sync.service';
import { ZOHO_MAIL_SYNC_STATE } from './zoho-customer-sync.service';
import { JOB_AUTOMATION_STATE } from './job-automation.service';
import { REMITTANCES } from './remittance.service';
import { PANTHERAS_POS, PANTHERAS_POS_LABEL, PANTHERAS_POS_SYNC_STATE } from '../pantheras-pos/pantheras-pos-payments';

type Doc = Record<string, any>;

export type SyncMechanism = 'webhook' | 'webhook_and_polling' | 'polling' | 'nightly_polling' | 'manual';

export interface SourceStatus {
  key: string;
  label: string;
  kind: 'crm' | 'payments' | 'accounting' | 'mail' | 'automation';
  connected: boolean;
  /** How changes reach Haive. Only "webhook" sources are near real time; every other one is as fresh as its last run. */
  mechanism: SyncMechanism;
  mechanismNote: string;
  lastSyncAt?: Date;
  status: 'ok' | 'error' | 'needs_reauth' | 'incomplete_setup' | 'not_connected' | 'never_run' | 'disabled';
  message?: string;
  records?: number;
}

const MECHANISM_NOTE: Record<SyncMechanism, string> = {
  webhook: 'Pushed by the provider as it happens (signed webhook).',
  webhook_and_polling: 'Pushed by the provider as it happens (signed webhook), with a periodic re-read that recovers anything missed.',
  polling: 'Read by Haive on a schedule; changes appear after the next run, not instantly.',
  nightly_polling: 'Read once a night inside the provider’s allowed window (Hoops’ own API rules); changes appear the next morning.',
  manual: 'Entered in Haive.',
};

/**
 * Where each customer-data source stands for one organization: connected or not, HOW it reaches Haive (webhook or
 * polling — never presented as real time when it is polled), when it last succeeded and what went wrong. Read-only.
 */
@Injectable()
export class SyncStatusService {
  constructor(@InjectConnection() private connection: Connection) {}

  async status(organizationId: string): Promise<{ sources: SourceStatus[]; remittances: Record<string, number>; automation: Doc }> {
    const c = (name: string) => this.connection.collection(name);
    const [crmSources, credentials, squareLastEvent, squareFailed, squareLastPayment, posState, outlook, gmailStates, accountingStates, accountingCounts, remittanceCounts, automation] = await Promise.all([
      c('crm_data_sources').find({ organizationId }, { projection: { label: 1, provider: 1, status: 1, sync: 1 } }).toArray(),
      c('integration_credentials').find({ organizationId, provider: { $in: ['square', PANTHERAS_POS, ...ACCOUNTING_PROVIDERS] } }, { projection: { provider: 1, status: 1 } }).toArray(),
      c('square_webhook_events').find({ organizationId }, { projection: { receivedAt: 1 } }).sort({ receivedAt: -1 }).limit(1).toArray(),
      c('square_webhook_events').countDocuments({ organizationId, processed: false, processingError: { $exists: true } }),
      c('square_payment_transactions').find({ organizationId }, { projection: { lastSyncedAt: 1 } }).sort({ lastSyncedAt: -1 }).limit(1).toArray(),
      c(PANTHERAS_POS_SYNC_STATE).findOne({ organizationId }),
      c('outlook_connections').find({ organizationId }, { projection: { email: 1, status: 1, updatedAt: 1 } }).toArray(),
      c(GMAIL_SYNC_STATE).find({ organizationId }).toArray(),
      c(ACCOUNTING_SYNC_STATE).find({ organizationId }).toArray(),
      c(ACCOUNTING_PAYMENTS).aggregate<{ _id: string; n: number }>([{ $match: { organizationId } }, { $group: { _id: '$provider', n: { $sum: 1 } } }]).toArray(),
      c(REMITTANCES).aggregate<{ _id: string; n: number }>([{ $match: { organizationId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray(),
      c(AUTOMATION_SETTINGS).findOne({ organizationId }, { projection: { enabled: 1, lastRunAt: 1 } }),
    ]);
    const sources: SourceStatus[] = [];

    for (const s of crmSources) {
      const provider = String(s.provider ?? '');
      const sync = (s.sync ?? {}) as Doc;
      const failing = sync.lastStatus === 'error';
      const mechanism: SyncMechanism = provider === 'haive_native' ? 'manual' : sync.window ? 'nightly_polling' : provider === 'zapier' || provider === 'custom' ? 'webhook' : 'polling';
      sources.push({
        key: `crm:${s._id.toString()}`,
        label: String(s.label || CRM_PROVIDERS[provider as keyof typeof CRM_PROVIDERS]?.label || provider),
        kind: 'crm',
        connected: s.status === 'active',
        mechanism,
        mechanismNote: MECHANISM_NOTE[mechanism],
        lastSyncAt: sync.lastSuccessAt ?? (failing ? undefined : sync.lastSyncAt),
        status: s.status !== 'active' ? 'not_connected' : failing ? 'error' : sync.lastSuccessAt || sync.lastSyncAt ? 'ok' : mechanism === 'manual' ? 'ok' : 'never_run',
        ...(failing ? { message: String(sync.lastError || 'The last sync failed.') } : {}),
      });
    }

    const square = credentials.find((x) => x.provider === 'square');
    sources.push({
      key: 'square',
      label: 'Square',
      kind: 'payments',
      connected: !!square,
      mechanism: 'webhook_and_polling',
      mechanismNote: `${MECHANISM_NOTE.webhook_and_polling} Re-read every 30 minutes.`,
      lastSyncAt: squareLastPayment[0]?.lastSyncedAt ?? squareLastEvent[0]?.receivedAt,
      status: !square ? 'not_connected' : square.status === 'needs_reauth' ? 'needs_reauth' : squareFailed > 0 ? 'error' : 'ok',
      ...(squareFailed > 0 ? { message: `${squareFailed} webhook event(s) failed to process; the 30-minute reconciliation re-reads them from Square.` } : {}),
    });

    const pos = credentials.find((x) => x.provider === PANTHERAS_POS);
    sources.push({
      key: PANTHERAS_POS,
      label: PANTHERAS_POS_LABEL,
      kind: 'payments',
      connected: !!pos,
      mechanism: 'polling',
      mechanismNote: `${MECHANISM_NOTE.polling} Every 30 minutes, changes since the last successful run.`,
      lastSyncAt: posState?.lastSuccessAt,
      status: !pos ? 'not_connected' : posState?.lastStatus === 'error' ? 'error' : posState?.lastSuccessAt ? 'ok' : 'never_run',
      ...(pos && posState?.lastStatus === 'error' ? { message: String(posState.lastError || 'The last sync failed.') } : {}),
    });

    for (const provider of ACCOUNTING_PROVIDERS) {
      const cred = credentials.find((x) => x.provider === provider);
      const st = accountingStates.find((x) => x.provider === provider);
      sources.push({
        key: provider,
        label: ACCOUNTING_PROVIDER_LABEL[provider],
        kind: 'accounting',
        connected: !!cred,
        mechanism: 'polling',
        mechanismNote: `${MECHANISM_NOTE.polling} Hourly, changes since the last successful run.`,
        lastSyncAt: st?.lastSuccessAt,
        status: !cred ? 'not_connected' : cred.status === 'needs_reauth' ? 'needs_reauth' : !st?.lastStatus ? 'never_run' : st.lastStatus === 'ok' ? 'ok' : ['needs_reauth', 'incomplete_setup', 'not_connected'].includes(st.lastStatus) ? st.lastStatus : 'error',
        ...(st?.lastMessage ? { message: String(st.lastMessage) } : {}),
        records: accountingCounts.find((x) => x._id === provider)?.n ?? 0,
      });
    }

    sources.push({
      key: 'outlook',
      label: 'Outlook',
      kind: 'mail',
      connected: outlook.length > 0,
      mechanism: 'polling',
      mechanismNote: `${MECHANISM_NOTE.polling} Mailboxes are re-read every few minutes; replies sent from Outlook are picked up every 2 minutes.`,
      status: outlook.length === 0 ? 'not_connected' : outlook.some((o) => o.status === 'needs_reauth') ? 'needs_reauth' : 'ok',
      records: outlook.length,
    });

    const gmailOk = gmailStates.filter((g) => g.lastStatus === 'ok');
    sources.push({
      key: 'gmail',
      label: 'Gmail',
      kind: 'mail',
      connected: gmailStates.length > 0,
      mechanism: 'polling',
      mechanismNote: `${MECHANISM_NOTE.polling} Every 15 minutes; message headers only (no bodies or attachments).`,
      lastSyncAt: gmailOk.map((g) => g.lastSuccessAt as Date).sort((a, b) => b.getTime() - a.getTime())[0],
      status: gmailStates.length === 0 ? 'not_connected' : gmailStates.some((g) => g.lastStatus === 'needs_reauth') ? 'needs_reauth' : gmailStates.some((g) => g.lastStatus === 'error') ? 'error' : 'ok',
      ...(gmailStates.find((g) => g.lastMessage) ? { message: String(gmailStates.find((g) => g.lastMessage)!.lastMessage) } : {}),
      records: gmailStates.length,
    });

    const zohoStates = await c(ZOHO_MAIL_SYNC_STATE).find({ organizationId }).toArray();
    const zohoOk = zohoStates.filter((g) => g.lastStatus === 'ok');
    sources.push({
      key: 'zoho_mail',
      label: 'Zoho Mail',
      kind: 'mail',
      connected: zohoStates.length > 0,
      mechanism: 'polling',
      mechanismNote: `${MECHANISM_NOTE.polling} Every 15 minutes; message headers only (no bodies or attachments).`,
      lastSyncAt: zohoOk.map((g) => g.lastSuccessAt as Date).sort((a, b) => b.getTime() - a.getTime())[0],
      status: zohoStates.length === 0 ? 'not_connected' : zohoStates.some((g) => g.lastStatus === 'needs_reauth') ? 'needs_reauth' : zohoStates.some((g) => g.lastStatus === 'error') ? 'error' : 'ok',
      ...(zohoStates.find((g) => g.lastMessage) ? { message: String(zohoStates.find((g) => g.lastMessage)!.lastMessage) } : {}),
      records: zohoStates.length,
    });

    // Job board columns kept in step with Hoops, provider payments and the job's own POs (job-automation.service.ts).
    const jobAuto = await c(JOB_AUTOMATION_STATE).findOne({ organizationId }, { projection: { enabled: 1, lastStatus: 1, lastMessage: 1, lastSuccessAt: 1, lastCounts: 1 } });
    const jobAutoOn = jobAuto?.enabled !== false;
    sources.push({
      key: 'job_automation',
      label: 'Job board automation',
      kind: 'automation',
      connected: jobAutoOn,
      mechanism: 'polling',
      mechanismNote: `${MECHANISM_NOTE.polling} Every 15 minutes, and shortly after any payment arrives. Active Clients follows Hoops' job, Overall Status follows provider-confirmed payments, Purchasing follows the job's purchase orders.`,
      lastSyncAt: jobAuto?.lastSuccessAt,
      status: !jobAutoOn ? 'disabled' : !jobAuto?.lastStatus ? 'never_run' : jobAuto.lastStatus === 'ok' ? 'ok' : 'error',
      ...(jobAuto?.lastMessage ? { message: String(jobAuto.lastMessage) } : {}),
      ...(jobAuto?.lastCounts ? { records: Number(jobAuto.lastCounts.jobs) || 0 } : {}),
    });

    return {
      sources,
      remittances: Object.fromEntries(remittanceCounts.map((r) => [r._id, r.n])),
      automation: { enabled: automation?.enabled === true, lastRunAt: automation?.lastRunAt },
    };
  }
}
