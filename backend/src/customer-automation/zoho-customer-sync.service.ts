import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { CustomerDirectoryService } from '../customer-intelligence/customer-directory.service';
import { CUSTOMER_MAIL, zohoMessageRecord, ZohoListMessage } from '../customer-intelligence/customer-mail-messages';
import { regionForAccountsServer } from '../zoho-mail/zoho-mail-regions';
import { ZohoMailService } from '../zoho-mail/zoho-mail.service';

export const ZOHO_MAIL_SYNC_STATE = 'customer_zoho_mail_sync_state';
const FIRST_SYNC_DAYS = 60;
/** Per mailbox per folder per run: at most this many list rows are read; the checkpoint only advances when the window was fully covered. */
const MAX_MESSAGES = 400;
const PAGE = 200;
const OVERLAP_MS = 3600_000;
const LEASE_MS = 10 * 60_000;

export interface ZohoSyncResult {
  mailbox: string;
  status: 'ok' | 'needs_reauth' | 'busy' | 'error' | 'no_organization';
  seen: number;
  stored: number;
  message?: string;
}

interface ZohoFolder {
  folderId?: string | number;
  folderType?: string;
}

/**
 * Zoho Mail → Customer Intelligence: the mail exchanged with customers, as METADATA only (sender, recipients, subject,
 * date, thread and message ids — the list's snippet, bodies and attachments are never stored). Same contract as
 * GmailCustomerSyncService: incremental polling every 15 minutes from a saved checkpoint, a per-mailbox lease so two
 * runs never overlap, only messages whose other party is a known customer address are kept, and writes are upserts
 * keyed on the Zoho message id so re-reading can never duplicate. Always calls the mailbox's OWN regional host.
 */
@Injectable()
export class ZohoCustomerSyncService {
  private readonly logger = new Logger(ZohoCustomerSyncService.name);
  private indexesReady = false;
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private http: HttpService,
    private directory: CustomerDirectoryService,
    @Optional() private zoho?: ZohoMailService,
  ) {}

  private async ensureIndexes() {
    if (this.indexesReady) return;
    await Promise.all([
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, provider: 1, mailboxEmail: 1, externalMessageId: 1 }, { unique: true }),
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, customerAddresses: 1, at: -1 }),
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, threadId: 1 }),
      this.connection.collection(ZOHO_MAIL_SYNC_STATE).createIndex({ connectionId: 1 }, { unique: true }),
    ]);
    this.indexesReady = true;
  }

  @Cron('*/15 * * * *')
  @ReportsJobFailures('zoho_customer_sync')
  async syncAll(): Promise<void> {
    if (this.running || !this.zoho) return;
    this.running = true;
    try {
      const connections = await this.connection.collection('zoho_mail_connections').find({ status: { $ne: 'needs_reauth' } }, { projection: { _id: 1 } }).toArray();
      for (const c of connections) {
        try {
          await this.syncConnection(c._id.toString());
        } catch (err) {
          reportJobFailure(err, 'zoho_customer_sync');
          this.logger.error(`Zoho customer sync failed for connection ${c._id.toString()}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async get<T>(url: string, token: string, params?: Record<string, string | number | boolean>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await firstValueFrom(this.http.get<T>(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` }, params, timeout: 30_000 }));
        return data;
      } catch (err) {
        const res = (err as { response?: { status?: number; headers?: Record<string, string> } }).response;
        // Rate limited / brief outage: honour Retry-After, at most three retries.
        if (res?.status && [429, 502, 503, 504].includes(res.status) && attempt < 3) {
          const wait = Math.min(Number(res.headers?.['retry-after']) || 2 * (attempt + 1), 20);
          await new Promise((r) => setTimeout(r, wait * 1000));
          continue;
        }
        throw err;
      }
    }
  }

  async syncConnection(connectionId: string, now = new Date()): Promise<ZohoSyncResult> {
    await this.ensureIndexes();
    const conn = await this.connection.collection('zoho_mail_connections').findOne({ _id: new Types.ObjectId(connectionId) });
    const mailbox = String(conn?.email ?? '');
    const empty = { mailbox, seen: 0, stored: 0 };
    if (!conn || !this.zoho) return { ...empty, status: 'error', message: 'Mailbox not found.' };
    // The organization comes from the connection row itself (set from the OAuth state at connect), falling back to the owner.
    const organizationId = conn.organizationId ? String(conn.organizationId) : await this.organizationOf(String(conn.userId));
    if (!organizationId) return { ...empty, status: 'no_organization' };
    const region = regionForAccountsServer(String(conn.accountsBaseUrl ?? ''));
    if (!region) return { ...empty, status: 'error', message: 'Saved Zoho region is not recognised.' };

    const state = this.connection.collection(ZOHO_MAIL_SYNC_STATE);
    await state.updateOne({ connectionId }, { $setOnInsert: { connectionId, organizationId, userId: String(conn.userId), mailbox, createdAt: now } }, { upsert: true });
    const claimed = await state.findOneAndUpdate(
      { connectionId, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), lastRunAt: now, organizationId } },
      { returnDocument: 'after' },
    );
    if (!claimed) return { ...empty, status: 'busy' };
    const finish = async (r: ZohoSyncResult, checkpoint?: number) => {
      await state.updateOne(
        { connectionId },
        { $set: { lastStatus: r.status, lastMessage: r.message ?? null, ...(r.status === 'ok' ? { lastSuccessAt: now, lastCounts: { seen: r.seen, stored: r.stored } } : {}), ...(checkpoint ? { checkpointMs: checkpoint } : {}) }, $unset: { leaseUntil: '' } },
      );
      await this.zoho!.recordSync(connectionId, { ok: r.status === 'ok', error: r.status === 'ok' ? undefined : r.message });
      if (r.stored > 0) this.directory.invalidate(organizationId);
      return r;
    };

    const token = await this.zoho.accessTokenFor(connectionId);
    if (!token) return finish({ ...empty, status: 'needs_reauth', message: 'Reconnect this Zoho Mail account.' });
    const { emailKeys } = await this.directory.automationIndex(organizationId);
    const previous = typeof claimed.checkpointMs === 'number' ? claimed.checkpointMs : undefined;
    const after = previous ? previous - OVERLAP_MS : now.getTime() - FIRST_SYNC_DAYS * 86_400_000;
    const base = `${region.mailBaseUrl}/api/accounts/${encodeURIComponent(String(conn.zohoAccountId))}`;
    try {
      const folders = (await this.get<{ data?: ZohoFolder[] }>(`${base}/folders`, token)).data ?? [];
      const wanted: { id: string; direction: 'received' | 'sent' }[] = [];
      for (const f of folders) {
        const type = (f.folderType ?? '').toLowerCase();
        if (f.folderId === undefined) continue;
        if (type === 'inbox') wanted.push({ id: String(f.folderId), direction: 'received' });
        else if (type === 'sent') wanted.push({ id: String(f.folderId), direction: 'sent' });
      }
      let seen = 0;
      let stored = 0;
      let complete = true;
      for (const folder of wanted) {
        let start = 1;
        let reached = false;
        let read = 0;
        while (!reached && read < MAX_MESSAGES) {
          const page = (await this.get<{ data?: ZohoListMessage[] }>(`${base}/messages/view`, token, { folderId: folder.id, start, limit: PAGE, sortBy: 'date', sortorder: false, includeto: true })).data ?? [];
          if (page.length === 0) break;
          for (const m of page) {
            const ms = Number(folder.direction === 'sent' ? (m.sentDateTime ?? m.receivedTime) : (m.receivedTime ?? m.sentDateTime));
            if (Number.isFinite(ms) && ms < after) {
              reached = true;
              continue;
            }
            seen += 1;
            const record = zohoMessageRecord({ organizationId, userId: String(conn.userId), mailboxEmail: mailbox, customerKeys: emailKeys, direction: folder.direction }, m);
            if (!record) continue;
            const res = await this.connection
              .collection(CUSTOMER_MAIL)
              .updateOne(
                { organizationId, provider: 'zoho', mailboxEmail: record.mailboxEmail, externalMessageId: record.externalMessageId },
                { $set: { ...record, syncedAt: now }, $setOnInsert: { firstSeenAt: now } },
                { upsert: true },
              );
            stored += res.upsertedCount + res.modifiedCount;
          }
          read += page.length;
          if (page.length < PAGE) break;
          start += page.length;
        }
        if (!reached && read >= MAX_MESSAGES) complete = false;
      }
      return finish({ mailbox, status: 'ok', seen, stored, ...(complete ? {} : { message: 'More mail remains; the next run continues.' }) }, complete ? now.getTime() : undefined);
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response?.status;
      return finish({ ...empty, status: status === 401 ? 'needs_reauth' : 'error', message: `Zoho Mail sync failed${status ? ` (HTTP ${status})` : ''}: ${(err as Error).message}`.slice(0, 300) });
    }
  }

  private async organizationOf(userId: string): Promise<string | undefined> {
    if (!Types.ObjectId.isValid(userId)) return undefined;
    const user = await this.connection.collection('users').findOne({ _id: new Types.ObjectId(userId) }, { projection: { organizationId: 1 } });
    return user?.organizationId ? String(user.organizationId) : undefined;
  }

  /** A user's own connected mailboxes, now (the "Sync now" button). Never another user's. */
  async syncUser(userId: string): Promise<ZohoSyncResult[]> {
    const connections = await this.connection.collection('zoho_mail_connections').find({ userId, status: { $ne: 'needs_reauth' } }, { projection: { _id: 1 } }).toArray();
    const results: ZohoSyncResult[] = [];
    for (const c of connections) results.push(await this.syncConnection(c._id.toString()));
    return results;
  }
}
