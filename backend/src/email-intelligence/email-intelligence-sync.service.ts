import { HttpService } from '@nestjs/axios';
import { archivedOrganizationIds } from '../common/archived-organizations';
import { HttpException, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { IntelligenceEventsService } from '../intelligence/events/intelligence-events.service';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { AgentExecution, AgentExecutionDocument } from '../command-center/schemas/agent-execution.schema';
import { CustomerActivityService, TodaysEmail } from '../crm/customer-activity.service';
import { OutlookConnection, OutlookConnectionDocument } from '../outlook/schemas/outlook-connection.schema';
import { UsersService } from '../users/users.service';
import { EmailSyncCheckpoint, EmailSyncCheckpointDocument, UnstoredMessage } from './schemas/email-sync-checkpoint.schema';
import { EmailSyncJob, EmailSyncJobDocument } from './schemas/email-sync-job.schema';
import { EmailConversationService } from './email-conversation.service';
import { EmailHistoryService, SentMessage } from './email-history.service';
import { analysisFailureReason, AUTO_DRAFT_MAX_AGE_DAYS, EmailIntelligenceService } from './email-intelligence.service';
import { ReportsJobFailures, reportJobFailure } from '../agent-monitoring/ingest/failure-reporter';
import { scrubSecrets } from '../common/security/redact';

export interface SyncMailboxResult {
  connected: boolean;
  scannedCount: number;
  newItemsCount: number;
  /** New mail stored without an AI reading (no credits / AI unavailable); it is tracked and retried. */
  deferredCount?: number;
  /** Emails found to have been answered in Outlook. */
  answeredCount?: number;
  /** Another sync of this mailbox was already running, so this one did nothing. */
  alreadyRunning?: boolean;
  /** There is still mail to read; the next runs go on from where this one stopped. */
  moreToRead?: boolean;
  /** Messages that were read but could not be stored; they are listed and tried again. */
  failedCount?: number;
}

/** What a live fetch (a page showing the mailbox was opened) found. */
export interface LiveFetchResult {
  connected: boolean;
  /** New emails now in the inbox (the AI reads them next). */
  newItemsCount: number;
  /** Emails found to have been answered in Outlook. */
  answeredCount: number;
  /** False when the mailbox was read moments ago (or is being read): nothing was asked of Outlook. */
  checked: boolean;
  /** Another read of this mailbox (the half-hourly AI sync) is under way. */
  alreadyRunning?: boolean;
}

export type SyncTrigger = 'user' | 'scheduled' | 'live';

export interface ReplyRefreshResult {
  connected: boolean;
  /** Emails newly found answered. */
  answered: number;
  /** False when the mailbox was checked moments ago and this call was skipped. */
  checked: boolean;
}

interface InboxResponse {
  connected: boolean;
  emails: TodaysEmail[];
  truncated?: boolean;
  mailboxAddresses?: string[];
}

/** One page of a mailbox folder, oldest first (python-agent's `order=asc`). */
interface MailPage<T> {
  connected: boolean;
  emails?: T[];
  items?: T[];
  nextCursor?: string | null;
  cursorExpired?: boolean;
  /** Time of the last message on the page, including ones that were filtered out. */
  through?: string | null;
  mailboxAddresses?: string[];
}

/** Where a walk through a folder stands after a page. */
interface WalkPosition {
  position: Date;
  cursor?: string;
  done: boolean;
}

/** A mailbox being caught up, and messages that could not be stored. */
export interface SyncProgress {
  /** Set while older mail is still being read. */
  catchingUp: { readThrough: Date; stored: number } | null;
  unstored: { count: number; givenUp: number; oldestAt: Date | null; reason: string | null };
}

// Phase 21 follow-up — a genuinely richer response, no longer the same
// shape as SyncMailboxResult: breaks "new" down into what's already stored,
// what the deterministic gates would auto-skip (no LLM cost), and what
// would actually spend a real AI call, plus a real (not guessed) token
// estimate once history exists.
export interface SyncPreviewResult {
  connected: boolean;
  scannedCount: number;
  alreadyAnalyzedCount: number;
  autoSkippedCount: number;
  willAnalyzeCount: number;
  /** The window holds more mail than a preview counts; the sync itself reads all of it. */
  moreThanCounted?: boolean;
  estimatedInputTokens: number | null;
  estimatedOutputTokens: number | null;
  estimatedBasis: 'historical_average' | 'no_history';
  lastSyncedAt: string | null;
}

export interface ProviderHealthStatus {
  provider: 'anthropic' | 'groq';
  status: 'available' | 'degraded' | 'unknown';
  lastCheckedAt: string | null;
  lastError: string | null;
}

// How many recent real email_analyze calls to average over for the token
// estimate — small enough to react to a recent shift (e.g. longer threads),
// large enough not to be thrown off by one unusually long/short email.
const HISTORY_SAMPLE_SIZE = 20;

// Ways in: a button-triggered sync of the caller's own mailbox (POST /sync), a
// live fetch when a page showing the mailbox opens, the half-hourly sweep of
// every connected mailbox, and the continuation of mailboxes that are behind.
// All go through syncMyMailbox, so they can never classify the same mail
// differently. (The sweep is every 30 minutes because an always-on 3-minute
// poll was once the largest automatic AI cost in the app.)
//
// Where a run starts is remembered per mailbox (EmailSyncCheckpoint) and moves
// only over mail that has been stored. Reading a message twice is safe and
// cheap: the unique index on {userId, externalMessageId} means it costs a
// lookup, never a second AI call.
//
// A mailbox that has never been synced starts a day back; older mail is brought
// in on request (EmailHistoryService.importHistory).
const SYNC_LOOKBACK_HOURS = 24;

// Mail older than this when the sync first sees it (a mailbox that was away for
// weeks) is stored and tracked like everything else, but not sent to the AI on
// its own: a long gap must not turn into thousands of billed calls. The owner
// can have it read and drafted on request, as with imported history.
const AI_READ_MAX_AGE_DAYS = 14;

// How far back the first position of a mailbox can be put from its old sync
// records. Mail from before that is the history import's job.
const MAX_FIRST_WINDOW_DAYS = 180;

// External-reply detection's own lookback cap — bounds how far back the
// Sent Items fetch can reach even if a pending item has sat unanswered
// (by this app's own tracking) for a very long time, so one old stray item
// can never force an unbounded Graph query.
const EXTERNAL_REPLY_LOOKBACK_DAYS = 180;

// How far back each sync reads Sent Items to keep them (idempotent — already-stored messages are skipped).
const SENT_KEEP_LOOKBACK_DAYS = 3;

// Each sync re-reads this much before the previous run's START. Mail that
// arrived while that run was reading the mailbox would otherwise fall between
// the two windows; re-reading is free, since stored messages are skipped.
const SYNC_OVERLAP_MINUTES = 15;
// A 'running' sync that has not said it is alive for this long has crashed.
const SYNC_LOCK_STALE_MS = 5 * 60_000;
// The same for a run from before runs reported in: judged by when it started.
const SYNC_LOCK_STALE_WITHOUT_HEARTBEAT_MS = 15 * 60_000;
const SYNC_HEARTBEAT_MS = 60_000;
// A message that could not be stored holds the mailbox's position for this many
// runs; after that it is set aside (listed, not forgotten) so the rest can go on.
const UNSTORED_MAX_ATTEMPTS = 5;
// Unstored messages remembered one by one. Beyond this something is wrong with
// the store itself, and the position simply stays put until it works again.
const UNSTORED_MAX_TRACKED = 200;
// A page on which nothing could be stored at all, this many times over, is an outage.
const PAGE_FAILURES_ARE_AN_OUTAGE = 20;
// The reply check (Sent Items only, no AI) runs at most this often per mailbox.
const REPLY_REFRESH_MIN_INTERVAL_MS = 45_000;
// A live fetch (an open inbox, a page opening) asks Outlook at most this often per mailbox.
const LIVE_FETCH_MIN_INTERVAL_MS = 30_000;
// AI readings retried per sync for mail stored while the AI was unavailable.
const ANALYSIS_RETRY_BATCH = 15;
// Open conversations checked against the mailbox (deleted / moved) per sync.
const MAILBOX_CHECK_BATCH = 100;
// Drafts written per auto-draft pass (each one is a billed AI call), and the most a single click may ask for.
export const AUTO_DRAFT_BATCH = 10;
const DRAFT_RUN_MAX = 25;

/** What one drafting run did. */
export interface DraftRunResult {
  startedAt: Date;
  finishedAt?: Date;
  /** Emails the AI wrote a reply for. */
  drafted: number;
  /** Emails the AI read and wrote nothing for: no reply is needed, or it is one to write by hand. */
  noDraft: number;
  /** Why the run stopped early, in words a person can act on (credits used up, the AI unreachable). */
  error?: string;
}

/** Whether a mailbox is being read (see EmailIntelligenceSyncService.mailboxHealth). */
export interface MailboxHealth {
  status: 'ok' | 'failing' | 'never_synced';
  lastSuccessAt?: Date;
  failingSince?: Date;
  failedRuns?: number;
  reason?: string;
}

/** A failed sync's error, in words for the mailbox owner. */
export function describeSyncError(error: string | null | undefined): string {
  const raw = (error ?? '').trim();
  if (!raw) return 'The last sync stopped without saying why. HaiVE tries again every 30 minutes.';
  // Already written for people (the AI service's own reasons, our own messages).
  if (!/^(Request failed with status code|timeout of|connect E|getaddrinfo|socket hang up)/i.test(raw)) return raw;
  if (/status code 503/i.test(raw)) return 'HaiVE’s AI service couldn’t read the mailbox right now. HaiVE tries again every 30 minutes.';
  if (/status code 50[02]/i.test(raw)) return 'The mailbox couldn’t be read: Microsoft 365 or HaiVE’s AI service answered with an error. HaiVE tries again every 30 minutes.';
  if (/status code 40[13]/i.test(raw)) return 'Microsoft refused to let HaiVE read this mailbox. Reconnect it in Settings → Integrations.';
  if (/timeout/i.test(raw)) return 'Microsoft 365 took too long to answer. HaiVE tries again every 30 minutes.';
  if (/ECONNREFUSED|connect E|getaddrinfo|socket hang up/i.test(raw)) return 'HaiVE’s AI service, which reads the mailbox, isn’t running. It needs to be started again.';
  return raw;
}

/**
 * A sync the person started that failed, as an error they can read: the AI
 * service's own reason when it gave one, else the HTTP failure in words — not
 * a bare "Internal server error".
 */
export function readableSyncFailure(err: unknown): Error {
  if (err instanceof HttpException) return err;
  const detail = (err as { response?: { data?: { detail?: unknown } } }).response?.data?.detail;
  return new ServiceUnavailableException(describeSyncError(typeof detail === 'string' && detail.trim() ? detail : (err as Error)?.message));
}

@Injectable()
export class EmailIntelligenceSyncService {
  private readonly logger = new Logger(EmailIntelligenceSyncService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(OutlookConnection.name) private connectionModel: Model<OutlookConnectionDocument>,
    @InjectModel(EmailSyncJob.name) private syncJobModel: Model<EmailSyncJobDocument>,
    @InjectModel(AgentExecution.name) private agentExecutionModel: Model<AgentExecutionDocument>,
    private usersService: UsersService,
    private customerActivityService: CustomerActivityService,
    private emailIntelligenceService: EmailIntelligenceService,
    private emailHistory: EmailHistoryService,
    private conversations: EmailConversationService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    @InjectModel(EmailSyncCheckpoint.name) private checkpointModel: Model<EmailSyncCheckpointDocument>,
    // Tells Haive's customer agent new mail arrived. Optional: the tests build this service without it.
    @Optional() private intelligenceEvents?: IntelligenceEventsService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  /**
   * How much one run does before leaving the rest to the next one. The rest is
   * never dropped: the position says where to go on, and a mailbox that is
   * behind is continued every few minutes (continueUnfinishedSyncs).
   */
  readonly limits = {
    pageSize: 250,
    runMs: { live: 15_000, user: 60_000, scheduled: 5 * 60_000 } as Record<SyncTrigger, number>,
    /** AI readings done while the sync waits; the others follow in the background (readWaiting). */
    inlineAi: 25,
  };

  // Where a mailbox without a position yet starts. Its old sync records say how
  // far it was read: from the last run that finished, and further back when a
  // run before that failed to store some mail or stopped with more to read (the
  // old sync read the newest mail first and dropped the rest of such a window).
  // A failed run never looked at the mailbox, so it does not count.
  private async firstPosition(userId: string, mailboxEmail: string): Promise<Date> {
    const floor = new Date(Date.now() - SYNC_LOOKBACK_HOURS * 60 * 60_000);
    // The old records do not say which mailbox they read. With a position for
    // another mailbox of this person, they are not about this one.
    if (await this.checkpointModel.exists({ userId, mailboxEmail: { $ne: mailboxEmail } })) return floor;
    const cap = new Date(Date.now() - MAX_FIRST_WINDOW_DAYS * 24 * 60 * 60_000);
    const [lastGoodJob, unrecovered] = await Promise.all([
      this.syncJobModel
        .findOne({ userId, status: { $in: ['completed', 'completed_with_errors'] } })
        .sort({ createdAt: -1 })
        .exec(),
      this.syncJobModel
        .findOne({ userId, $or: [{ failedCount: { $gt: 0 } }, { truncated: true }], failuresRecovered: { $ne: true }, startedAt: { $gte: cap } })
        .sort({ startedAt: 1 })
        .exec(),
    ]);
    // From the run's START: mail that arrived while it was reading is read again.
    let position = lastGoodJob?.startedAt ?? floor;
    if (unrecovered) {
      const hole = unrecovered.windowStart ?? new Date(unrecovered.startedAt.getTime() - SYNC_LOOKBACK_HOURS * 60 * 60_000);
      if (hole < position) position = hole;
    }
    return position < cap ? cap : position;
  }

  private async checkpointFor(organizationId: string, userId: string, mailboxEmail: string): Promise<EmailSyncCheckpointDocument> {
    const existing = await this.checkpointModel.findOne({ userId, mailboxEmail }).exec();
    if (existing) return existing;
    const coveredThrough = await this.firstPosition(userId, mailboxEmail);
    try {
      return await this.checkpointModel.create({ organizationId, userId, mailboxEmail, coveredThrough });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      return (await this.checkpointModel.findOne({ userId, mailboxEmail }).exec())!;
    }
  }

  /**
   * Reads a folder oldest first, page by page, from `from` on. After each page
   * `onPage` stores it and then records the position it is given, so whatever
   * stops the walk, everything before the recorded position is safe.
   *
   * The next page is asked for by the time the last one reached, not by
   * Outlook's continuation link: that link counts messages, so one deleted or
   * moved meanwhile would push another past unseen. The link is used only when
   * one instant holds more than a page, and starts that instant again if it expired.
   */
  private async walk<T>(
    userId: string,
    folder: 'messages-since' | 'sent-since',
    start: { from: Date; until?: Date; cursor?: string },
    onPage: (messages: T[], at: WalkPosition, page: MailPage<T>) => Promise<void>,
    goOn: () => boolean,
  ): Promise<{ connected: boolean; done: boolean; pages: number }> {
    let position = start.from;
    let cursor = start.cursor;
    let pages = 0;
    let expired = 0;
    for (;;) {
      const { data } = await firstValueFrom(
        this.http.get<MailPage<T>>(`${this.pythonAgentUrl}/outlook/${folder}`, {
          params: {
            since: position.toISOString(),
            order: 'asc',
            limit: this.limits.pageSize,
            ...(start.until ? { until: start.until.toISOString() } : {}),
            ...(cursor ? { cursor } : {}),
          },
          headers: { Authorization: `Bearer ${this.graphToken(userId)}` },
        }),
      );
      if (!data.connected) {
        // Disconnected half way: what was read so far is stored and stays.
        if (pages > 0) throw new Error('Outlook was disconnected while the mailbox was being read.');
        return { connected: false, done: false, pages };
      }
      if (data.cursorExpired) {
        expired += 1;
        if (expired > 3) throw new Error('Outlook keeps refusing to continue reading this mailbox.');
        cursor = undefined;
        continue;
      }
      pages += 1;
      const through = data.through ? new Date(data.through) : null;
      const done = !data.nextCursor;
      if (!done && through && through > position) {
        position = through;
        cursor = undefined;
      } else {
        cursor = data.nextCursor ?? undefined;
      }
      await onPage(data.emails ?? data.items ?? [], { position, cursor, done }, data);
      if (done) return { connected: true, done: true, pages };
      if (!goOn()) return { connected: true, done: false, pages };
    }
  }

  // Cheap, LLM-free — same connection/lookback/fetch as syncMyMailbox but
  // stops short of ever calling analyzeAndCreate. Deliberately skips
  // gatherCorrelationContext too (only needed to build analyzeAndCreate's
  // context, not to count), so this is meaningfully cheaper than a real
  // sync, not just "the loop minus the LLM call". Phase 21 follow-up: also
  // dry-runs the same deterministic skip gates the real sync applies (via
  // wouldSkipLlmAnalysis), so "will analyze" reflects what will actually
  // happen, not just "not seen before" — and pulls a real historical-average
  // token estimate rather than ever guessing one.
  async previewSync(userId: string): Promise<SyncPreviewResult> {
    const notConnected: SyncPreviewResult = {
      connected: false,
      scannedCount: 0,
      alreadyAnalyzedCount: 0,
      autoSkippedCount: 0,
      willAnalyzeCount: 0,
      estimatedInputTokens: null,
      estimatedOutputTokens: null,
      estimatedBasis: 'no_history',
      lastSyncedAt: null,
    };
    const user = await this.usersService.findById(userId);
    const connection = await this.connectionModel.findOne({ userId, isActive: true }).exec();
    if (!user || !connection) return notConnected;

    const checkpoint = await this.checkpointModel.findOne({ userId, mailboxEmail: connection.email }).exec();
    const from = checkpoint?.coveredThrough ?? (await this.firstPosition(userId, connection.email));
    const since = new Date(from.getTime() - SYNC_OVERLAP_MINUTES * 60_000).toISOString();
    const token = this.jwt.sign({ sub: userId }, { expiresIn: '5m' });
    const { data } = await firstValueFrom(
      this.http.get<InboxResponse>(`${this.pythonAgentUrl}/outlook/messages-since`, {
        params: { since },
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    if (!data.connected) return notConnected;

    let alreadyAnalyzedCount = 0;
    let autoSkippedCount = 0;
    let willAnalyzeCount = 0;
    const ownAddresses = await this.conversations.rememberAddresses(userId, connection.email, data.mailboxAddresses);
    const aiReadsSince = Date.now() - AI_READ_MAX_AGE_DAYS * 24 * 60 * 60_000;
    for (const email of data.emails) {
      const exists = await this.emailIntelligenceService.alreadyStored(userId, email);
      if (exists) {
        alreadyAnalyzedCount += 1;
        continue;
      }
      if (new Date(email.receivedAt).getTime() < aiReadsSince || this.emailIntelligenceService.wouldSkipLlmAnalysis(email, connection.email, ownAddresses)) {
        autoSkippedCount += 1;
      } else {
        willAnalyzeCount += 1;
      }
    }

    const [estimate, lastJob] = await Promise.all([
      this.estimateTokenUsage(user.organizationId, willAnalyzeCount),
      this.syncJobModel
        .findOne({ userId, status: { $ne: 'running' } })
        .sort({ createdAt: -1 })
        .exec(),
    ]);

    return {
      connected: true,
      scannedCount: data.emails.length,
      alreadyAnalyzedCount,
      autoSkippedCount,
      willAnalyzeCount,
      moreThanCounted: !!data.truncated,
      estimatedInputTokens: estimate.inputTokens,
      estimatedOutputTokens: estimate.outputTokens,
      estimatedBasis: estimate.basis,
      lastSyncedAt: lastJob?.completedAt?.toISOString() ?? null,
    };
  }

  // Averages real token counts from this org's own recent, successful
  // email_analyze calls (see anthropic_client.py's Phase 21 follow-up
  // tracing addition) — never a flat guessed constant. No history yet
  // (a fresh org, or before that tracing shipped) means an honest "we don't
  // know yet" rather than a fabricated number.
  private async estimateTokenUsage(
    organizationId: string,
    willAnalyzeCount: number,
  ): Promise<{ inputTokens: number | null; outputTokens: number | null; basis: 'historical_average' | 'no_history' }> {
    if (willAnalyzeCount === 0) return { inputTokens: 0, outputTokens: 0, basis: 'no_history' };

    const recent = await this.agentExecutionModel
      .find({ organizationId, name: 'email_analyze', success: true })
      .sort({ occurredAt: -1 })
      .limit(HISTORY_SAMPLE_SIZE)
      .exec();
    if (recent.length === 0) return { inputTokens: null, outputTokens: null, basis: 'no_history' };

    const avgInput = recent.reduce((sum, r) => sum + (r.inputTokens ?? 0), 0) / recent.length;
    const avgOutput = recent.reduce((sum, r) => sum + (r.outputTokens ?? 0), 0) / recent.length;
    return {
      inputTokens: Math.round(avgInput * willAnalyzeCount),
      outputTokens: Math.round(avgOutput * willAnalyzeCount),
      basis: 'historical_average',
    };
  }

  // Derived from this org's own real recent call telemetry, never a live
  // ping (no extra cost, always available) — the most recent llm-kind
  // execution per provider tells us whether the last real attempt succeeded.
  // 'unknown' (not "available") when no history exists yet, so an untested
  // provider is never presented as confirmed healthy.
  async getProviderHealth(organizationId: string): Promise<ProviderHealthStatus[]> {
    const providers: ('anthropic' | 'groq')[] = ['anthropic', 'groq'];
    return Promise.all(
      providers.map(async (provider) => {
        const latest = await this.agentExecutionModel.findOne({ organizationId, provider, kind: 'llm' }).sort({ occurredAt: -1 }).exec();
        if (!latest) return { provider, status: 'unknown' as const, lastCheckedAt: null, lastError: null };
        return {
          provider,
          status: latest.success ? ('available' as const) : ('degraded' as const),
          lastCheckedAt: latest.occurredAt?.toISOString() ?? null,
          lastError: latest.success ? null : (latest.error ?? null),
        };
      }),
    );
  }

  private graphToken(userId: string): string {
    return this.jwt.sign({ sub: userId }, { expiresIn: '5m' });
  }

  // In-process guard for the cheap reply check (the full sync takes a real,
  // cross-process lock — see acquireSyncLock).
  private readonly replyRefreshes = new Map<string, { at: number; running?: Promise<ReplyRefreshResult> }>();

  // One sync per mailbox at a time, across every backend process: the lock is
  // the 'running' job document itself, made unique per user by an index. A
  // crashed run's lock is released once it is clearly stale.
  private async acquireSyncLock(
    organizationId: string,
    userId: string,
    triggeredBy: SyncTrigger,
    startedAt: Date,
    windowStart: Date,
  ): Promise<EmailSyncJobDocument | null> {
    await this.syncJobModel
      .updateMany(
        {
          userId,
          status: 'running',
          $or: [
            { heartbeatAt: { $lt: new Date(startedAt.getTime() - SYNC_LOCK_STALE_MS) } },
            { heartbeatAt: { $exists: false }, startedAt: { $lt: new Date(startedAt.getTime() - SYNC_LOCK_STALE_WITHOUT_HEARTBEAT_MS) } },
          ],
        },
        { $set: { status: 'failed', completedAt: startedAt, error: 'The sync stopped before finishing.' } },
      )
      .exec();
    try {
      return await this.syncJobModel.create({ organizationId, userId, status: 'running', triggeredBy, startedAt, heartbeatAt: startedAt, windowStart });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null;
      throw err;
    }
  }

  // Reads Sent Items that have not been read yet, keeps them, and learns the
  // mailbox's own addresses. Two stretches: what was sent since last time (the
  // last few days are always looked at again), and — when an email older than
  // any sent mail read so far is waiting for a reply — the older stretch that
  // could hold its answer, which is then remembered and not read again.
  private async pullSent(
    userId: string,
    organizationId: string,
    mailboxEmail: string,
    checkpoint: EmailSyncCheckpointDocument,
    goOn: () => boolean,
  ): Promise<{ connected: boolean; done: boolean }> {
    const recent = new Date(Date.now() - SENT_KEEP_LOOKBACK_DAYS * 24 * 60 * 60_000);
    const startedAt = new Date();
    const id = { _id: checkpoint._id };
    const store = async (items: SentMessage[]) => {
      if (items.length > 0) await this.emailHistory.storeSent(organizationId, userId, mailboxEmail, items);
    };

    const resume = checkpoint.sentThrough
      ? new Date(checkpoint.sentThrough.getTime() - SYNC_OVERLAP_MINUTES * 60_000)
      : new Date(checkpoint.coveredThrough.getTime() - 60 * 60_000);
    const from = resume < recent ? resume : recent;
    const knownFrom = checkpoint.sentFrom;
    let first = true;
    const forward = await this.walk<SentMessage>(
      userId,
      'sent-since',
      { from },
      async (items, at, page) => {
        if (first) await this.conversations.rememberAddresses(userId, mailboxEmail, page.mailboxAddresses);
        first = false;
        await store(items);
        const through = at.done ? startedAt : at.position;
        const joined = !knownFrom || at.done || through >= knownFrom;
        await this.checkpointModel.updateOne(id, { $max: { sentThrough: through }, ...(joined ? { $min: { sentFrom: from } } : {}) }).exec();
      },
      goOn,
    );
    if (!forward.connected) return { connected: false, done: false };
    if (!forward.done) return { connected: true, done: false };

    const oldestPending = await this.emailIntelligenceService.getEarliestPendingReceivedAt(userId);
    const lookbackFloor = new Date(Date.now() - EXTERNAL_REPLY_LOOKBACK_DAYS * 24 * 60 * 60_000);
    const needed = oldestPending && oldestPending < lookbackFloor ? lookbackFloor : oldestPending;
    const sentFrom = knownFrom && knownFrom < from ? knownFrom : from;
    if (!needed || needed >= sentFrom) return { connected: true, done: true };

    // Go on with a stretch already begun when it reaches back far enough.
    const begun = checkpoint.sentBackfillFrom && checkpoint.sentBackfillFrom <= needed && checkpoint.sentBackfillThrough ? checkpoint : null;
    const backfillFrom = begun?.sentBackfillFrom ?? needed;
    const backfill = await this.walk<SentMessage>(
      userId,
      'sent-since',
      { from: begun?.sentBackfillThrough ?? backfillFrom, until: new Date(sentFrom.getTime() + 1000) },
      async (items, at) => {
        await store(items);
        await this.checkpointModel
          .updateOne(
            id,
            at.done
              ? { $min: { sentFrom: backfillFrom }, $unset: { sentBackfillFrom: '', sentBackfillThrough: '' } }
              : { $set: { sentBackfillFrom: backfillFrom, sentBackfillThrough: at.position } },
          )
          .exec();
      },
      goOn,
    );
    return { connected: backfill.connected, done: backfill.done };
  }

  /**
   * The cheap, AI-free half of a sync: reads the mailbox's Sent Items and
   * settles which conversations have been answered. This is what makes a
   * reply typed in Outlook show up here within a couple of minutes — it runs
   * on a short timer and whenever the inbox page is open, and costs one
   * Outlook request. It never reads new inbound mail and never calls the AI.
   */
  async refreshReplies(userId: string, options: { force?: boolean } = {}): Promise<ReplyRefreshResult> {
    const state = this.replyRefreshes.get(userId);
    if (state?.running) return state.running;
    if (!options.force && state && Date.now() - state.at < REPLY_REFRESH_MIN_INTERVAL_MS) return { connected: true, answered: 0, checked: false };

    const running = (async (): Promise<ReplyRefreshResult> => {
      const user = await this.usersService.findById(userId);
      const connection = await this.connectionModel.findOne({ userId, isActive: true }).exec();
      if (!user || !connection || connection.status === 'needs_reauth') return { connected: false, answered: 0, checked: true };
      // Cheap (no Outlook, no AI): an open inbox sheds automated mail within a minute.
      await this.emailIntelligenceService.quietAutomatedMail(userId).catch(() => 0);
      const checkpoint = await this.checkpointFor(user.organizationId, userId, connection.email);
      const deadline = Date.now() + this.limits.runMs.live;
      const sent = await this.pullSent(userId, user.organizationId, connection.email, checkpoint, () => Date.now() < deadline);
      if (!sent.connected) return { connected: false, answered: 0, checked: true };
      const { answered } = await this.conversations.reconcile(userId);
      if (answered > 0) await this.emailHistory.maintainFollowUps(userId).catch(() => undefined);
      return { connected: true, answered, checked: true };
    })();
    this.replyRefreshes.set(userId, { at: Date.now(), running });
    try {
      return await running;
    } finally {
      this.replyRefreshes.set(userId, { at: Date.now() });
    }
  }

  // Every 2 minutes, for every connected mailbox that has something waiting:
  // has it been answered in Outlook? No AI, one Outlook request per mailbox.
  @Cron('*/2 * * * *')
  @ReportsJobFailures('email_reply_refresh')
  async runScheduledReplyRefresh(): Promise<void> {
    const connections = await this.connectionModel
      .find({ isActive: true, status: { $ne: 'needs_reauth' }, organizationId: { $nin: await archivedOrganizationIds(this.connectionModel.db) } })
      .select('userId organizationId')
      .lean()
      .exec();
    for (const connection of connections) {
      try {
        if (!(await this.emailIntelligenceService.getEarliestPendingReceivedAt(connection.userId))) continue;
        await this.refreshReplies(connection.userId);
      } catch (err) {
        reportJobFailure(err, 'email_reply_refresh', connection.organizationId);
        // The AI service's own reason ("couldn't reach Microsoft 365…"), not just "status code 500".
        this.logger.warn(`Reply check failed for user ${connection.userId}: ${readableSyncFailure(err).message}`);
      }
    }
  }

  // Asks Outlook where the still-waiting messages are now: one that was
  // deleted stops waiting, one that was moved keeps working under its new id.
  private async checkMailboxState(userId: string): Promise<void> {
    const open = await this.emailIntelligenceService.listOpenForMailboxCheck(userId, MAILBOX_CHECK_BATCH);
    if (open.length === 0) return;
    const { data } = await firstValueFrom(
      this.http.post<{ connected: boolean; states: { id: string; state: string; newId?: string | null; isRead?: boolean | null; replyTo?: string[] | null }[] }>(
        `${this.pythonAgentUrl}/outlook/messages-state`,
        { messages: open.map((o) => ({ id: o.externalMessageId, internetMessageId: o.internetMessageId ?? null })) },
        { headers: { Authorization: `Bearer ${this.graphToken(userId)}` } },
      ),
    );
    if (!data.connected) return;
    const removed = await this.emailIntelligenceService.applyMailboxStates(userId, data.states);
    if (removed > 0) this.logger.log(`Mailbox of user ${userId}: ${removed} waiting email(s) were deleted in Outlook and no longer count as waiting`);
  }

  // Scoped to exactly one user's own connected mailbox. The order matters:
  //   1. Sent Items first, so a new email that was already answered in Outlook
  //      is stored as answered — no AI call, no "needs a reply" notification.
  //   2. Received mail, wherever it sits in the mailbox. Every new message is
  //      stored; the AI reads the ones that need reading, and a message the AI
  //      could not read is stored anyway (tracked, flagged, retried later).
  //   3. The response-state engine settles which conversations are answered
  //      and groups each conversation under its newest customer message.
  //   4. Housekeeping: read state, deleted/moved mail, AI retries, follow-ups.
  // Each later step is best-effort — one failing never undoes the ones before.
  // Mail is read oldest first from the mailbox's remembered position, page by
  // page, for as long as the run may take; the position follows each stored page.
  // 'live' (fetchLive): new mail is stored as Outlook has it, without waiting on
  // the AI, and the AI pass (readWaiting) reads it straight after, in the background.
  async syncMyMailbox(userId: string, triggeredBy: SyncTrigger = 'user'): Promise<SyncMailboxResult> {
    const live = triggeredBy === 'live';
    const startedAt = new Date();
    const user = await this.usersService.findById(userId);
    const connection = await this.connectionModel.findOne({ userId, isActive: true }).exec();
    if (!user || !connection) return { connected: false, scannedCount: 0, newItemsCount: 0 };

    // Automated mail stored while the AI couldn't read it leaves Needs Response before any AI retry spends credits on it.
    await this.emailIntelligenceService.quietAutomatedMail(userId).catch((err) => this.logger.warn(`Could not sort automated mail for user ${userId}: ${(err as Error).message}`));

    const checkpoint = await this.checkpointFor(user.organizationId, userId, connection.email);
    const overlapped = new Date(checkpoint.coveredThrough.getTime() - SYNC_OVERLAP_MINUTES * 60_000);
    const job = await this.acquireSyncLock(user.organizationId, userId, triggeredBy, startedAt, overlapped);
    if (!job) return { connected: true, scannedCount: 0, newItemsCount: 0, alreadyRunning: true };

    // Says this run is alive, and notices when another one took over (this
    // process was suspended for minutes): then it must stop writing positions.
    let takenOver = false;
    const heartbeat = setInterval(() => {
      this.syncJobModel
        .updateOne({ _id: job._id, status: 'running' }, { $set: { heartbeatAt: new Date() } })
        .exec()
        .then((res) => {
          if (res.matchedCount === 0) takenOver = true;
        })
        .catch(() => undefined);
    }, SYNC_HEARTBEAT_MS);
    heartbeat.unref?.();

    const finish = async (fields: Partial<EmailSyncJob>) => {
      clearInterval(heartbeat);
      try {
        await this.syncJobModel.updateOne({ _id: job._id, status: 'running' }, { $set: { ...fields, completedAt: new Date() } }).exec();
      } catch (err) {
        this.logger.error(`Failed to record the sync result for user ${userId}: ${(err as Error).message}`);
      }
    };

    const deadline = startedAt.getTime() + this.limits.runMs[triggeredBy];
    const goOn = () => {
      if (takenOver) throw new Error('Another sync of this mailbox took over.');
      return Date.now() < deadline;
    };

    try {
      const sentRead = await this.pullSent(userId, user.organizationId, connection.email, checkpoint, goOn);
      if (!sentRead.connected) {
        await finish({ status: 'failed', error: 'Outlook is not connected.' });
        return { connected: false, scannedCount: 0, newItemsCount: 0 };
      }
      const context = await this.customerActivityService.gatherCorrelationContext(user.organizationId);
      let ownAddresses = await this.conversations.ownAddresses(userId);
      const replies = await this.conversations.replyIndex(userId, new Date(overlapped.getTime() - 60 * 60_000), ownAddresses);

      let newItemsCount = 0;
      let succeededCount = 0;
      let failedCount = 0;
      let deferredCount = 0;
      let inlineAi = 0;
      let pagesRead = 0;
      const scanned = new Set<string>();
      const touchedConversations = new Set<string>();
      const aiReadsSince = startedAt.getTime() - AI_READ_MAX_AGE_DAYS * 24 * 60 * 60_000;
      const unstored = new Map<string, UnstoredMessage>(
        checkpoint.unstored.map((u) => [u.messageId, { messageId: u.messageId, receivedAt: u.receivedAt, attempts: u.attempts, error: u.error, parkedAt: u.parkedAt }]),
      );
      const failedNow = new Set<string>();
      let untrackedFailureAt: Date | null = null;

      // Stores one page. A message that cannot be stored is noted; the others go on.
      const storePage = async (messages: TodaysEmail[]) => {
        const emails = messages
          .filter((m) => m.id && m.receivedAt)
          .sort((a, b) => new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime());
        const { known, unknown } = await this.emailIntelligenceService.splitByStored(userId, emails);
        const alreadyStored: { id: string; isRead: boolean }[] = [];
        let stored = 0;
        let failed = 0;
        for (const email of emails) {
          if (scanned.has(email.id)) continue; // the end of one page is the start of the next
          scanned.add(email.id);
          if (failedNow.has(email.id)) continue; // already tried in this run (the look ahead)
          if (known.has(email.id) || (!unknown.has(email.id) && (await this.emailIntelligenceService.alreadyStored(userId, email)))) {
            alreadyStored.push({ id: email.id, isRead: email.isRead });
            unstored.delete(email.id);
            continue;
          }
          const receivedAt = new Date(email.receivedAt);
          try {
            const reply = replies.findReply({
              receivedAt,
              conversationId: email.conversationId,
              internetMessageId: email.internetMessageId,
              fromAddress: email.from,
              subject: email.subject,
              replyTo: email.replyTo,
            });
            const past = receivedAt.getTime() < aiReadsSince;
            const later = live || inlineAi >= this.limits.inlineAi || Date.now() >= deadline;
            const created = await this.emailIntelligenceService.analyzeAndCreate(user.organizationId, userId, connection.email, email, context, {
              ownAddresses,
              answered: reply ? this.conversations.answeredFields(reply) : undefined,
              // The AI pass that follows gathers the conversation itself.
              thread: reply || later || past ? undefined : await this.conversations.threadContext(userId, email.conversationId, receivedAt),
              deferAnalysis: later || undefined,
              past: past || undefined,
            });
            unstored.delete(email.id);
            stored += 1;
            if (!created) continue; // stored by another run at this very moment
            newItemsCount += 1;
            succeededCount += 1;
            if (created.analysisState === 'pending') {
              deferredCount += 1;
              if (!later) inlineAi += 1; // tried, and the AI was unavailable
            } else if ((created.deterministicInput as { skippedLlmCall?: boolean } | undefined)?.skippedLlmCall !== true) {
              inlineAi += 1;
            }
            if (email.conversationId) touchedConversations.add(email.conversationId);
          } catch (err) {
            failed += 1;
            failedCount += 1;
            newItemsCount += 1;
            failedNow.add(email.id);
            const before = unstored.get(email.id);
            if (before || unstored.size < UNSTORED_MAX_TRACKED) {
              const attempts = (before?.attempts ?? 0) + 1;
              const parkedAt = before?.parkedAt ?? (attempts >= UNSTORED_MAX_ATTEMPTS ? new Date() : undefined);
              unstored.set(email.id, { messageId: email.id, receivedAt, attempts, error: scrubSecrets((err as Error).message).slice(0, 200), parkedAt });
              if (parkedAt && !before?.parkedAt) reportJobFailure(err, 'email_sync', user.organizationId);
            } else if (!untrackedFailureAt || receivedAt < untrackedFailureAt) {
              untrackedFailureAt = receivedAt;
            }
            this.logger.error(`Could not store message ${email.id} for user ${userId}: ${(err as Error).message}`);
            if (stored === 0 && failed >= PAGE_FAILURES_ARE_AN_OUTAGE) throw new Error('New mail could not be stored. It is read again on the next sync.');
          }
        }
        await this.emailIntelligenceService
          .refreshReadState(userId, alreadyStored)
          .catch((err) => this.logger.error(`Read-state refresh failed for user ${userId}: ${(err as Error).message}`));
        pagesRead += 1;
      };
      /** The position to record: never past a message that still has to be stored. */
      const heldBack = (position: Date): Date => {
        let held = position;
        for (const u of unstored.values()) if (!u.parkedAt && u.receivedAt < held) held = u.receivedAt;
        return untrackedFailureAt && untrackedFailureAt < held ? untrackedFailureAt : held;
      };
      const saveProgress = async (set: Record<string, unknown>, unset: Record<string, ''> = {}) => {
        if (takenOver) throw new Error('Another sync of this mailbox took over.');
        await this.checkpointModel
          .updateOne({ _id: checkpoint._id }, { $set: { ...set, unstored: [...unstored.values()] }, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
          .exec();
        await this.syncJobModel
          .updateOne({ _id: job._id, status: 'running' }, { $set: { heartbeatAt: new Date(), scannedCount: scanned.size, newItemsCount, succeededCount, failedCount, pagesRead } })
          .exec();
      };
      const learnAddresses = async (page: MailPage<TodaysEmail>) => {
        if (pagesRead === 0) ownAddresses = await this.conversations.rememberAddresses(userId, connection.email, page.mailboxAddresses);
      };

      // A mailbox that is behind: what arrived in the last day comes first, so
      // new mail shows now and not once weeks of older mail have been read.
      const lastDay = new Date(startedAt.getTime() - SYNC_LOOKBACK_HOURS * 60 * 60_000);
      if (checkpoint.coveredThrough < new Date(lastDay.getTime() - SYNC_OVERLAP_MINUTES * 60_000)) {
        const ahead = checkpoint.aheadThrough ? new Date(checkpoint.aheadThrough.getTime() - SYNC_OVERLAP_MINUTES * 60_000) : lastDay;
        const look = await this.walk<TodaysEmail>(
          userId,
          'messages-since',
          { from: ahead > lastDay ? ahead : lastDay },
          async (messages, at, page) => {
            await learnAddresses(page);
            await storePage(messages);
            await saveProgress({ aheadThrough: heldBack(at.done ? startedAt : at.position), moreToRead: true });
          },
          goOn,
        );
        if (!look.connected) {
          await finish({ status: 'failed', error: 'Outlook is not connected.' });
          return { connected: false, scannedCount: 0, newItemsCount: 0 };
        }
      }
      const storedBefore = checkpoint.moreToRead ? checkpoint.catchUpStored : 0;

      // Then everything from the position on. The look ahead's messages are met again here, and skipped.
      scanned.clear();
      let coveredThrough = checkpoint.coveredThrough;
      const walkedFrom = checkpoint.cursor ? checkpoint.coveredThrough : overlapped;
      const received = await this.walk<TodaysEmail>(
        userId,
        'messages-since',
        { from: walkedFrom, cursor: checkpoint.cursor },
        async (messages, at, page) => {
          await learnAddresses(page);
          await storePage(messages);
          const reached = at.done ? startedAt : at.position;
          // Waiting to be stored, but no longer in the mailbox where it was: there is nothing left to store.
          for (const u of [...unstored.values()]) {
            if (u.receivedAt > walkedFrom && u.receivedAt < reached && !scanned.has(u.messageId)) {
              unstored.delete(u.messageId);
              this.logger.warn(`Message ${u.messageId} of user ${userId} was never stored and is no longer in the mailbox`);
            }
          }
          const held = heldBack(reached);
          const isHeld = held < reached;
          // The run starts a little before the position; that alone never moves it back.
          if (isHeld || held > coveredThrough) coveredThrough = held;
          const cursor = !isHeld && at.cursor && at.position >= coveredThrough ? at.cursor : undefined;
          const unfinished = !at.done || !sentRead.done || isHeld;
          await saveProgress(
            { coveredThrough, moreToRead: unfinished, catchUpStored: unfinished ? storedBefore + newItemsCount : 0, ...(cursor ? { cursor } : {}) },
            { ...(cursor ? {} : { cursor: '' }), ...(at.done ? { aheadThrough: '' } : {}) },
          );
        },
        goOn,
      );
      if (!received.connected) {
        await finish({ status: 'failed', error: 'Outlook is not connected.' });
        return { connected: false, scannedCount: 0, newItemsCount: 0 };
      }
      const moreToRead = !received.done || !sentRead.done;

      let answeredCount = 0;
      const step = async (name: string, run: () => Promise<void>) => {
        try {
          await run();
        } catch (err) {
          this.logger.error(`${name} failed for user ${userId}: ${(err as Error).message}`);
        }
      };
      await step('Conversation state', async () => {
        answeredCount = await this.conversations.applyReplies(userId);
        // Everything on the first run after this was introduced; afterwards only what changed.
        await this.conversations.refreshThreadHeads(userId, (await this.groupingIsCurrent(userId)) ? [...touchedConversations] : undefined);
      });
      await step('Mailbox check', async () => {
        await this.checkMailboxState(userId);
        // Waiting website enquiries may just have learned their customer's address (Reply-To):
        // a message already sent to that customer answers them now, not on the next check.
        answeredCount += await this.conversations.applyReplies(userId);
      });
      // A live fetch leaves the AI work to readWaiting, started below once the mail is stored.
      if (!live) {
        await step('AI retry', async () => {
          deferredCount = Math.max(0, deferredCount - (await this.retryDeferredAnalysis(userId, context, ownAddresses, deferredCount > 0)));
        });
        // Only for a mailbox whose owner switched it on: drafts for recent mail still waiting without one.
        await step('Auto-draft', async () => {
          if (!(await this.emailIntelligenceService.getInboxSettings(userId)).autoDraft) return;
          await this.draftWaiting(userId, { limit: AUTO_DRAFT_BATCH, maxAgeDays: AUTO_DRAFT_MAX_AGE_DAYS, context, ownAddresses });
        });
      }
      // Promised follow-ups that never went out, and reminders the mailbox
      // shows are no longer needed — read from the threads, no AI call.
      await step('Follow-up maintenance', () => this.emailHistory.maintainFollowUps(userId));

      const result: SyncMailboxResult = {
        connected: true,
        scannedCount: scanned.size,
        newItemsCount,
        deferredCount,
        answeredCount,
        ...(moreToRead ? { moreToRead } : {}),
        ...(failedCount ? { failedCount } : {}),
      };
      await finish({
        status: failedCount > 0 ? 'completed_with_errors' : 'completed',
        scannedCount: result.scannedCount,
        newItemsCount,
        succeededCount,
        failedCount,
        deferredCount,
        answeredCount,
        truncated: moreToRead,
        pagesRead,
        coveredThrough,
      });
      // The mailbox is read to the end and everything is stored: holes left by earlier runs are closed.
      if (failedCount === 0 && received.done) {
        await this.syncJobModel
          .updateMany(
            { userId, _id: { $ne: job._id }, $or: [{ failedCount: { $gt: 0 } }, { truncated: true }], failuresRecovered: { $ne: true }, startedAt: { $lt: startedAt } },
            { $set: { failuresRecovered: true } },
          )
          .exec()
          .catch(() => undefined);
      }
      this.logger.log(
        `Mailbox sync for user ${userId} (${triggeredBy}): ${scanned.size} read, ${newItemsCount} new, ${deferredCount} awaiting AI, ${answeredCount} found answered, ${failedCount} failed${moreToRead ? `, more to read after ${coveredThrough.toISOString()}` : ''}`,
      );
      // Left for after the sync: everything a live fetch stored, and what was more than this run reads itself.
      if (deferredCount > 0) this.startReadingWaiting(userId, context, ownAddresses);
      // New or newly answered mail can raise or settle what Haive's customer agent found.
      if (newItemsCount > 0 || answeredCount > 0)
        void this.intelligenceEvents?.publish({
          organizationId: user.organizationId,
          type: 'email.synced',
          userId,
          entity: { type: 'mailbox', id: userId },
          idempotencyKey: `email:${job._id.toString()}`,
        });
      return result;
    } catch (err) {
      // The sync itself failed (python-agent unreachable, Outlook refused) — the
      // window it meant to cover is NOT counted as covered: the position only follows stored pages.
      // The AI service's own reason when it gave one (e.g. Microsoft refusing the app's
      // secret) — a bare "Request failed with status code 500" hid that for days.
      const detail = (err as { response?: { data?: { detail?: unknown } } }).response?.data?.detail;
      await finish({ status: 'failed', error: scrubSecrets(typeof detail === 'string' && detail.trim() ? detail : (err as Error).message).slice(0, 300) });
      throw err;
    }
  }

  private continuing = false;

  /**
   * Mailboxes that still have mail to read (a long absence, a run that was cut
   * short) are continued every few minutes until they are up to date.
   */
  @Cron('*/5 * * * *')
  @ReportsJobFailures('email_sync_continue')
  async continueUnfinishedSyncs(): Promise<void> {
    if (this.continuing) return;
    this.continuing = true;
    try {
      const behind = await this.checkpointModel
        .find({ moreToRead: true, updatedAt: { $lt: new Date(Date.now() - 60_000) } })
        .sort({ updatedAt: 1 })
        .limit(10)
        .lean()
        .exec();
      if (behind.length === 0) return;
      const archived = new Set(await archivedOrganizationIds(this.connectionModel.db));
      for (const { userId, mailboxEmail, organizationId } of behind) {
        if (archived.has(organizationId)) continue;
        if (!(await this.connectionModel.exists({ userId, email: mailboxEmail, isActive: true, status: { $ne: 'needs_reauth' } }))) continue;
        try {
          await this.syncMyMailbox(userId, 'scheduled');
        } catch (err) {
          reportJobFailure(err, 'email_sync_continue', organizationId);
          this.logger.error(`Continuing the sync failed for user ${userId}: ${readableSyncFailure(err).message}`);
        }
      }
    } finally {
      this.continuing = false;
    }
  }

  /**
   * Tries again to store the messages the sync had set aside: the mailbox's
   * position goes back to the oldest of them and a sync runs.
   */
  async retryUnstored(userId: string): Promise<SyncMailboxResult> {
    const connection = await this.connectionModel.findOne({ userId, isActive: true }).exec();
    if (!connection) return { connected: false, scannedCount: 0, newItemsCount: 0 };
    if (await this.syncJobModel.exists({ userId, status: 'running' })) return { connected: true, scannedCount: 0, newItemsCount: 0, alreadyRunning: true };
    const checkpoint = await this.checkpointModel.findOne({ userId, mailboxEmail: connection.email }).exec();
    if (checkpoint?.unstored.length) {
      const oldest = checkpoint.unstored.reduce((min, u) => (u.receivedAt < min ? u.receivedAt : min), checkpoint.coveredThrough);
      await this.checkpointModel
        .updateOne(
          { _id: checkpoint._id },
          {
            $min: { coveredThrough: oldest },
            $set: { moreToRead: true, unstored: checkpoint.unstored.map((u) => ({ messageId: u.messageId, receivedAt: u.receivedAt, attempts: 0, error: u.error })) },
            $unset: { cursor: '' },
          },
        )
        .exec();
    }
    return this.syncMyMailbox(userId, 'user');
  }

  /** Whether the mailbox is still being caught up, and what could not be stored. */
  private async syncProgress(userId: string): Promise<SyncProgress> {
    const connection = await this.connectionModel.findOne({ userId, isActive: true }).select('email').lean().exec();
    const checkpoint = connection ? await this.checkpointModel.findOne({ userId, mailboxEmail: connection.email }).lean().exec() : null;
    const unstored = [...(checkpoint?.unstored ?? [])].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
    return {
      catchingUp: checkpoint?.moreToRead ? { readThrough: checkpoint.coveredThrough, stored: checkpoint.catchUpStored } : null,
      unstored: { count: unstored.length, givenUp: unstored.filter((u) => u.parkedAt).length, oldestAt: unstored[0]?.receivedAt ?? null, reason: unstored[0]?.error ?? null },
    };
  }

  // ---- AI drafts for mail that is waiting without one ---------------------------------
  //
  // New mail is read and drafted by the AI as it is synced. This is for the
  // rest: mail brought in from mailbox history, or that arrived while the AI
  // was unavailable — waiting for a reply with nothing drafted. A run works
  // through them newest first, one billed AI call each, and stops at the first
  // failure (no credits, an outage): the next email would fail the same way.

  // One run per mailbox at a time, so a click and the background pass can never draft the same email twice.
  private draftRuns = new Map<string, DraftRunResult>();
  private drafting = new Set<string>();

  /** Whether a run is under way for this mailbox, and what the last one did. */
  draftRunState(userId: string): { running: boolean; last: DraftRunResult | null } {
    return { running: this.drafting.has(userId), last: this.draftRuns.get(userId) ?? null };
  }

  /** Runs in the background; the caller watches draftRunState. False when one is already running. */
  startDraftRun(userId: string, options: { limit?: number; maxAgeDays?: number } = {}): boolean {
    if (this.drafting.has(userId)) return false;
    void this.draftWaiting(userId, options).catch((err) => this.logger.error(`Draft run failed for user ${userId}: ${(err as Error).message}`));
    return true;
  }

  async draftWaiting(
    userId: string,
    options: {
      limit?: number;
      maxAgeDays?: number;
      context?: Awaited<ReturnType<CustomerActivityService['gatherCorrelationContext']>>;
      ownAddresses?: string[];
    } = {},
  ): Promise<DraftRunResult | null> {
    if (this.drafting.has(userId)) return null;
    this.drafting.add(userId);
    const run: DraftRunResult = { startedAt: new Date(), drafted: 0, noDraft: 0 };
    this.draftRuns.set(userId, run);
    try {
      const limit = Math.min(Math.max(Math.round(options.limit ?? AUTO_DRAFT_BATCH), 1), DRAFT_RUN_MAX);
      const waiting = await this.emailIntelligenceService.listWithoutDraft(userId, limit, options.maxAgeDays);
      if (waiting.length === 0) return run;
      const user = await this.usersService.findById(userId);
      if (!user) return run;
      const context = options.context ?? (await this.customerActivityService.gatherCorrelationContext(user.organizationId));
      const ownAddresses = options.ownAddresses ?? (await this.conversations.ownAddresses(userId));
      for (const item of waiting) {
        try {
          // The AI reads the whole conversation so far, not just this one message.
          const thread = await this.conversations.threadContext(userId, item.conversationId, item.receivedAt, item._id.toString());
          const read = await this.emailIntelligenceService.regenerate(userId, item._id.toString(), context, { ownAddresses, thread });
          if (read.draftReply?.trim()) run.drafted += 1;
          else run.noDraft += 1;
        } catch (err) {
          run.error = analysisFailureReason(err);
          this.logger.warn(`Draft run for user ${userId} stopped: ${(err as Error).message}`);
          break;
        }
      }
      return run;
    } finally {
      run.finishedAt = new Date();
      this.drafting.delete(userId);
    }
  }

  // Whether every stored conversation already has its grouping (threadHead)
  // worked out — false on a mailbox synced before grouping existed.
  private groupedUsers = new Set<string>();
  private async groupingIsCurrent(userId: string): Promise<boolean> {
    if (this.groupedUsers.has(userId)) return true;
    this.groupedUsers.add(userId);
    return false;
  }

  // Mail stored while the AI was unavailable gets its AI reading once the AI
  // is back. Stops at the first failure — if credits are still out there is no
  // point asking again for each email. Returns how many were read.
  private async retryDeferredAnalysis(
    userId: string,
    context: Awaited<ReturnType<CustomerActivityService['gatherCorrelationContext']>>,
    ownAddresses: string[],
    justFailed: boolean,
  ): Promise<number> {
    if (justFailed) return 0; // the AI was unavailable seconds ago in this very run
    const waiting = await this.emailIntelligenceService.listAwaitingAnalysis(userId, ANALYSIS_RETRY_BATCH, { retriesOnly: true });
    let read = 0;
    for (const item of waiting) {
      try {
        const thread = await this.conversations.threadContext(userId, item.conversationId, item.receivedAt, item._id.toString());
        await this.emailIntelligenceService.regenerate(userId, item._id.toString(), context, { ownAddresses, thread });
        read += 1;
      } catch (err) {
        this.logger.warn(`AI still unavailable for user ${userId}: ${(err as Error).message}`);
        break;
      }
    }
    return read;
  }

  // ---- Live inbox: what Outlook has now, the AI reading after -------------------------
  //
  // A page showing this mailbox asks for it when it opens (and every half minute
  // or so while it stays open): one Outlook read of what arrived and what was
  // answered since the last look — no AI. New mail shows at once; the AI reads
  // it straight after, in the background, and its notification refreshes the page.

  private readonly liveFetches = new Map<string, { at: number; connected?: boolean; running?: Promise<LiveFetchResult> }>();
  private readonly aiReading = new Set<string>();

  async fetchLive(userId: string): Promise<LiveFetchResult> {
    const state = this.liveFetches.get(userId);
    if (state?.running) return state.running;
    if (state && Date.now() - state.at < LIVE_FETCH_MIN_INTERVAL_MS) return { connected: state.connected ?? true, newItemsCount: 0, answeredCount: 0, checked: false };

    const running = (async (): Promise<LiveFetchResult> => {
      const result = await this.syncMyMailbox(userId, 'live');
      return {
        connected: result.connected,
        newItemsCount: result.newItemsCount,
        answeredCount: result.answeredCount ?? 0,
        checked: result.connected && !result.alreadyRunning,
        ...(result.alreadyRunning ? { alreadyRunning: true } : {}),
      };
    })();
    this.liveFetches.set(userId, { at: Date.now(), running });
    try {
      const result = await running;
      this.liveFetches.set(userId, { at: Date.now(), connected: result.connected });
      return result;
    } catch (err) {
      // A failed read is not a fresh one: "Try again now" (and the next look) asks again at once.
      this.liveFetches.delete(userId);
      throw err;
    }
  }

  /** Whether the AI is reading this mailbox's newly fetched mail right now. */
  isReadingWaiting(userId: string): boolean {
    return this.aiReading.has(userId);
  }

  private startReadingWaiting(userId: string, context?: Awaited<ReturnType<CustomerActivityService['gatherCorrelationContext']>>, ownAddresses?: string[]): void {
    void this.readWaiting(userId, context, ownAddresses).catch((err) => this.logger.error(`AI reading failed for user ${userId}: ${(err as Error).message}`));
  }

  /**
   * The AI pass over mail a live fetch stored: each email still waiting for its first AI reading,
   * newest first — one billed AI call each, as when mail was read during the sync — then the
   * notification the sync raised. Stops at the first failure (no credits, an outage): that email and
   * the rest of the batch say the AI could not read them, and the half-hourly sync retries them.
   * One pass per mailbox at a time. Returns how many were read.
   */
  async readWaiting(
    userId: string,
    context?: Awaited<ReturnType<CustomerActivityService['gatherCorrelationContext']>>,
    ownAddresses?: string[],
  ): Promise<number> {
    if (this.aiReading.has(userId)) return 0;
    this.aiReading.add(userId);
    let read = 0;
    try {
      // Mail that keeps arriving while the AI reads is picked up by the next round.
      for (let round = 0; round < 5; round += 1) {
        const waiting = await this.emailIntelligenceService.listAwaitingFirstReading(userId, ANALYSIS_RETRY_BATCH);
        if (waiting.length === 0) break;
        const user = await this.usersService.findById(userId);
        if (!user) break;
        context ??= await this.customerActivityService.gatherCorrelationContext(user.organizationId);
        ownAddresses ??= await this.conversations.ownAddresses(userId);
        for (let i = 0; i < waiting.length; i += 1) {
          const item = waiting[i];
          try {
            const thread = await this.conversations.threadContext(userId, item.conversationId, item.receivedAt, item._id.toString());
            const result = await this.emailIntelligenceService.regenerate(userId, item._id.toString(), context, { ownAddresses, thread });
            read += 1;
            await this.emailIntelligenceService.announceNewEmail(result, true);
          } catch (err) {
            // The rest of the batch would fail the same way (regenerate has usually marked this one already).
            await this.emailIntelligenceService.markNotReadByAi(waiting.slice(i).map((w) => w._id), analysisFailureReason(err));
            for (const unread of waiting.slice(i)) await this.emailIntelligenceService.announceNewEmail(unread, false);
            this.logger.warn(`AI could not read new mail for user ${userId}: ${(err as Error).message}`);
            return read;
          }
        }
      }
      return read;
    } finally {
      this.aiReading.delete(userId);
    }
  }

  // Background sync of every connected mailbox, every 30 minutes — the same
  // syncMyMailbox a click runs. One mailbox's failure (expired token, an
  // Outlook hiccup) never stops the sweep for everyone else. Replies typed in
  // Outlook do not wait for this: see runScheduledReplyRefresh.
  @Cron(CronExpression.EVERY_30_MINUTES)
  @ReportsJobFailures('email_sync')
  async runScheduledSync(): Promise<void> {
    const connections = await this.connectionModel
      .find({ isActive: true, status: { $ne: 'needs_reauth' }, organizationId: { $nin: await archivedOrganizationIds(this.connectionModel.db) } })
      .exec();
    for (const connection of connections) {
      try {
        await this.syncMyMailbox(connection.userId, 'scheduled');
      } catch (err) {
        reportJobFailure(err, 'email_sync', connection.organizationId);
        this.logger.error(`Scheduled sync failed for user ${connection.userId}: ${readableSyncFailure(err).message}`);
      }
    }
  }

  // Recent sync history for the caller's own mailbox — self-scoped, matches
  // every other read on this module.
  async listRecentSyncJobs(userId: string, limit = 20): Promise<EmailSyncJobDocument[]> {
    return this.syncJobModel.find({ userId }).sort({ createdAt: -1 }).limit(limit).exec();
  }

  /** When this mailbox last finished a sync, whether one is running now, and — when the syncs keep failing — since when and why, in words. */
  async syncState(
    userId: string,
  ): Promise<{ lastSyncedAt: Date | null; running: boolean; awaitingAnalysis: number; aiReading: boolean; health: MailboxHealth } & SyncProgress> {
    const [last, running, awaiting, progress] = await Promise.all([
      this.syncJobModel
        .findOne({ userId, status: { $in: ['completed', 'completed_with_errors'] } })
        .sort({ createdAt: -1 })
        .select('completedAt')
        .lean()
        .exec(),
      this.syncJobModel.exists({ userId, status: 'running' }),
      this.emailIntelligenceService.listAwaitingAnalysis(userId, 200),
      this.syncProgress(userId),
    ]);
    return {
      lastSyncedAt: last?.completedAt ?? null,
      running: !!running,
      awaitingAnalysis: awaiting.length,
      aiReading: this.aiReading.has(userId),
      health: await this.mailboxHealth(userId),
      ...progress,
    };
  }

  /**
   * Is this mailbox being read? The latest finished syncs tell: ok, or failing
   * since the first failure after the last success — with why, in plain words
   * (a bare "Request failed with status code 500" hid a dead sync for days).
   */
  async mailboxHealth(userId: string): Promise<MailboxHealth> {
    const recent = await this.syncJobModel
      .find({ userId, status: { $ne: 'running' } })
      .sort({ createdAt: -1 })
      .limit(200)
      .select('status error createdAt completedAt startedAt')
      .lean<{ status: string; error?: string; createdAt?: Date; completedAt?: Date; startedAt?: Date }[]>()
      .exec();
    if (recent.length === 0) return { status: 'never_synced' };
    const ok = (s: string) => s === 'completed' || s === 'completed_with_errors';
    const lastSuccess = recent.find((j) => ok(j.status));
    if (ok(recent[0].status)) return { status: 'ok', lastSuccessAt: lastSuccess?.completedAt ?? lastSuccess?.createdAt };
    const failures = recent.slice(0, lastSuccess ? recent.indexOf(lastSuccess) : recent.length);
    const first = failures[failures.length - 1];
    return {
      status: 'failing',
      lastSuccessAt: lastSuccess?.completedAt ?? lastSuccess?.createdAt,
      failingSince: first?.startedAt ?? first?.createdAt,
      failedRuns: failures.length,
      reason: describeSyncError(recent[0].error),
    };
  }
}
