import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { reportJobFailure, ReportsJobFailures } from '../agent-monitoring/ingest/failure-reporter';
import { CustomerDirectoryService } from '../customer-intelligence/customer-directory.service';
import { CUSTOMER_MAIL, gmailMessageRecord } from '../customer-intelligence/customer-mail-messages';
import { GmailService } from '../gmail/gmail.service';

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const GMAIL_SYNC_STATE = 'customer_mail_sync_state';
const FIRST_SYNC_DAYS = 60;
/** Per mailbox per run: at most this many messages looked at (list pages of 100). The rest are read next run. */
const MAX_MESSAGES = 300;
const OVERLAP_SECONDS = 3600;
const LEASE_MS = 10 * 60_000;

export interface GmailSyncResult {
  mailbox: string;
  status: 'ok' | 'needs_reauth' | 'busy' | 'error' | 'no_organization';
  seen: number;
  stored: number;
  message?: string;
}

/**
 * Gmail → Customer Intelligence: the mail exchanged with customers, as METADATA only (sender, recipients, subject,
 * date, thread and message ids). Bodies, snippets and attachments are never requested. Only messages whose other party
 * is one of the organization's known customer addresses are stored; everything else is looked at and dropped.
 *
 * Gmail push (Pub/Sub watch) is not set up, so this is incremental polling: every 15 minutes, per connected mailbox,
 * from a saved checkpoint (Gmail's `after:` search), capped per run. Writes are upserts keyed on the Gmail message id,
 * so re-reading can never duplicate. Tokens come from GmailService.accessTokenFor (same refresh as python-agent).
 * Outlook mail keeps flowing through its existing sync (email_intelligence_items / email_sent_items).
 */
@Injectable()
export class GmailCustomerSyncService {
  private readonly logger = new Logger(GmailCustomerSyncService.name);
  private indexesReady = false;
  private running = false;

  constructor(
    @InjectConnection() private connection: Connection,
    private http: HttpService,
    private directory: CustomerDirectoryService,
    @Optional() private gmail?: GmailService,
  ) {}

  private async ensureIndexes() {
    if (this.indexesReady) return;
    await Promise.all([
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, provider: 1, mailboxEmail: 1, externalMessageId: 1 }, { unique: true }),
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, customerAddresses: 1, at: -1 }),
      this.connection.collection(CUSTOMER_MAIL).createIndex({ organizationId: 1, threadId: 1 }),
      this.connection.collection(GMAIL_SYNC_STATE).createIndex({ connectionId: 1 }, { unique: true }),
    ]);
    this.indexesReady = true;
  }

  @Cron('*/15 * * * *')
  @ReportsJobFailures('gmail_customer_sync')
  async syncAll(): Promise<void> {
    if (this.running || !this.gmail) return;
    this.running = true;
    try {
      const connections = await this.connection.collection('gmail_connections').find({ status: { $ne: 'needs_reauth' } }, { projection: { _id: 1, userId: 1 } }).toArray();
      for (const c of connections) {
        try {
          await this.syncConnection(c._id.toString());
        } catch (err) {
          reportJobFailure(err, 'gmail_customer_sync');
          this.logger.error(`Gmail customer sync failed for connection ${c._id.toString()}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** The organizations a user's mailbox belongs to (their own). Never another organization's. */
  private async organizationOf(userId: string): Promise<string | undefined> {
    if (!Types.ObjectId.isValid(userId)) return undefined;
    const user = await this.connection.collection('users').findOne({ _id: new Types.ObjectId(userId) }, { projection: { organizationId: 1 } });
    const org = user?.organizationId;
    return org ? String(org) : undefined;
  }

  async syncConnection(connectionId: string, now = new Date()): Promise<GmailSyncResult> {
    await this.ensureIndexes();
    const conn = await this.connection.collection('gmail_connections').findOne({ _id: new Types.ObjectId(connectionId) }, { projection: { userId: 1, email: 1, status: 1 } });
    const mailbox = String(conn?.email ?? '');
    const empty = { mailbox, seen: 0, stored: 0 };
    if (!conn || !this.gmail) return { ...empty, status: 'error', message: 'Mailbox not found.' };
    const organizationId = await this.organizationOf(String(conn.userId));
    if (!organizationId) return { ...empty, status: 'no_organization' };

    const state = this.connection.collection(GMAIL_SYNC_STATE);
    await state.updateOne({ connectionId }, { $setOnInsert: { connectionId, organizationId, userId: String(conn.userId), mailbox, createdAt: now } }, { upsert: true });
    const claimed = await state.findOneAndUpdate(
      { connectionId, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), lastRunAt: now, organizationId } },
      { returnDocument: 'after' },
    );
    if (!claimed) return { ...empty, status: 'busy' };
    const finish = async (r: GmailSyncResult, checkpoint?: number) => {
      await state.updateOne(
        { connectionId },
        { $set: { lastStatus: r.status, lastMessage: r.message ?? null, ...(r.status === 'ok' ? { lastSuccessAt: now, lastCounts: { seen: r.seen, stored: r.stored } } : {}), ...(checkpoint ? { checkpointSeconds: checkpoint } : {}) }, $unset: { leaseUntil: '' } },
      );
      if (r.stored > 0) this.directory.invalidate(organizationId);
      return r;
    };

    const token = await this.gmail.accessTokenFor(connectionId);
    if (!token) return finish({ ...empty, status: 'needs_reauth', message: 'Reconnect this Gmail account.' });
    const { emailKeys } = await this.directory.automationIndex(organizationId);
    const previous = typeof claimed.checkpointSeconds === 'number' ? claimed.checkpointSeconds : undefined;
    const after = previous ? previous - OVERLAP_SECONDS : Math.floor(now.getTime() / 1000) - FIRST_SYNC_DAYS * 86_400;
    const headers = { Authorization: `Bearer ${token}` };
    try {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const { data } = await firstValueFrom(
          this.http.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`${GMAIL_API}/messages`, {
            headers,
            params: { q: `after:${after} -in:chats -in:spam -in:trash`, maxResults: 100, ...(pageToken ? { pageToken } : {}) },
            timeout: 30_000,
          }),
        );
        ids.push(...(data.messages ?? []).map((m) => m.id));
        pageToken = data.nextPageToken;
      } while (pageToken && ids.length < MAX_MESSAGES);
      // Gmail lists newest first; read oldest first so a cut-short run's checkpoint never skips anything.
      const batch = ids.slice(0, MAX_MESSAGES).reverse();
      let stored = 0;
      let newest = previous ?? after;
      for (const id of batch) {
        const { data } = await firstValueFrom(
          this.http.get(`${GMAIL_API}/messages/${encodeURIComponent(id)}`, {
            headers,
            params: { format: 'metadata', metadataHeaders: ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'In-Reply-To', 'References'] },
            paramsSerializer: { indexes: null },
            timeout: 30_000,
          }),
        );
        const internal = Math.floor(Number((data as { internalDate?: string }).internalDate ?? 0) / 1000);
        if (internal > newest) newest = internal;
        const record = gmailMessageRecord({ organizationId, userId: String(conn.userId), mailboxEmail: mailbox, customerKeys: emailKeys }, data as never);
        if (!record) continue;
        const res = await this.connection
          .collection(CUSTOMER_MAIL)
          .updateOne(
            { organizationId, provider: 'gmail', mailboxEmail: record.mailboxEmail, externalMessageId: record.externalMessageId },
            { $set: { ...record, syncedAt: now }, $setOnInsert: { firstSeenAt: now } },
            { upsert: true },
          );
        stored += res.upsertedCount + res.modifiedCount;
      }
      const complete = ids.length < MAX_MESSAGES;
      return finish({ mailbox, status: 'ok', seen: batch.length, stored, ...(complete ? {} : { message: 'More mail remains; the next run continues.' }) }, complete ? Math.floor(now.getTime() / 1000) : newest);
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response?.status;
      return finish({ ...empty, status: status === 401 ? 'needs_reauth' : 'error', message: `Gmail sync failed${status ? ` (HTTP ${status})` : ''}: ${(err as Error).message}`.slice(0, 300) });
    }
  }

  /** A user's own connected mailboxes, now (the "Sync now" button). */
  async syncUser(userId: string): Promise<GmailSyncResult[]> {
    const connections = await this.connection.collection('gmail_connections').find({ userId, status: { $ne: 'needs_reauth' } }, { projection: { _id: 1 } }).toArray();
    const results: GmailSyncResult[] = [];
    for (const c of connections) results.push(await this.syncConnection(c._id.toString()));
    return results;
  }

  async states(organizationId: string): Promise<Record<string, unknown>[]> {
    return this.connection.collection(GMAIL_SYNC_STATE).find({ organizationId }, { projection: { _id: 0, leaseUntil: 0 } }).toArray();
  }
}
