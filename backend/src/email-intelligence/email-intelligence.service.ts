import { randomUUID } from 'crypto';
import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { ReservationService } from '../billing/reservation.service';
import { correlateSingleEmail, EmailCorrelationContext } from '../crm/customer-grouping.util';
import { EmailSlaService } from '../email-sla/email-sla.service';
import { periodToDateRange } from '../common/period.util';
import { ENQUIRY_INTENTS, INBOX_BOXES, InboxBox, inboxBoxMatch, RELEVANT_EMAIL_INTENTS } from './email-inbox-boxes';
import { bareAddress, classifyEmailDeterministically, DeterministicPreFilterMatch, UNMISTAKABLE_RULES } from './email-preclassification.util';
import {
  actionStatusMatch,
  deriveCategory,
  deriveRespondedInfo,
  deriveResponseStatus,
  EMAIL_ACTION_STATUSES,
  EmailActionStatus,
  HUMAN_DECISION_INTENTS,
  MANUAL_REPLY,
  EmailCategory,
  EmailRespondedVia,
  EmailResponseStatus,
  needsResponseMatch,
  responseStatusMatch,
  THREAD_HEAD_MATCH,
  unansweredOwedMatch,
} from './email-response-state';
import { normalizeAddress, replyAwaitsCustomer } from './email-thread.util';
import type { ThreadMessage } from './email-conversation.service';
import { CustomerActivityService, TodaysEmail } from '../crm/customer-activity.service';
import { QuotesService } from '../crm/quotes.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { NotificationsService } from '../notifications/notifications.service';
import { UserDocument } from '../users/schemas/user.schema';
import { UsersService } from '../users/users.service';
import {
  EmailFollowUpReminder,
  EmailFollowUpReminderDocument,
} from './schemas/email-follow-up-reminder.schema';
import { EmailIntelligenceItem, EmailIntelligenceItemDocument } from './schemas/email-intelligence-item.schema';

const DUPLICATE_KEY_ERROR = 11000;

/** How the owner of a mailbox wants its replies handled. Kept with the user, not the mailbox: it is their way of working. */
export interface EmailInboxSettings {
  /** The AI writes a draft for mail that is waiting for a reply and has none — without being asked each time. */
  autoDraft: boolean;
  /** Approving a reply sends it. Off: approving only saves it, and sending is a second step. */
  sendOnApprove: boolean;
}
const DEFAULT_INBOX_SETTINGS: EmailInboxSettings = { autoDraft: false, sendOnApprove: true };

/** Where the drafts stand for the mail waiting on a reply. */
export interface EmailDraftSummary {
  waiting: number;
  withDraft: number;
  /** Waiting, no draft, and never read by the AI — what "Draft with AI" would work through. */
  withoutDraft: number;
  /** The part of those recent enough for auto-draft to pick up. */
  recentWithoutDraft: number;
  autoDraftWindowDays: number;
}

/** Auto-draft leaves old mail alone: a drafted answer to a months-old email is rarely worth its credits. */
export const AUTO_DRAFT_MAX_AGE_DAYS = 30;
const EMAIL_HISTORY_LIMIT = 50;
const SEVERITY_ORDER = ['low', 'medium', 'high', 'urgent'];
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 200;
const SEARCH_MAX_LENGTH = 100;
const RECENT_SENTIMENT_WINDOW_DAYS = 30;
const FOLLOW_UP_DEFAULT_DAYS = 3;

// Same allow-list as frontend/src/services/emailIntelligenceService.ts's
// RELEVANT_EMAIL_INTENTS (Phase 16's off-plan noise-filter fix) — the
// vendor/customer/enquiry-type intents a salesperson actually acts on, vs.
// payment/purchase_order/refund/internal/spam/other noise. Deliberately an
// allow-list, not an exclude-list, so a new intent value added later
// defaults to excluded from "business mail" analytics until deliberately
// added here. Phase 19's email activity widget uses this to analyze real
// business mail only, never every message a connected mailbox receives.
// (Defined in email-inbox-boxes.ts, which decides the inbox's boxes from it.)
export { RELEVANT_EMAIL_INTENTS };

/** Team Performance's email figures (see teamEmailMatch). */
export type TeamEmailMetric = 'received' | 'replied' | 'pending' | 'missed' | 'unanswered' | 'customer_replies' | 'awaiting_customer';

export const TEAM_EMAIL_METRICS: TeamEmailMetric[] = ['received', 'replied', 'pending', 'missed', 'unanswered', 'customer_replies', 'awaiting_customer'];

/** How someone's replies in a period went: how fast (timed replies only), and where they were written. */
export interface TeamReplyStats {
  // Replies whose wait is known: written in HaiVE or in Outlook (a reply only marked as sent has no real time).
  timedReplies: number;
  responseSecondsSum: number;
  viaApp: number;
  viaOutlook: number;
}

/** One follow-up reminder in a Team Performance list. */
export interface TeamFollowUpRow {
  id: string;
  employeeId: string;
  title: string;
  business?: string;
  dueDate: Date;
  status: 'pending' | 'done';
  overdue: boolean;
  completedAt?: Date;
  completedVia?: string;
}

/** One email in a Team Performance list. */
export interface TeamEmailRow {
  id: string;
  employeeId: string;
  receivedAt: Date;
  subject: string;
  from: string;
  fromAddress: string;
  business?: string;
  respondedAt?: Date;
  respondedVia?: EmailRespondedVia;
  // Who approved the reply sent through HaiVE (a HaiVE user id).
  approvedBy?: string;
  category: EmailCategory;
  intent?: string;
  summary?: string;
  nextAction?: string;
}

/** One message from a mailbox's Sent Items, in a Team Performance list. */
export interface TeamSentEmailRow {
  id: string;
  employeeId: string;
  sentAt: Date;
  subject: string;
  to: string;
  preview: string;
  // Sent as an answer to another message (it has an In-Reply-To).
  isReply: boolean;
}

const RELEVANT_INTENT_LABELS: Record<string, string> = {
  vendor: 'Vendor',
  existing_customer: 'Existing Customer',
  new_enquiry: 'New Enquiry',
  quotation_request: 'Quotation Request',
  price_negotiation: 'Price Negotiation',
  complaint: 'Complaint',
  technical_support: 'Technical Support',
  escalation: 'Escalation',
  meeting_request: 'Meeting Request',
};

type RelationshipView = Awaited<ReturnType<CustomerActivityService['getRelationshipView']>>;

// One page of the inbox. `status` is the AI-draft approval lifecycle
// (pending/approved/rejected) for callers that mean exactly that; `view` is the
// question the inbox is actually about — does this still need an answer — and
// is defined once in email-response-state.ts.
export interface ListEmailsQuery {
  status?: 'pending' | 'approved' | 'rejected';
  view?: EmailResponseStatus;
  /** One of the inbox's boxes (see email-inbox-boxes.ts) — what the email needs from the person. */
  box?: InboxBox;
  /** What has to happen next (see EMAIL_ACTION_STATUSES). */
  action?: EmailActionStatus;
  /** Only unanswered mail past its response time. */
  overdue?: boolean;
  from?: string;
  to?: string;
  intents?: string[];
  search?: string;
  sort?: 'urgency' | 'newest' | 'oldest';
  limit?: number;
  skip?: number;
}

/** What the mailbox sync knows about a message beyond the message itself. */
export interface IngestExtras {
  /** Every address of the mailbox (primary + aliases), lower-cased. */
  ownAddresses?: string[];
  /** The conversation so far, oldest first, for the AI to read. */
  thread?: ThreadMessage[];
  /** Set when a sent message already answers this email (see EmailConversationService.answeredFields). */
  answered?: Record<string, unknown>;
  /**
   * Live inbox fetch: store the email now, as Outlook has it, and let the AI read it straight
   * afterwards (EmailIntelligenceSyncService.readWaiting) — the inbox never waits on the AI.
   */
  deferAnalysis?: boolean;
  /**
   * The sync first sees this email long after it arrived (a mailbox that was away for weeks): it is
   * stored and tracked, without an AI call or a notification of its own. It can be read on request.
   */
  past?: boolean;
}

/** What a live-fetched email waiting for its AI reading says (analysisAttempts 0: not tried yet). */
export const AWAITING_AI_REASON = 'Just arrived — the AI is reading it.';

export type EmailInboxCounts = Record<EmailResponseStatus, number> & { categories: Record<EmailCategory, number>; boxes: Record<InboxBox, number>; actions: Record<EmailActionStatus, number>; overdue: number };

const CATEGORIES: EmailCategory[] = ['urgent', 'needs_response', 'waiting_for_customer', 'follow_up_required', 'responded', 'informational', 'completed'];
// An approved draft's send is given this long before another attempt may start.
const SEND_CLAIM_MS = 2 * 60_000;
const MAX_ANALYSIS_ATTEMPTS = 4;
// How long mail a live fetch stored belongs to the AI pass that follows that fetch, before the
// half-hourly sync's retry may pick it up too (a crashed pass never leaves it unread).
const LIVE_READ_GRACE_MS = 10 * 60_000;

/** Why the AI could not read an email, in words a person can act on. Never message content. */
export function analysisFailureReason(err: unknown): string {
  const status = (err as { status?: number; getStatus?: () => number }).getStatus?.() ?? (err as { response?: { status?: number } }).response?.status;
  if (status === 402) return 'AI credits are used up — add credits to get an AI summary and a drafted reply.';
  return 'The AI could not be reached — it will be tried again on the next sync.';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The narrow subset computeRiskScore actually reads — widened (Business
// Intelligence's AI Follow-Up Summary, section 6) so the same heuristic can
// score every business in an org at once from raw Deal/Quote documents
// (getHighRiskCustomers below), not just one at a time from a full
// RelationshipView (getCustomerTimeline's own shape still satisfies this
// structurally, zero behavior change there).
interface RiskScoreInput {
  deals: { dealStatus: string; createdAt?: Date | string | null }[];
  quotes: { createdAt?: Date | string | null }[];
}

// Same roster-eligibility set as deal-performance-dashboard.service.ts's own
// (private, unexported) SALES_ROLES — Employee Productivity (Business
// Intelligence section 3) composes email analytics with deals/quotes
// per-employee, so all three must agree on who counts as "an employee".
// The roster itself is UsersService.findTeamRoster (common/team-roster.ts).

export interface EmployeeEmailAnalyticsRow {
  userId: string;
  userName: string;
  count: number;
  // With kind 'replied': every email sent from the mailbox(es) this person handles, in the range.
  outgoing?: number;
  byPriority?: { value: string; count: number }[];
  byUrgency?: { value: string; count: number }[];
  ageBuckets?: { bucket: string; count: number }[];
}

const DRAFTABLE_INTENT_LABELS: Record<string, string> = {
  new_enquiry: 'New enquiry',
  existing_customer: 'Existing customer',
  quotation_request: 'Quotation request',
  price_negotiation: 'Price negotiation',
  complaint: 'Complaint',
  technical_support: 'Support request',
  meeting_request: 'Meeting request',
};

function intentLabel(intent: string): string {
  return DRAFTABLE_INTENT_LABELS[intent] ?? intent.replace(/_/g, ' ');
}

// A follow-up draft still "generating" after this long was interrupted, not slow.
const STALE_DRAFT_MS = 3 * 60 * 1000;

/** The Main Account's view of one business's inbox (see businessInboxCounts). */
export type BusinessInboxView = 'waiting' | 'overdue' | 'new_enquiries';

export interface BusinessInboxRow {
  id: string;
  subject: string;
  // The customer: the Reply-To of a website form, else the sender.
  from: string;
  receivedAt: Date;
  mailbox: string;
  intent: string;
  // The AI's reading of it, once it has read it.
  reason?: string;
  urgent: boolean;
}

@Injectable()
export class EmailIntelligenceService {
  private readonly logger = new Logger(EmailIntelligenceService.name);
  private readonly pythonAgentUrl: string;
  // HaiVE's own sending addresses: its reports and alerts land in connected mailboxes too.
  private readonly systemSenders: string[];

  constructor(
    @InjectModel(EmailIntelligenceItem.name) private itemModel: Model<EmailIntelligenceItemDocument>,
    @InjectModel(EmailFollowUpReminder.name) private followUpModel: Model<EmailFollowUpReminderDocument>,
    private notificationsService: NotificationsService,
    private customerActivityService: CustomerActivityService,
    private quotesService: QuotesService,
    private usersService: UsersService,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private emailSla: EmailSlaService,
    private reservations: ReservationService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
    this.systemSenders = [this.config.get<string>('mail.from'), this.config.get<string>('mail.user')]
      .filter((address): address is string => !!address && address.includes('@'))
      .map(bareAddress);
  }

  async itemExists(userId: string, externalMessageId: string): Promise<boolean> {
    return !!(await this.itemModel.exists({ userId, externalMessageId }));
  }

  async splitByStored(userId: string, emails: { id: string; internetMessageId?: string }[]): Promise<{ known: Set<string>; unknown: Set<string> }> {
    // Which of a page's messages are certainly stored and which certainly are not, in two lookups.
    // The ones in neither (moved to another folder, stored before the Message-ID was kept, or twice
    // on the page) are for alreadyStored to settle one by one.
    const known = new Set<string>();
    const unknown = new Set<string>();
    if (emails.length === 0) return { known, unknown };
    const messageIds = emails.map((e) => e.internetMessageId).filter((id): id is string => !!id);
    const [byId, byMessageId] = await Promise.all([
      this.itemModel.find({ userId, externalMessageId: { $in: emails.map((e) => e.id) } }).select('externalMessageId internetMessageId').lean().exec(),
      this.itemModel.find({ userId, internetMessageId: { $in: messageIds } }).select('internetMessageId').lean().exec(),
    ]);
    const storedIds = new Map(byId.map((row) => [row.externalMessageId, row.internetMessageId]));
    const storedMessageIds = new Set(byMessageId.map((row) => row.internetMessageId));
    const onThisPage = new Set<string>();
    for (const email of emails) {
      if (storedIds.has(email.id)) {
        if (storedIds.get(email.id) || !email.internetMessageId) known.add(email.id);
      } else if (!email.internetMessageId || (!storedMessageIds.has(email.internetMessageId) && !onThisPage.has(email.internetMessageId))) {
        unknown.add(email.id);
      }
      if (email.internetMessageId) onThisPage.add(email.internetMessageId);
    }
    return { known, unknown };
  }

  // External-reply detection (see EmailIntelligenceSyncService) — how far
  // back to fetch Sent Items for this user, i.e. the oldest still-open
  // question we need an answer for. null means nothing to check, so the
  // caller can skip the Sent Items fetch entirely rather than pointlessly
  // hitting Graph. "Open" is the shared needs-a-reply definition, so an
  // approved draft that hasn't gone out (or whose send failed) is checked too —
  // the user may well have answered it in Outlook instead.
  /**
   * Whether this message is already stored — by Outlook's id, or, when Outlook
   * has re-issued the id because the message was moved to another folder, by
   * its Message-ID (the stored id is then brought up to date so replying to it
   * and opening it keep working). Also fills in the Message-ID on rows stored
   * before it was captured.
   */
  async alreadyStored(userId: string, email: { id: string; internetMessageId?: string; isRead?: boolean }): Promise<boolean> {
    const byId = await this.itemModel.findOne({ userId, externalMessageId: email.id }).select('_id internetMessageId').lean().exec();
    if (byId) {
      if (!byId.internetMessageId && email.internetMessageId) {
        await this.itemModel
          .updateOne({ _id: byId._id }, { $set: { internetMessageId: email.internetMessageId } })
          .exec()
          .catch(() => undefined); // another row already holds this Message-ID
      }
      return true;
    }
    if (!email.internetMessageId) return false;
    const moved = await this.itemModel.findOne({ userId, internetMessageId: email.internetMessageId }).select('_id').lean().exec();
    if (!moved) return false;
    await this.itemModel
      .updateOne({ _id: moved._id }, { $set: { externalMessageId: email.id, ...(email.isRead === undefined ? {} : { isRead: email.isRead }) } })
      .exec()
      .catch((err) => this.logger.warn(`Could not update the id of a moved message for user ${userId}: ${(err as Error).message}`));
    return true;
  }

  /** Stored messages the AI has not managed to read yet and that still wait on a reply — oldest first. */
  /**
   * Mail waiting for an AI reading. `retriesOnly`: leave out what a live fetch stored in the last
   * few minutes — the AI pass that follows that fetch reads it (EmailIntelligenceSyncService.readWaiting),
   * and reading it twice would bill it twice.
   */
  async listAwaitingAnalysis(userId: string, limit: number, options: { retriesOnly?: boolean } = {}): Promise<EmailIntelligenceItemDocument[]> {
    const justFetched = { analysisAttempts: 0, createdAt: { $gte: new Date(Date.now() - LIVE_READ_GRACE_MS) } };
    return this.itemModel
      .find({
        userId,
        analysisState: 'pending',
        analysisAttempts: { $lt: MAX_ANALYSIS_ATTEMPTS },
        ...needsResponseMatch(),
        ...(options.retriesOnly ? { $nor: [justFetched] } : {}),
      })
      .sort({ receivedAt: -1 })
      .limit(limit)
      .exec();
  }

  /** Mail a live fetch stored that the AI has not tried to read yet, newest first. */
  async listAwaitingFirstReading(userId: string, limit: number): Promise<EmailIntelligenceItemDocument[]> {
    return this.itemModel
      .find({ userId, analysisState: 'pending', analysisAttempts: 0, ...needsResponseMatch() })
      .sort({ receivedAt: -1 })
      .limit(limit)
      .exec();
  }

  /** The AI could not read these live-fetched emails: they say why, and wait for the next retry. */
  async markNotReadByAi(ids: Types.ObjectId[], reason: string): Promise<void> {
    if (ids.length === 0) return;
    await this.itemModel
      .updateMany(
        { _id: { $in: ids }, analysisState: 'pending', analysisAttempts: 0 },
        { $set: { analysisAttempts: 1, analysisError: reason, reason, recommendedAction: 'Reply to this email. ' + reason } },
      )
      .exec();
  }

  /** Conversations still waiting on a reply, least recently checked against the mailbox first. */
  async listOpenForMailboxCheck(userId: string, limit: number) {
    return this.itemModel
      .find({ userId, ...needsResponseMatch() })
      .sort({ mailboxCheckedAt: 1, receivedAt: 1 })
      .limit(limit)
      .select('_id externalMessageId internetMessageId')
      .lean()
      .exec();
  }

  /** Applies what Outlook says about where stored messages are now. Returns how many left the mailbox. */
  async applyMailboxStates(
    userId: string,
    states: { id: string; state: string; newId?: string | null; isRead?: boolean | null; replyTo?: string[] | null }[],
  ): Promise<number> {
    if (states.length === 0) return 0;
    const now = new Date();
    let removed = 0;
    const ops = states.flatMap((s) => {
      const filter = { userId, externalMessageId: s.id };
      const read = {
        ...(typeof s.isRead === 'boolean' ? { isRead: s.isRead } : {}),
        // Mail stored before the sync captured Reply-To learns where a reply goes.
        ...(s.replyTo?.length ? { replyToAddresses: s.replyTo } : {}),
      };
      if (s.state === 'deleted' || s.state === 'gone') {
        removed += 1;
        return [{ updateOne: { filter, update: { $set: { mailboxRemovedAt: now, mailboxState: s.state, mailboxCheckedAt: now, ...read } } } }];
      }
      if (s.state === 'moved' && s.newId) return [{ updateOne: { filter, update: { $set: { externalMessageId: s.newId, mailboxCheckedAt: now, ...read } } } }];
      if (s.state === 'present') return [{ updateOne: { filter, update: { $set: { mailboxCheckedAt: now, ...read } } } }];
      return []; // 'unknown': Outlook could not say — change nothing
    });
    if (ops.length > 0) await this.itemModel.bulkWrite(ops, { ordered: false });
    if (removed > 0) {
      const gone = states.filter((s) => s.state === 'deleted' || s.state === 'gone').map((s) => s.id);
      await this.stopResponseTimes({ userId, externalMessageId: { $in: gone } });
    }
    return removed;
  }

  async getEarliestPendingReceivedAt(userId: string): Promise<Date | null> {
    const oldest = await this.itemModel
      .findOne({ userId, ...unansweredOwedMatch() })
      .sort({ receivedAt: 1 })
      .select('receivedAt')
      .exec();
    return oldest?.receivedAt ?? null;
  }

  // Keeps the stored read/unread flag in step with the mailbox for messages
  // already ingested (it is otherwise captured once and goes stale). Touches
  // ONLY isRead — read state has no bearing on whether an email was answered,
  // so opening, reading or marking-unread can never move it between the
  // Needs Response / Responded / Resolved views. Only rows whose flag differs
  // are written.
  async refreshReadState(userId: string, emails: { id: string; isRead: boolean }[]): Promise<number> {
    if (emails.length === 0) return 0;
    const result = await this.itemModel.bulkWrite(
      emails.map((email) => ({
        updateOne: {
          filter: { userId, externalMessageId: email.id, isRead: { $ne: email.isRead } },
          update: { $set: { isRead: email.isRead } },
        },
      })),
      { ordered: false },
    );
    return result.modifiedCount ?? 0;
  }

  // Applies replies found in Outlook's Sent Items — the latest outbound message
  // time per conversation. Every still-open message in that conversation
  // received BEFORE the reply is answered by it (see coverThreads).
  async markExternalReplies(userId: string, repliesByConversationId: Map<string, Date>): Promise<number> {
    return this.coverThreads(userId, repliesByConversationId, 'outlook');
  }

  // A reply sent at T answers every still-open message in its conversation that
  // arrived before T — not just the one it was addressed to — so an older
  // message can never linger as pending, or resurface as "missed", once the
  // thread has been answered. A message that arrives AFTER T is a new question
  // and is left alone to be judged on its own. 'app' is a reply sent through
  // this app's Send (threadRespondedAt; the replied-to message itself carries
  // sentAt); 'outlook' is one found in Sent Items (externalReplyDetectedAt).
  //
  // The write re-enforces the open filter (not just the lookup), so this stays
  // correct if something else answered or rejected a message in between — that
  // outcome wins rather than being overwritten. Each newly-answered message also
  // closes its SLA record, so an answered email can't later breach and spawn a
  // follow-up reminder. Returns how many messages were newly marked.
  private async coverThreads(userId: string, replies: Map<string, Date>, via: 'app' | 'outlook'): Promise<number> {
    if (replies.size === 0) return 0;
    const field = via === 'app' ? 'threadRespondedAt' : 'externalReplyDetectedAt';

    const candidates = await this.itemModel
      .find({ userId, conversationId: { $in: [...replies.keys()] }, ...unansweredOwedMatch() })
      .select('_id organizationId conversationId receivedAt')
      .lean()
      .exec();

    const openByConversation = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const conversationId = candidate.conversationId ?? '';
      const repliedAt = replies.get(conversationId);
      if (!repliedAt || candidate.receivedAt >= repliedAt) continue;
      openByConversation.set(conversationId, [...(openByConversation.get(conversationId) ?? []), candidate]);
    }
    if (openByConversation.size === 0) return 0;

    const result = await this.itemModel.bulkWrite(
      [...openByConversation.entries()].map(([conversationId, rows]) => ({
        updateMany: {
          filter: { _id: { $in: rows.map((r) => r._id) }, ...unansweredOwedMatch() },
          update: { $set: { [field]: replies.get(conversationId)! } },
        },
      })),
    );

    for (const [conversationId, rows] of openByConversation) {
      for (const row of rows) {
        this.emailSla
          .recordFirstResponse(row.organizationId, row._id.toString(), replies.get(conversationId)!)
          .catch((err) =>
            this.logger.error(`SLA first-response recording failed for ${row._id.toString()}: ${(err as Error).message}`),
          );
      }
    }
    return result.modifiedCount ?? 0;
  }

  // Phase 21 follow-up — a read-only dry-run of the same two deterministic
  // gates analyzeAndCreate/regenerate apply below (Phase 17 Layer 1 self-send
  // + Phase 18 Layer 0 pre-filter), used by EmailIntelligenceSyncService's
  // previewSync to count how many "new" items would actually spend an LLM
  // call before anything runs. Deliberately NOT a refactor of those two
  // already-verified methods to share this — the persisted-field shape
  // differs per gate and isn't needed here, only the boolean answer, so
  // mirroring these two simple conditions is a smaller, safer footprint than
  // restructuring production-critical branching logic.
  wouldSkipLlmAnalysis(email: { from: string; subject: string; preview: string }, mailboxEmail: string, ownAddresses: string[] = []): boolean {
    if (this.isOwnAddress(email.from, mailboxEmail, ownAddresses)) return true;
    return !!this.preFilter(email);
  }

  /** The deterministic rules (receipts, robots, HaiVE's own reports…) with this server's own sending addresses. */
  preFilter(email: { from: string; subject?: string; preview?: string }): DeterministicPreFilterMatch | null {
    return classifyEmailDeterministically({ from: email.from, subject: email.subject ?? '', preview: email.preview ?? '' }, { systemSenders: this.systemSenders });
  }

  /**
   * Automated mail still sitting in "Needs Response" — stored while the AI
   * couldn't read it (no credits), or before the rules knew it — leaves it:
   * receipts, no-reply robots, HaiVE's own reports. Mail the AI did read is
   * only overruled by the unmistakable rules (receipts, bounces, auto-replies,
   * HaiVE's own mail); a no-reply sender the AI judged to need an answer keeps
   * that judgement. Returns how many were moved out.
   */
  async quietAutomatedMail(userId: string): Promise<number> {
    const waiting = await this.itemModel
      .find({ userId, ...needsResponseMatch() })
      .sort({ receivedAt: -1 })
      .limit(1000)
      .select('fromAddress subject bodyPreview analysisState')
      .lean<{ _id: Types.ObjectId; fromAddress: string; subject?: string; bodyPreview?: string; analysisState?: string }[]>()
      .exec();
    let quieted = 0;
    const changed: Types.ObjectId[] = [];
    for (const row of waiting) {
      const match = this.preFilter({ from: row.fromAddress ?? '', subject: row.subject, preview: row.bodyPreview });
      if (!match) continue;
      const unread = row.analysisState === 'pending';
      if (!unread && !UNMISTAKABLE_RULES.has(match.ruleName)) continue;
      const result = await this.itemModel
        .updateOne(
          { _id: row._id, ...needsResponseMatch() },
          {
            $set: {
              intent: 'other',
              priority: 'low',
              urgency: 'low',
              shouldDraft: false,
              fromRole: 'external_other',
              aiStatus: 'no_reply_needed',
              expectedNextAction: 'no_action_required',
              recommendedAction: match.reason,
              reason: match.reason,
              ...(unread ? { deterministicInput: { skippedLlmCall: true, reasonForSkip: `deterministic pre-filter: ${match.ruleName}` } } : {}),
            },
            $unset: { analysisState: '', analysisError: '' },
          },
        )
        .exec();
      quieted += result.modifiedCount ?? 0;
      changed.push(row._id);
    }
    if (quieted > 0) await this.stopResponseTimes({ userId, _id: { $in: changed } });
    if (quieted > 0) this.logger.log(`Moved ${quieted} automated email(s) of user ${userId} out of Needs Response`);
    return quieted;
  }

  /** Sent by the mailbox itself — under its sign-in address or any of its aliases. */
  private isOwnAddress(address: string, mailboxEmail: string, ownAddresses: string[] = []): boolean {
    const from = normalizeAddress(address);
    return from === normalizeAddress(mailboxEmail) || ownAddresses.some((own) => normalizeAddress(own) === from);
  }

  // Correlates the email, calls python-agent for classification+draft,
  // persists the result, and notifies the mailbox owner. Called by the
  // scheduled poller (new emails) and by regenerate() (re-running analysis
  // on an already-stored email, no Graph re-fetch).
  async analyzeAndCreate(
    organizationId: string,
    userId: string,
    mailboxEmail: string,
    email: TodaysEmail,
    context: EmailCorrelationContext,
    extras: IngestExtras = {},
  ): Promise<EmailIntelligenceItemDocument | null> {
    const { correlation, matchedBusinessSummary } = this.correlate(email, context);

    const baseFields = {
      organizationId,
      userId,
      mailboxEmail,
      externalMessageId: email.id,
      conversationId: email.conversationId || undefined,
      internetMessageId: email.internetMessageId || undefined,
      inReplyTo: email.inReplyTo || undefined,
      references: email.references?.length ? email.references : undefined,
      receivedAt: new Date(email.receivedAt),
      subject: email.subject,
      fromAddress: email.from,
      fromName: email.fromName || undefined,
      ccAddresses: email.cc?.length ? email.cc : undefined,
      replyToAddresses: email.replyTo?.length ? email.replyTo : undefined,
      toAddresses: email.to,
      bodyPreview: email.preview,
      isRead: email.isRead,
      importance: email.importance,
      matchConfidence: correlation?.matchConfidence ?? 'none',
      matchedBusinessKey: correlation?.matchedBusinessKey,
      matchedBusinessName: correlation?.matchedBusinessName,
      resolvedGroupKey: correlation?.resolvedGroupKey ?? undefined,
      matchedBusinessSummary,
    };

    try {
      // Phase 17, Layer 1 — deterministic pre-gate, before any LLM call. A
      // message sent FROM our own mailbox is never something we owe a reply
      // to; skip the (costly) LLM call entirely rather than asking the model
      // to work this out from raw from/to text, which is exactly what
      // produced customer/vendor-voiced drafts before this fix.
      if (this.isOwnAddress(email.from, mailboxEmail, extras.ownAddresses)) {
        return await this.itemModel.create({
          ...baseFields,
          intent: 'internal',
          priority: 'low',
          urgency: 'low',
          sentiment: 'neutral',
          recommendedAction: 'No action needed — this message was sent from your own mailbox.',
          shouldDraft: false,
          fromRole: 'internal',
          aiStatus: 'no_reply_needed',
          expectedNextAction: 'awaiting_customer',
          reason: 'This message was sent from your own connected mailbox — no reply needed.',
          deterministicInput: { skippedLlmCall: true, reasonForSkip: 'fromAddress matches mailboxEmail' },
          result: {},
        });
      }

      // Deterministic pre-filter — bounce/auto-reply/marketing mail never
      // needs an LLM call to know it needs no reply. Skips straight to
      // persistence, same shape/reasoning as the Layer 1 gate above.
      const preFilterMatch = this.preFilter(email);
      if (preFilterMatch) {
        return await this.itemModel.create({
          ...baseFields,
          intent: 'other',
          priority: 'low',
          urgency: 'low',
          sentiment: 'neutral',
          recommendedAction: preFilterMatch.reason,
          shouldDraft: false,
          fromRole: 'external_other',
          aiStatus: 'no_reply_needed',
          expectedNextAction: 'no_action_required',
          reason: preFilterMatch.reason,
          deterministicInput: { skippedLlmCall: true, reasonForSkip: `deterministic pre-filter: ${preFilterMatch.ruleName}` },
          result: {},
        });
      }

      // Already answered in Outlook before HaiVE ever saw it: the conversation
      // is settled, so there is nothing for the AI to triage or draft. Stored
      // as answered, without spending an AI call or raising a notification.
      if (extras.answered) {
        return await this.itemModel.create({
          ...baseFields,
          ...extras.answered,
          intent: correlation ? 'existing_customer' : 'other',
          priority: 'medium',
          urgency: 'medium',
          sentiment: 'neutral',
          recommendedAction: 'Already answered in Outlook — nothing to do unless the customer writes again.',
          shouldDraft: false,
          fromRole: correlation ? 'customer' : 'external_other',
          expectedNextAction: 'company_reply',
          reason: 'You had already replied to this email in Outlook when HaiVE picked it up.',
          deterministicInput: { skippedLlmCall: true, reasonForSkip: 'already answered in Outlook' },
          result: {},
        });
      }

      if (extras.past) {
        const reason = 'Arrived while HaiVE was not reading this mailbox — not read by the AI. Run AI analysis for a suggested reply.';
        return await this.itemModel.create({
          ...baseFields,
          intent: correlation ? 'existing_customer' : 'other',
          priority: email.importance === 'high' ? 'high' : 'medium',
          urgency: email.importance === 'high' ? 'high' : 'medium',
          sentiment: 'neutral',
          recommendedAction: reason,
          shouldDraft: false,
          fromRole: correlation ? 'customer' : 'external_other',
          expectedNextAction: 'company_reply',
          reason,
          deterministicInput: { skippedLlmCall: true, reasonForSkip: 'first seen long after it arrived' },
          result: {},
        });
      }

      // Live fetch: shown now as Outlook has it; the AI reading (and its notification) follows.
      if (extras.deferAnalysis) {
        const waiting = await this.itemModel.create({
          ...baseFields,
          intent: correlation ? 'existing_customer' : 'other',
          priority: email.importance === 'high' ? 'high' : 'medium',
          urgency: email.importance === 'high' ? 'high' : 'medium',
          sentiment: 'neutral',
          recommendedAction: 'Reply to this email.',
          shouldDraft: false,
          fromRole: correlation ? 'customer' : 'external_other',
          expectedNextAction: 'company_reply',
          reason: AWAITING_AI_REASON,
          analysisState: 'pending',
          analysisAttempts: 0,
          deterministicInput: { skippedLlmCall: true, reasonForSkip: 'stored live; the AI reads it next' },
          result: {},
        });
        this.trackResponseTime(waiting);
        return waiting;
      }

      const salesperson = await this.usersService.findById(userId);
      const deterministicInput = this.buildAnalysisPayload(email, correlation, matchedBusinessSummary, mailboxEmail, salesperson?.name, extras.thread);
      let result: Record<string, unknown>;
      try {
        result = await this.callAnalyze(organizationId, userId, deterministicInput);
      } catch (err) {
        // The AI is an enrichment, not the gatekeeper: an email it could not
        // read (no credits, an outage) is still a customer waiting for an
        // answer. It is stored and tracked as such, flagged as not yet read by
        // the AI, and retried on later syncs — never dropped.
        const reason = analysisFailureReason(err);
        this.logger.warn(`AI analysis unavailable for a message of user ${userId} (${(err as Error).message}) — stored without it`);
        const stored = await this.itemModel.create({
          ...baseFields,
          intent: correlation ? 'existing_customer' : 'other',
          priority: email.importance === 'high' ? 'high' : 'medium',
          urgency: email.importance === 'high' ? 'high' : 'medium',
          sentiment: 'neutral',
          recommendedAction: 'Reply to this email. ' + reason,
          shouldDraft: false,
          fromRole: correlation ? 'customer' : 'external_other',
          expectedNextAction: 'company_reply',
          reason,
          analysisState: 'pending',
          analysisAttempts: 1,
          analysisError: reason,
          deterministicInput: { skippedLlmCall: true, reasonForSkip: 'AI analysis unavailable' },
          result: {},
        });
        // The customer is waiting all the same, so the response time runs.
        this.trackResponseTime(stored);
        await this.notificationsService
          .create(
            userId,
            {
              kind: 'system',
              title: 'New email needs a reply',
              description: `${email.subject || '(no subject)'} — not yet read by the AI`,
              source: 'email-intelligence',
              entityType: 'email',
              entityId: stored._id.toString(),
            },
            organizationId,
          )
          .catch(() => undefined);
        return stored;
      }
      const decision = this.applyPerspectiveValidation(email.id, email.from, result.intent as string, result);

      const created = await this.itemModel.create({
        ...baseFields,
        intent: result.intent,
        priority: result.priority,
        urgency: result.urgency,
        sentiment: result.sentiment,
        recommendedAction: result.recommendedAction,
        shouldDraft: decision.shouldDraftFinal,
        draftReply: decision.draftReply,
        draftReasoning: result.draftReasoning ?? undefined,
        fromRole: decision.fromRole,
        aiStatus: decision.aiStatus,
        expectedNextAction: decision.expectedNextAction,
        reason: decision.reason,
        deterministicInput,
        result,
      });

      await this.notificationsService.create(
        userId,
        {
          kind: 'system',
          title: `New ${intentLabel(result.intent as string).toLowerCase()} email needs review`,
          description: `${email.subject || '(no subject)'} — ${result.priority} priority`,
          source: 'email-intelligence',
          entityType: 'email',
          entityId: created._id.toString(),
        },
        organizationId,
      );

      // Email SLA (isolated extension, see email-sla.module.ts) — best-effort,
      // never blocks email sync itself. No-ops entirely unless
      // EMAIL_SLA_ENABLED is set. Whether the clock runs depends on whether
      // somebody owes an answer, not on whether the AI drafted one.
      this.trackResponseTime(created);

      return created;
    } catch (err) {
      // A concurrent poll tick already inserted this exact message — not a
      // real failure, the unique index is the authoritative dedup guard.
      if ((err as { code?: number }).code === DUPLICATE_KEY_ERROR) return null;
      throw err;
    }
  }

  /**
   * The notification analyzeAndCreate raises, for an email stored live and read by the AI
   * afterwards: "needs review" once read, "needs a reply — not yet read by the AI" when the AI
   * could not read it. Nothing for one that turned out to need no AI (own mail, automated mail).
   */
  async announceNewEmail(item: EmailIntelligenceItemDocument, read: boolean): Promise<void> {
    if (read && (item.deterministicInput as { skippedLlmCall?: boolean } | undefined)?.skippedLlmCall) return;
    await this.notificationsService
      .create(
        item.userId,
        read
          ? {
              kind: 'system',
              title: `New ${intentLabel(item.intent).toLowerCase()} email needs review`,
              description: `${item.subject || '(no subject)'} — ${item.priority} priority`,
              source: 'email-intelligence',
              entityType: 'email',
              entityId: item._id.toString(),
            }
          : {
              kind: 'system',
              title: 'New email needs a reply',
              description: `${item.subject || '(no subject)'} — not yet read by the AI`,
              source: 'email-intelligence',
              entityType: 'email',
              entityId: item._id.toString(),
            },
        item.organizationId,
      )
      .catch(() => undefined);
  }

  private deriveFromRole(intent: string): 'customer' | 'vendor' | 'external_other' {
    if (intent === 'vendor') return 'vendor';
    const customerIntents = new Set([
      'new_enquiry', 'existing_customer', 'quotation_request', 'price_negotiation',
      'complaint', 'technical_support', 'escalation', 'meeting_request',
    ]);
    return customerIntents.has(intent) ? 'customer' : 'external_other';
  }

  // Phase 17, Layer 2 — never trust the model's own shouldDraft blindly.
  // draftWrittenFromOurPerspective is the model's explicit, forced self-check
  // (see EMAIL_INTENT_TOOL/EMAIL_INTENT_SYSTEM_PROMPT); if it drafted a reply
  // but flagged doubt about perspective, the draft is discarded here — never
  // shown as ready — and the failure is logged for debugging, matching the
  // reported bug's exact "do not generate the draft, log the issue" ask.
  private applyPerspectiveValidation(
    itemIdForLog: string,
    fromAddress: string,
    intent: string,
    result: Record<string, unknown>,
  ): {
    fromRole: 'customer' | 'vendor' | 'external_other';
    shouldDraftFinal: boolean;
    draftReply: string | undefined;
    // Absent when a person has to answer and the AI wrote nothing.
    aiStatus: 'draft_ready' | 'no_reply_needed' | 'validation_failed' | undefined;
    expectedNextAction: 'company_reply' | 'no_action_required';
    reason: string;
  } {
    const fromRole = this.deriveFromRole(intent);
    const llmShouldDraft = !!result.shouldDraft;
    // EMAIL_INTENT_TOOL now sets strict:true, which guarantees this key is
    // always present (never silently omitted — the exact failure mode a live
    // test caught before strict mode was added). With presence guaranteed,
    // requiring an explicit true is the correct, fully-closed check — a
    // missing/null/false value all correctly fail the draft rather than
    // defaulting to "ok".
    const perspectiveOk = result.draftWrittenFromOurPerspective === true;

    if (llmShouldDraft && !perspectiveOk) {
      this.logger.warn(
        `Draft perspective self-check failed for email ${itemIdForLog} (from ${fromAddress}) — discarding generated draft.`,
      );
      return {
        fromRole,
        shouldDraftFinal: false,
        draftReply: undefined,
        aiStatus: 'validation_failed',
        // Somebody still has to write the answer the AI could not.
        expectedNextAction: 'company_reply',
        reason: 'The AI drafted a reply but failed its own perspective self-check — discarded for manual review.',
      };
    }

    const shouldDraftFinal = llmShouldDraft && perspectiveOk;
    // Whether a person has to act is its own question. Types the AI never drafts
    // for (an escalation, a payment question, a purchase order) are not handled
    // just because nothing was written for them.
    const replyOwed = shouldDraftFinal || result.humanActionRequired === true || HUMAN_DECISION_INTENTS.includes(intent);
    return {
      fromRole,
      shouldDraftFinal,
      draftReply: shouldDraftFinal ? ((result.draftReply as string) ?? undefined) : undefined,
      aiStatus: shouldDraftFinal ? 'draft_ready' : replyOwed ? undefined : 'no_reply_needed',
      expectedNextAction: replyOwed ? 'company_reply' : 'no_action_required',
      reason: (result.draftReasoning as string) || (result.recommendedAction as string) || '',
    };
  }

  private correlate(email: TodaysEmail, context: EmailCorrelationContext) {
    const match = correlateSingleEmail({ from: email.from, to: email.to, subject: email.subject }, context);
    if (!match) return { correlation: null, matchedBusinessSummary: undefined };

    const group = match.resolvedGroupKey ? context.groups.get(match.resolvedGroupKey) : undefined;
    if (!group) return { correlation: match, matchedBusinessSummary: undefined };

    return {
      correlation: match,
      matchedBusinessSummary: {
        openDealCount: group.deals.filter((d) => d.dealStatus === 'open').length,
        wonDealCount: group.deals.filter((d) => d.dealStatus === 'won').length,
        // Real previous quotes only — never a cost/margin/discount number,
        // none exist anywhere on Quote today (Phase 14b explicitly defers
        // quotation pricing intelligence).
        previousQuotes: group.quotes.slice(0, 10).map((q) => ({
          quoteNumber: q.quoteNumber,
          quoteName: q.quoteName,
          quoteAmount: q.quoteAmount,
          currency: q.currency,
          quoteStatus: q.quoteStatus,
        })),
      },
    };
  }

  private buildAnalysisPayload(
    email: TodaysEmail,
    correlation: ReturnType<typeof correlateSingleEmail>,
    matchedBusinessSummary: ReturnType<EmailIntelligenceService['correlate']>['matchedBusinessSummary'],
    mailboxEmail: string,
    salespersonName?: string,
    thread?: ThreadMessage[],
  ) {
    return {
      // The earlier messages of this conversation, both directions, oldest
      // first — so the email is judged (and any reply drafted) as the next
      // turn of a conversation, not as a message out of nowhere.
      ...(thread?.length ? { thread } : {}),
      // Phase 17 — the single missing signal that let drafts get written in
      // the wrong voice: without this, the model had no way to know which
      // address is "us" versus the external party. Never remove without a
      // new correctness pass (see EMAIL_INTENT_SYSTEM_PROMPT's own comment).
      ourEmail: mailboxEmail,
      // Real first name of the mailbox owner, when known — lets the draft
      // sign off as an actual person ("Best, Sanjay") instead of a generic
      // business-name signature, part of making drafts read as human-written.
      ourName: salespersonName || null,
      email: {
        subject: email.subject,
        from: email.from,
        to: email.to,
        preview: email.preview,
        isRead: email.isRead,
        importance: email.importance,
      },
      correlation: {
        matchConfidence: correlation?.matchConfidence ?? 'none',
        matchedBusinessName: correlation?.matchedBusinessName ?? null,
      },
      businessContext: matchedBusinessSummary ?? null,
    };
  }

  // Billed like business-knowledge-chat.service.ts's ask() — reserve() is a
  // hard stop before any LLM call. The two callers behave correctly without
  // any extra handling here: analyzeAndCreate() is only ever invoked from
  // email-intelligence-sync.service.ts's cron loop, which already wraps
  // each email in its own try/catch (isolating one insufficient-balance
  // org from the rest of the sweep); regenerate() is a real, user-triggered
  // controller action, so a 402 thrown here propagates straight through to
  // the HTTP response unchanged, same as chat's existing error shape.
  private async callAnalyze(organizationId: string, userId: string, payload: Record<string, unknown>) {
    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, userId), userId, requestId, 'email-intelligence-analyze');

    try {
      const token = this.jwt.sign({ sub: userId, organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<Record<string, unknown>>(
          `${this.pythonAgentUrl}/email-intelligence/analyze`,
          { ...payload, request_id: requestId },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      await this.reservations.settle(requestId);
      return data;
    } catch (err) {
      await this.reservations.release(requestId);
      throw err;
    }
  }

  // Phase 19 — Unified Analytics Dashboard's email activity widget, reworked
  // twice after live feedback: (1) restricted to RELEVANT_EMAIL_INTENTS —
  // "business mail" only, same allow-list the AI Email Inbox's own
  // "Relevant" tab already filters to, never spam/internal/bounce noise;
  // (2) generalized from a locked calendar-month period to an arbitrary
  // [start, end) Date range, since email activity is naturally a daily-
  // rolling concept ("how many did I send today") unlike the rest of this
  // dashboard's inherently-monthly revenue/target concepts — this widget
  // gets its own independent day-based filter on the frontend, decoupled
  // from the page's month picker. sentCount is scoped by sentAt falling in
  // range (replies actually dispatched); missedCount/newEnquiryCount/
  // byIntent are scoped by receivedAt falling in range. "Missed" = still
  // status:'pending' more than 24h after receivedAt — status:'pending'
  // alone already implies sentAt is unset (send() requires
  // status==='approved' first).
  async getActivityStats(
    organizationId: string,
    start: Date,
    end: Date,
    storeConstraint?: string,
    personalConstraint?: string,
  ): Promise<{
    totalRelevantCount: number;
    sentCount: number;
    repliedCount: number;
    missedCount: number;
    newEnquiryCount: number;
    byIntent: { intent: string; label: string; receivedCount: number; sentCount: number }[];
  }> {
    const userFilter = await this.resolveMonthlyUserFilter(organizationId, storeConstraint, personalConstraint);

    // receivedRows analyzes the inbox side (what arrived, by category);
    // sentRows analyzes the "sent box" the same way — replies actually
    // dispatched in this range, by the category of the item they answered.
    // sentAt reflects when a reply went out, independent of when its
    // original email was received, so a category's sentCount can include
    // items received before this range but replied to within it — the
    // honest, real meaning of "analyze the sent box for this window".
    // repliedCount is the sibling of sentCount for emails answered directly
    // in the real Outlook client rather than through this app — see
    // buildActivityKindMatch's 'replied' branch.
    const [sentCount, repliedCount, missedCount, receivedRows, sentRows] = await Promise.all([
      this.itemModel.countDocuments(this.buildActivityKindMatch(organizationId, 'sent', start, end, userFilter)).exec(),
      this.itemModel.countDocuments(this.buildActivityKindMatch(organizationId, 'replied', start, end, userFilter)).exec(),
      this.itemModel.countDocuments(this.buildActivityKindMatch(organizationId, 'missed', start, end, userFilter)).exec(),
      this.itemModel
        .aggregate<{ _id: string; count: number }>([
          {
            $match: {
              organizationId,
              ...userFilter,
              intent: { $in: RELEVANT_EMAIL_INTENTS },
              receivedAt: { $gte: start, $lt: end },
            },
          },
          { $group: { _id: '$intent', count: { $sum: 1 } } },
        ])
        .exec(),
      this.itemModel
        .aggregate<{ _id: string; count: number }>([
          {
            $match: {
              organizationId,
              ...userFilter,
              intent: { $in: RELEVANT_EMAIL_INTENTS },
              sentAt: { $gte: start, $lt: end },
            },
          },
          { $group: { _id: '$intent', count: { $sum: 1 } } },
        ])
        .exec(),
    ]);

    const receivedByIntent = new Map(receivedRows.map((r) => [r._id, r.count]));
    const sentByIntent = new Map(sentRows.map((r) => [r._id, r.count]));
    // Zero-filled across every relevant intent (never just the ones with a
    // hit) — same "list every known category, never fabricate/hide a row"
    // convention this app's other breakdown widgets already follow.
    const byIntent = RELEVANT_EMAIL_INTENTS.map((intent) => ({
      intent,
      label: RELEVANT_INTENT_LABELS[intent],
      receivedCount: receivedByIntent.get(intent) ?? 0,
      sentCount: sentByIntent.get(intent) ?? 0,
    }));
    const totalRelevantCount = byIntent.reduce((sum, r) => sum + r.receivedCount, 0);
    const newEnquiryCount = receivedByIntent.get('new_enquiry') ?? 0;

    return { totalRelevantCount, sentCount, repliedCount, missedCount, newEnquiryCount, byIntent };
  }

  // Back-compat convenience for callers that still think in calendar months
  // (AnalyticsDashboardService's composite overview) — converts to a range
  // and delegates, so the two never compute this differently.
  async getMonthlyStats(organizationId: string, period: string, storeConstraint?: string, personalConstraint?: string) {
    const { start, end } = periodToDateRange(period);
    return this.getActivityStats(organizationId, start, end, storeConstraint, personalConstraint);
  }

  // Phase 19 — the Unified Analytics Dashboard's email drill-down. Reuses
  // the exact same match-building logic getActivityStats' counts already
  // use (via the shared buildActivityKindMatch helper below), so the
  // drill-down list can never drift out of sync with the stat tile's own
  // number. kind:'intent' drills into one specific relevant intent bucket
  // (pass intent:'new_enquiry' for the New Enquiries headline stat too).
  async listActivity(
    organizationId: string,
    kind: 'sent' | 'missed' | 'intent',
    start: Date,
    end: Date,
    storeConstraint?: string,
    personalConstraint?: string,
    intent?: string,
  ): Promise<EmailIntelligenceItemDocument[]> {
    const userFilter = await this.resolveMonthlyUserFilter(organizationId, storeConstraint, personalConstraint);
    return this.itemModel
      .find(this.buildActivityKindMatch(organizationId, kind, start, end, userFilter, intent))
      .sort({ receivedAt: -1 })
      .limit(200)
      .exec();
  }

  private async resolveMonthlyUserFilter(
    organizationId: string,
    storeConstraint?: string,
    personalConstraint?: string,
  ): Promise<Record<string, unknown>> {
    let userIds: string[] | undefined;
    if (personalConstraint) {
      userIds = [personalConstraint];
    } else if (storeConstraint) {
      const users = await this.usersService.findAll(organizationId);
      userIds = users.filter((u) => u.storeId === storeConstraint).map((u) => u._id.toString());
    }
    return userIds ? { userId: { $in: userIds } } : {};
  }

  // sentCount/missedCount/repliedCount/byIntent's exact definitions,
  // factored out so getActivityStats (counts), getEmailAnalyticsByEmployee,
  // getEmailProductivityStats, and listActivity (drill-down records) can
  // never disagree. 'sent'/'missed'/'replied' are restricted to RELEVANT_
  // EMAIL_INTENTS — business mail only, matching the widget's whole point.
  private buildActivityKindMatch(
    organizationId: string,
    kind: 'sent' | 'missed' | 'replied' | 'intent',
    start: Date,
    end: Date,
    userFilter: Record<string, unknown>,
    intent?: string,
  ): Record<string, unknown> {
    // An explicit single intent narrows 'sent' to one category's sent-box
    // drill-down (e.g. "Vendor emails replied to this range"); otherwise
    // every relevant category, matching the headline sentCount stat.
    const relevantFilter = {
      intent: intent && RELEVANT_EMAIL_INTENTS.includes(intent) ? intent : { $in: RELEVANT_EMAIL_INTENTS },
    };
    // An email that was actually answered is work done, whatever category it
    // was filed under — mail brought in from mailbox history, or stored while
    // the AI was unavailable, has no real category ('other') and used to be
    // left out of the counts even though someone had replied to it. Only mail
    // from our own organization and spam stay out.
    const answeredFilter = intent && RELEVANT_EMAIL_INTENTS.includes(intent) ? { intent } : { intent: { $nin: ['internal', 'spam'] } };
    if (kind === 'sent') {
      return { organizationId, ...userFilter, ...answeredFilter, sentAt: { $gte: start, $lt: end } };
    }
    // A reply sent directly in the mailbox owner's real Outlook client —
    // never routed through this app's own approve/send flow (that's 'sent'
    // above; status stays 'pending' the whole time). Detected during sync by
    // cross-referencing the item's conversationId against Sent Items — see
    // EmailIntelligenceSyncService.detectExternalReplies. Kept as its own
    // kind (not folded into 'sent') so "AI-assisted" vs "handled directly in
    // Outlook" both stay visible, even though both count as genuinely
    // handled for 'missed' purposes below.
    if (kind === 'replied') {
      return { organizationId, ...userFilter, ...answeredFilter, externalReplyDetectedAt: { $gte: start, $lt: end } };
    }
    if (kind === 'missed') {
      const missedCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      return {
        organizationId,
        ...userFilter,
        ...relevantFilter,
        // Missed = a reply is owed, nobody has given one (in this app, in
        // Outlook, or later in the thread), and it's been more than 24h. The
        // shared needs-response definition — not `status`, which only tracks
        // the AI draft's approval — so an answered email can't be counted
        // missed, and one whose approved draft never actually went out still is.
        ...needsResponseMatch(),
        receivedAt: { $gte: start, $lt: end, $lte: missedCutoff },
      };
    }
    return {
      organizationId,
      ...userFilter,
      intent: intent && RELEVANT_EMAIL_INTENTS.includes(intent) ? intent : { $in: RELEVANT_EMAIL_INTENTS },
      receivedAt: { $gte: start, $lt: end },
    };
  }

  // ---- Main Account: every business at a glance (analytics-dashboard/businesses-overview) ----
  //
  // A whole business's inbox as it stands now, every mailbox of it: the emails
  // still owed a reply (needsResponseMatch — the Inbox's "New enquiries" and
  // "To reply" boxes together), those waiting over 24 hours, and the new
  // enquiries among them. Not tied to a period: what is waiting is waiting.

  private businessInboxMatch(organizationId: string, which: BusinessInboxView, now: Date, userId?: string): Record<string, unknown> {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    return {
      organizationId,
      // One person's own mailbox (Haive's briefing for someone who sees only their own work).
      ...(userId ? { userId } : {}),
      ...(which === 'overdue' ? { receivedAt: { $lte: dayAgo } } : {}),
      ...(which === 'new_enquiries' ? { intent: { $in: ENQUIRY_INTENTS } } : {}),
      ...needsResponseMatch(),
    };
  }

  /** One query: waiting for a reply, of which over 24 hours, of which new enquiries. */
  async businessInboxCounts(organizationId: string, now = new Date(), userId?: string): Promise<{ waiting: number; overdue: number; newEnquiries: number }> {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const [row] = await this.itemModel
      .aggregate<{ waiting: number; overdue: number; newEnquiries: number }>([
        { $match: this.businessInboxMatch(organizationId, 'waiting', now, userId) },
        {
          $group: {
            _id: null,
            waiting: { $sum: 1 },
            overdue: { $sum: { $cond: [{ $lte: ['$receivedAt', dayAgo] }, 1, 0] } },
            newEnquiries: { $sum: { $cond: [{ $in: ['$intent', ENQUIRY_INTENTS] }, 1, 0] } },
          },
        },
      ])
      .exec();
    return { waiting: row?.waiting ?? 0, overdue: row?.overdue ?? 0, newEnquiries: row?.newEnquiries ?? 0 };
  }

  /** New enquiries still waiting for a reply that arrived before `before` (Haive's "a lead is waiting" alert). */
  async enquiriesWaitingSince(organizationId: string, before: Date, now = new Date()): Promise<{ count: number; oldest: Date | null }> {
    const [row] = await this.itemModel
      .aggregate<{ count: number; oldest: Date }>([
        { $match: { ...this.businessInboxMatch(organizationId, 'new_enquiries', now), receivedAt: { $lte: before } } },
        { $group: { _id: null, count: { $sum: 1 }, oldest: { $min: '$receivedAt' } } },
      ])
      .exec();
    return { count: row?.count ?? 0, oldest: row?.oldest ?? null };
  }

  /** The emails behind those numbers, longest waiting first. */
  async businessInboxList(organizationId: string, which: BusinessInboxView, limit: number, now = new Date()): Promise<{ items: BusinessInboxRow[]; total: number }> {
    const match = this.businessInboxMatch(organizationId, which, now);
    const [docs, total] = await Promise.all([
      this.itemModel
        .find(match)
        .sort({ receivedAt: 1 })
        .limit(limit)
        .select({ subject: 1, fromAddress: 1, fromName: 1, replyToAddresses: 1, receivedAt: 1, mailboxEmail: 1, intent: 1, reason: 1, analysisState: 1, urgency: 1 })
        .lean<Record<string, any>[]>()
        .exec(),
      this.itemModel.countDocuments(match).exec(),
    ]);
    return {
      total,
      items: docs.map((d) => {
        const from = String(d.fromAddress ?? '').toLowerCase();
        // A website form sends from a relay address; the customer is in Reply-To.
        const replyTo = (d.replyToAddresses as string[] | undefined)?.find((a) => a && a.toLowerCase() !== from);
        return {
          id: d._id.toString(),
          subject: d.subject || '(no subject)',
          from: replyTo ?? (d.fromName?.trim() || d.fromAddress || 'Unknown sender'),
          receivedAt: d.receivedAt,
          mailbox: d.mailboxEmail,
          intent: d.intent,
          reason: d.analysisState === 'pending' ? undefined : d.reason,
          urgent: d.urgency === 'high' || d.urgency === 'critical',
        };
      }),
    };
  }

  // ---- Team Performance (team-performance/) ----
  //
  // The same rules as the Sent/Missed pages and Employee Productivity, so the
  // numbers agree everywhere:
  //  - received: relevant mail (RELEVANT_EMAIL_INTENTS) that arrived in the period;
  //  - replied: a reply sent in the period through HaiVE (sentAt) or in Outlook
  //    (externalReplyDetectedAt), any category but internal/spam — a later
  //    message of the same conversation (threadRespondedAt) is not a second reply;
  //  - pending: owed and unanswered (needsResponseMatch), still inside its 24 hours;
  //  - missed: owed and unanswered, its 24 hours ran out inside the period — so
  //    "missed today" is what became overdue today, not always zero;
  //  - unanswered: arrived in the period and still owed a reply now, however old;
  //  - customer_replies: customers writing back in a conversation (the message
  //    answers an earlier one) that arrived in the period;
  //  - awaiting_customer: we replied in the period and asked the customer
  //    something, and they have not written back since.
  // Mailboxes handled by someone else count for that person (mailboxAttribution).
  private teamEmailMatch(organizationId: string, metric: TeamEmailMetric, start: Date, end: Date, owners: string[], now: Date): Record<string, unknown> {
    const day = 24 * 60 * 60 * 1000;
    const base = { organizationId, userId: { $in: owners } };
    if (metric === 'received') return { ...base, intent: { $in: RELEVANT_EMAIL_INTENTS }, receivedAt: { $gte: start, $lt: end } };
    if (metric === 'replied')
      return {
        ...base,
        intent: { $nin: ['internal', 'spam'] },
        $or: [{ sentAt: { $gte: start, $lt: end } }, { externalReplyDetectedAt: { $gte: start, $lt: end } }],
      };
    if (metric === 'customer_replies')
      return { ...base, intent: { $in: RELEVANT_EMAIL_INTENTS }, receivedAt: { $gte: start, $lt: end }, inReplyTo: { $exists: true, $nin: [null, ''] } };
    if (metric === 'awaiting_customer')
      return {
        ...base,
        threadHead: { $ne: false },
        replyAwaitsCustomer: true,
        $or: [{ sentAt: { $gte: start, $lt: end } }, { externalReplyDetectedAt: { $gte: start, $lt: end } }],
      };
    if (metric === 'pending')
      return { ...base, intent: { $in: RELEVANT_EMAIL_INTENTS }, ...needsResponseMatch(), receivedAt: { $gte: start, $lt: end, $gt: new Date(now.getTime() - day) } };
    if (metric === 'unanswered') return { ...base, intent: { $in: RELEVANT_EMAIL_INTENTS }, ...needsResponseMatch(), receivedAt: { $gte: start, $lt: end } };
    const upTo = Math.min(end.getTime(), now.getTime());
    return {
      ...base,
      intent: { $in: RELEVANT_EMAIL_INTENTS },
      ...needsResponseMatch(),
      receivedAt: { $gte: new Date(start.getTime() - day), $lt: new Date(upTo - day) },
    };
  }

  /** Per employee: every TEAM_EMAIL_METRICS figure in the period. */
  async teamEmailCounts(organizationId: string, start: Date, end: Date, employeeIds: string[], now = new Date()): Promise<Map<string, Record<TeamEmailMetric, number>>> {
    const counts = new Map<string, Record<TeamEmailMetric, number>>();
    if (employeeIds.length === 0) return counts;
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return counts;
    const metrics = TEAM_EMAIL_METRICS;
    const grouped = await Promise.all(
      metrics.map((metric) =>
        this.itemModel
          .aggregate<{ _id: string; count: number }>([
            { $match: this.teamEmailMatch(organizationId, metric, start, end, attribution.mailboxOwnerIds, now) },
            { $group: { _id: '$userId', count: { $sum: 1 } } },
          ])
          .exec(),
      ),
    );
    metrics.forEach((metric, i) => {
      for (const row of grouped[i]) {
        const employee = attribution.employeeOf(String(row._id));
        const entry = counts.get(employee) ?? { received: 0, replied: 0, pending: 0, missed: 0, unanswered: 0, customer_replies: 0, awaiting_customer: 0 };
        entry[metric] += row.count;
        counts.set(employee, entry);
      }
    });
    return counts;
  }

  /**
   * Per employee: the customer emails they answered in the period (the "replied"
   * figure), how long each customer waited — from the email arriving to the reply
   * being sent, in HaiVE or in Outlook — and where the replies were written. A reply
   * someone only marked as sent ("I already replied") counts as replied, but has no
   * real time, so it is left out of the wait.
   */
  async teamReplyStats(organizationId: string, start: Date, end: Date, employeeIds: string[], now = new Date()): Promise<Map<string, TeamReplyStats>> {
    const stats = new Map<string, TeamReplyStats>();
    if (employeeIds.length === 0) return stats;
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return stats;
    const docs = await this.itemModel
      .find(this.teamEmailMatch(organizationId, 'replied', start, end, attribution.mailboxOwnerIds, now))
      .select({ userId: 1, receivedAt: 1, sentAt: 1, externalReplyDetectedAt: 1, replyMatchedVia: 1, threadRespondedAt: 1 })
      .lean<Record<string, any>[]>()
      .exec();
    for (const d of docs) {
      const employee = attribution.employeeOf(String(d.userId));
      const entry = stats.get(employee) ?? { timedReplies: 0, responseSecondsSum: 0, viaApp: 0, viaOutlook: 0 };
      const { respondedAt, respondedVia } = deriveRespondedInfo(d);
      if (respondedVia === 'app') entry.viaApp += 1;
      if (respondedVia === 'outlook') entry.viaOutlook += 1;
      const waited = respondedAt && d.receivedAt instanceof Date ? new Date(respondedAt).getTime() - d.receivedAt.getTime() : Number.NaN;
      if ((respondedVia === 'app' || respondedVia === 'outlook') && waited >= 0) {
        entry.timedReplies += 1;
        entry.responseSecondsSum += Math.round(waited / 1000);
      }
      stats.set(employee, entry);
    }
    return stats;
  }

  /**
   * Per employee: every message that left their mailbox in the period (its Sent
   * Items — written in HaiVE or in Outlook, replies and new mail alike). The
   * mailbox counts for whoever handles it, as for the figures above.
   */
  async teamSentCounts(organizationId: string, start: Date, end: Date, employeeIds: string[]): Promise<Map<string, number>> {
    if (employeeIds.length === 0) return new Map();
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return new Map();
    const rows = await this.itemModel.db
      .collection('email_sent_items')
      .aggregate<{ _id: string; count: number }>([
        { $match: { organizationId, userId: { $in: attribution.mailboxOwnerIds }, sentAt: { $gte: start, $lt: end } } },
        { $group: { _id: '$userId', count: { $sum: 1 } } },
      ])
      .toArray();
    return attribution.countsByEmployee(rows);
  }

  /**
   * Per employee: email follow-ups (the reminders HaiVE keeps for promised or
   * owed replies) completed in the period, still pending now, and of those the
   * ones past their due date. A mailbox counts for whoever handles it.
   */
  async teamFollowUpCounts(
    organizationId: string,
    start: Date,
    end: Date,
    employeeIds: string[],
    now = new Date(),
  ): Promise<Map<string, { completed: number; pending: number; overdue: number }>> {
    const counts = new Map<string, { completed: number; pending: number; overdue: number }>();
    if (employeeIds.length === 0) return counts;
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return counts;
    const owners = { organizationId, userId: { $in: attribution.mailboxOwnerIds } };
    const rows = await this.followUpModel
      .aggregate<{ _id: string; completed: number; pending: number; overdue: number }>([
        { $match: { ...owners, $or: [{ status: 'pending' }, { status: 'done', completedAt: { $gte: start, $lt: end } }] } },
        {
          $group: {
            _id: '$userId',
            completed: { $sum: { $cond: [{ $eq: ['$status', 'done'] }, 1, 0] } },
            pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
            overdue: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'pending'] }, { $lt: ['$dueDate', now] }] }, 1, 0] } },
          },
        },
      ])
      .exec();
    for (const row of rows) {
      const employee = attribution.employeeOf(String(row._id));
      const entry = counts.get(employee) ?? { completed: 0, pending: 0, overdue: 0 };
      entry.completed += row.completed;
      entry.pending += row.pending;
      entry.overdue += row.overdue;
      counts.set(employee, entry);
    }
    return counts;
  }

  /** The reminders behind teamFollowUpCounts: still pending (soonest due first), then completed in the period. */
  async teamFollowUpList(organizationId: string, start: Date, end: Date, employeeIds: string[], limit = 200, now = new Date()): Promise<{ items: TeamFollowUpRow[]; total: number }> {
    if (employeeIds.length === 0) return { items: [], total: 0 };
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return { items: [], total: 0 };
    const match = { organizationId, userId: { $in: attribution.mailboxOwnerIds }, $or: [{ status: 'pending' }, { status: 'done', completedAt: { $gte: start, $lt: end } }] };
    const [docs, total] = await Promise.all([this.followUpModel.find(match).sort({ status: -1, dueDate: 1 }).limit(limit).lean().exec(), this.followUpModel.countDocuments(match).exec()]);
    return {
      items: docs.map((d) => ({
        id: String(d._id),
        employeeId: attribution.employeeOf(String(d.userId)),
        title: d.title,
        business: d.businessName,
        dueDate: d.dueDate,
        status: d.status === 'done' ? 'done' : 'pending',
        overdue: d.status === 'pending' && new Date(d.dueDate).getTime() < now.getTime(),
        completedAt: d.completedAt,
        completedVia: d.completedVia,
      })),
      total,
    };
  }

  /** The messages behind teamSentCounts, newest first. */
  async teamSentList(
    organizationId: string,
    start: Date,
    end: Date,
    employeeIds: string[],
    limit = 200,
  ): Promise<{ items: TeamSentEmailRow[]; total: number }> {
    if (employeeIds.length === 0) return { items: [], total: 0 };
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return { items: [], total: 0 };
    const collection = this.itemModel.db.collection('email_sent_items');
    const match = { organizationId, userId: { $in: attribution.mailboxOwnerIds }, sentAt: { $gte: start, $lt: end } };
    const [docs, total] = await Promise.all([
      collection
        .find(match, { projection: { userId: 1, sentAt: 1, subject: 1, toAddresses: 1, bodyPreview: 1, inReplyTo: 1 } })
        .sort({ sentAt: -1 })
        .limit(limit)
        .toArray(),
      collection.countDocuments(match),
    ]);
    return {
      items: docs.map((d) => ({
        id: String(d._id),
        employeeId: attribution.employeeOf(String(d.userId)),
        sentAt: d.sentAt as Date,
        subject: (d.subject as string) || '(no subject)',
        to: ((d.toAddresses as string[] | undefined) ?? []).join(', '),
        preview: (d.bodyPreview as string | undefined) ?? '',
        isReply: !!d.inReplyTo,
      })),
      total,
    };
  }

  /** The emails behind one of those numbers, newest first. */
  async teamEmailList(
    organizationId: string,
    metric: TeamEmailMetric,
    start: Date,
    end: Date,
    employeeIds: string[],
    limit = 200,
    now = new Date(),
  ): Promise<{ items: TeamEmailRow[]; total: number }> {
    if (employeeIds.length === 0) return { items: [], total: 0 };
    const attribution = await this.mailboxAttribution(employeeIds);
    if (attribution.mailboxOwnerIds.length === 0) return { items: [], total: 0 };
    const match = this.teamEmailMatch(organizationId, metric, start, end, attribution.mailboxOwnerIds, now);
    const [docs, total] = await Promise.all([this.itemModel.find(match).sort({ receivedAt: -1 }).limit(limit).lean().exec(), this.itemModel.countDocuments(match).exec()]);
    const items = docs.map((d) => {
      const responded = deriveRespondedInfo(d);
      return {
        id: String(d._id),
        employeeId: attribution.employeeOf(String(d.userId)),
        receivedAt: d.receivedAt,
        subject: d.subject,
        from: d.fromName || d.fromAddress,
        fromAddress: d.fromAddress,
        business: d.matchedBusinessName,
        respondedAt: responded.respondedAt,
        respondedVia: responded.respondedVia,
        approvedBy: d.approvedBy,
        category: deriveCategory(d, now),
        intent: d.intent,
        summary: d.reason || d.draftReasoning,
        nextAction: d.recommendedAction,
      };
    });
    return { items, total };
  }

  // ---- Business Intelligence: Sent/Missed Email Analytics (sections 1+2) ----
  //
  // Lives here, not duplicated in BusinessIntelligenceModule, since that
  // module can freely import EmailIntelligenceModule (one-directional, zero
  // cycle risk — see business-intelligence.module.ts's own comment).

  async getEmailAnalyticsByEmployee(
    organizationId: string,
    kind: 'sent' | 'missed' | 'replied',
    start: Date,
    end: Date,
    filters: { employeeId?: string[]; storeId?: string[] },
  ): Promise<{ rows: EmployeeEmailAnalyticsRow[]; totalCount: number }> {
    const roster = await this.resolveEmailRoster(organizationId, filters);
    const attribution = await this.mailboxAttribution(roster.map((u) => u._id.toString()));
    const match = { ...this.buildActivityKindMatch(organizationId, kind, start, end, {}), userId: { $in: attribution.mailboxOwnerIds } };

    // 'replied' is the same simple "count per user" shape as 'sent' — only
    // 'missed' needs the priority/urgency/age-bucket breakdown below.
    if (kind === 'sent' || kind === 'replied') {
      const rows = await this.itemModel
        .aggregate<{ _id: string; count: number }>([{ $match: match }, { $group: { _id: '$userId', count: { $sum: 1 } } }])
        .exec();
      const byUser = attribution.countsByEmployee(rows);
      // Alongside "replied": everything that went out of the mailbox in the
      // range (Outlook's Sent Items) — replies, quotations sent, new emails.
      const outgoing =
        kind === 'replied'
          ? attribution.countsByEmployee(
              await this.itemModel.db
                .collection('email_sent_items')
                .aggregate<{ _id: string; count: number }>([
                  { $match: { organizationId, userId: { $in: attribution.mailboxOwnerIds }, sentAt: { $gte: start, $lt: end } } },
                  { $group: { _id: '$userId', count: { $sum: 1 } } },
                ])
                .toArray(),
            )
          : undefined;
      const result = roster
        .map((u) => ({
          userId: u._id.toString(),
          userName: u.name,
          count: byUser.get(u._id.toString()) ?? 0,
          ...(outgoing ? { outgoing: outgoing.get(u._id.toString()) ?? 0 } : {}),
        }))
        .sort((a, b) => b.count - a.count);
      return { rows: result, totalCount: result.reduce((sum, r) => sum + r.count, 0) };
    }

    // kind === 'missed' also needs a priority/urgency/age-bucket breakdown —
    // pulled and reduced in application code rather than a deeper aggregation
    // pipeline, same "small enough dataset, fetch and reduce" choice
    // listActivity's own 200-record cap already makes; missed mail per
    // employee is bounded by real overdue volume, not org-wide message count.
    const items = await this.itemModel.find(match).select('userId priority urgency receivedAt').exec();
    const byUser = new Map<string, EmailIntelligenceItemDocument[]>();
    for (const item of items) {
      const uid = attribution.employeeOf(item.userId);
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid)!.push(item);
    }

    const now = Date.now();
    const result = roster
      .map((u) => {
        const uid = u._id.toString();
        const userItems = byUser.get(uid) ?? [];
        return {
          userId: uid,
          userName: u.name,
          count: userItems.length,
          byPriority: this.tallyBy(userItems, 'priority'),
          byUrgency: this.tallyBy(userItems, 'urgency'),
          ageBuckets: this.tallyAgeBuckets(userItems, now),
        };
      })
      .sort((a, b) => b.count - a.count);

    return { rows: result, totalCount: result.reduce((sum, r) => sum + r.count, 0) };
  }

  private tallyBy(items: EmailIntelligenceItemDocument[], field: 'priority' | 'urgency'): { value: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const item of items) {
      const v = (item[field] as string) ?? 'unknown';
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
  }

  // Buckets are always 24h+ (kind:'missed' only ever matches items already
  // past the 24h missedCutoff — see buildActivityKindMatch), so there is no
  // 0-24h bucket here by design, not omission.
  private tallyAgeBuckets(items: EmailIntelligenceItemDocument[], now: number): { bucket: string; count: number }[] {
    const buckets = { '24-48h': 0, '48-72h': 0, '72h+': 0 };
    for (const item of items) {
      const ageHours = (now - item.receivedAt.getTime()) / 3_600_000;
      if (ageHours < 48) buckets['24-48h'] += 1;
      else if (ageHours < 72) buckets['48-72h'] += 1;
      else buckets['72h+'] += 1;
    }
    return Object.entries(buckets).map(([bucket, count]) => ({ bucket, count }));
  }

  // Same roster-eligibility rule as deal-performance-dashboard.service.ts's
  // own SALES_ROLES (manager+consultant) — Employee Productivity (section 3)
  // composes this exact per-employee breakdown, so the two must never use a
  // different roster definition. storeConstraint/employeeConstraint (server-
  // forced, from scopeBiFilters) always fully REPLACE the client-supplied
  // filter for that dimension rather than intersecting with it — same
  // "constraint replaces, never merely narrows" idiom as deals.controller.ts's
  // canOverride pattern, so a scoped caller can never broaden past their own
  // constraint by also supplying a filter value.
  private async resolveEmailRoster(
    organizationId: string,
    filters: { employeeId?: string[]; storeId?: string[] },
  ): Promise<UserDocument[]> {
    const users = await this.usersService.findTeamRoster(organizationId);
    return users.filter(
      (u) =>
        (!filters.storeId?.length || (u.storeId && filters.storeId.includes(u.storeId))) &&
        (!filters.employeeId?.length || filters.employeeId.includes(u._id.toString())),
    );
  }

  // Generalizes resolveMonthlyUserFilter to array-valued employeeId/storeId
  // filters (the BI global filter bar's multi-select) — left resolveMonthlyUserFilter
  // itself untouched since AnalyticsDashboardService's already-verified
  // getActivityStats/listActivity callers still pass single-value constraints.
  /**
   * Whose work a mailbox's email is. Email is stored under the account that
   * connected the mailbox; a shared mailbox (enquiries@) connected by the owner
   * and answered by a salesperson is marked as handled by that salesperson
   * (OutlookConnection.handledByUserId), and every per-employee email number
   * follows that. Given the employees being reported on, returns the mailbox
   * owners whose email counts as theirs, and how to fold results back.
   */
  private async mailboxAttribution(employeeIds: string[]) {
    const wanted = new Set(employeeIds);
    const handled = employeeIds.length
      ? await this.itemModel.db
          .collection('outlook_connections')
          .find({ handledByUserId: { $in: employeeIds }, isActive: true }, { projection: { userId: 1, handledByUserId: 1 } })
          .toArray()
      : [];
    // A mailbox someone else handles is not also its connecting user's own work.
    const handedOver = employeeIds.length
      ? await this.itemModel.db
          .collection('outlook_connections')
          .find({ userId: { $in: employeeIds }, isActive: true, handledByUserId: { $exists: true, $nin: [null, ''] } }, { projection: { userId: 1, handledByUserId: 1 } })
          .toArray()
      : [];
    const employeeByOwner = new Map<string, string>();
    for (const id of employeeIds) employeeByOwner.set(id, id);
    for (const c of handedOver) if (String(c.handledByUserId) !== String(c.userId)) employeeByOwner.delete(String(c.userId));
    for (const c of handled) if (wanted.has(String(c.handledByUserId))) employeeByOwner.set(String(c.userId), String(c.handledByUserId));
    const employeeOf = (ownerId: string) => employeeByOwner.get(ownerId) ?? ownerId;
    return {
      mailboxOwnerIds: [...employeeByOwner.keys()],
      employeeOf,
      countsByEmployee: (rows: { _id: string; count: number }[]) => {
        const counts = new Map<string, number>();
        for (const row of rows) counts.set(employeeOf(row._id), (counts.get(employeeOf(row._id)) ?? 0) + row.count);
        return counts;
      },
    };
  }

  private async resolveEmployeeUserFilter(
    organizationId: string,
    filters: { employeeId?: string[]; storeId?: string[] },
  ): Promise<Record<string, unknown>> {
    // An employee's list is the email of every mailbox they handle.
    if (filters.employeeId?.length) return { userId: { $in: (await this.mailboxAttribution(filters.employeeId)).mailboxOwnerIds } };
    if (filters.storeId?.length) {
      const users = await this.usersService.findAll(organizationId);
      const ids = users.filter((u) => u.storeId && filters.storeId!.includes(u.storeId)).map((u) => u._id.toString());
      return { userId: { $in: ids } };
    }
    return {};
  }

  // Paginated superset of listActivity's 200-cap drill-down — the BI Sent/
  // Missed Email pages' full record browser (section 1/2's "full list,
  // filters"). kind:'all' means every relevant received email in range
  // (buildActivityKindMatch's own 'intent' branch with no specific intent).
  async listEmailsFiltered(
    organizationId: string,
    kind: 'sent' | 'missed' | 'replied' | 'all',
    start: Date,
    end: Date,
    filters: { employeeId?: string[]; storeId?: string[]; intent?: string },
    page: number,
    pageSize: number,
  ): Promise<{ items: EmailIntelligenceItemDocument[]; total: number; page: number; pageSize: number }> {
    const userFilter = await this.resolveEmployeeUserFilter(organizationId, filters);
    const internalKind = kind === 'all' ? 'intent' : kind;
    const match = this.buildActivityKindMatch(organizationId, internalKind, start, end, userFilter, filters.intent);
    const sortField = kind === 'sent' ? 'sentAt' : kind === 'replied' ? 'externalReplyDetectedAt' : 'receivedAt';

    const [items, total] = await Promise.all([
      this.itemModel
        .find(match)
        .sort({ [sortField]: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.itemModel.countDocuments(match).exec(),
    ]);
    return { items, total, page, pageSize };
  }

  // Business Intelligence's Employee Productivity (section 3) — Assigned
  // (received in range, regardless of status), Completed (sentAt OR
  // externalReplyDetectedAt in range — handled at all, whether via this
  // app's AI-draft-send flow or answered directly in Outlook), Pending
  // (still-open, within the 24h SLA window, and not already answered
  // externally), Overdue (kind:'missed' — already past the 24h SLA window).
  // Pending and Overdue are computed against the SAME missedCutoff/
  // externalReplyDetectedAt exclusion buildActivityKindMatch uses, so they
  // can never disagree with the Sent/Missed Email pages' own numbers for
  // the same employee/range.
  async getEmailProductivityStats(
    organizationId: string,
    start: Date,
    end: Date,
    filters: { employeeId?: string[]; storeId?: string[] },
  ): Promise<{ userId: string; userName: string; assigned: number; completed: number; pending: number; overdue: number }[]> {
    const roster = await this.resolveEmailRoster(organizationId, filters);
    const attribution = await this.mailboxAttribution(roster.map((u) => u._id.toString()));
    const rosterFilter = { userId: { $in: attribution.mailboxOwnerIds } };
    const missedCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

    // Relevant mail — or mail that was answered, which proves it was (see buildActivityKindMatch).
    const assignedMatch = {
      organizationId,
      ...rosterFilter,
      $or: [
        { intent: { $in: RELEVANT_EMAIL_INTENTS } },
        { intent: { $nin: ['internal', 'spam'] }, sentAt: { $exists: true } },
        { intent: { $nin: ['internal', 'spam'] }, externalReplyDetectedAt: { $exists: true } },
        { intent: { $nin: ['internal', 'spam'] }, threadRespondedAt: { $exists: true } },
      ],
      receivedAt: { $gte: start, $lt: end },
    };
    // The same needs-response definition as buildActivityKindMatch's 'missed'
    // branch, just still inside the 24h window — an item answered anywhere is
    // done, whatever its approval status says.
    const pendingMatch = {
      ...assignedMatch,
      ...needsResponseMatch(),
      receivedAt: { $gte: start, $lt: end, $gt: missedCutoff },
    };
    // "Completed" = handled at all, whether the reply went out through this
    // app (sentAt) or directly in the mailbox owner's real Outlook client
    // (externalReplyDetectedAt) — a genuine either/or, never both on the
    // same item, so no double-count risk.
    const completedMatch = {
      organizationId,
      ...rosterFilter,
      intent: { $nin: ['internal', 'spam'] },
      $or: [
        { sentAt: { $gte: start, $lt: end } },
        { externalReplyDetectedAt: { $gte: start, $lt: end } },
        { threadRespondedAt: { $gte: start, $lt: end } },
      ],
    };
    const overdueMatch = this.buildActivityKindMatch(organizationId, 'missed', start, end, rosterFilter);

    const groupByUser = (match: Record<string, unknown>) =>
      this.itemModel
        .aggregate<{ _id: string; count: number }>([{ $match: match }, { $group: { _id: '$userId', count: { $sum: 1 } } }])
        .exec();

    const [assignedRows, completedRows, pendingRows, overdueRows] = await Promise.all([
      groupByUser(assignedMatch),
      groupByUser(completedMatch),
      groupByUser(pendingMatch),
      groupByUser(overdueMatch),
    ]);

    const toMap = (rows: { _id: string; count: number }[]) => attribution.countsByEmployee(rows);
    const assigned = toMap(assignedRows);
    const completed = toMap(completedRows);
    const pending = toMap(pendingRows);
    const overdue = toMap(overdueRows);

    return roster.map((u) => {
      const uid = u._id.toString();
      return {
        userId: uid,
        userName: u.name,
        assigned: assigned.get(uid) ?? 0,
        completed: completed.get(uid) ?? 0,
        pending: pending.get(uid) ?? 0,
        overdue: overdue.get(uid) ?? 0,
      };
    });
  }

  // Org-scoped (not user-scoped like getOne) — the BI detail modal is opened
  // by a manager/owner/admin viewing any employee's email, not just their own.
  async getOneForOrg(organizationId: string, id: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.itemModel.findOne({ _id: id, organizationId }).exec();
    if (!item) throw new NotFoundException('Email intelligence item not found');
    return item;
  }

  // "Open and read" the actual email — bodyPreview above is Graph's short
  // (~255 char) snippet captured once at ingest, not the real email. Full
  // content is never stored (bigger footprint, and it can go stale/be
  // recalled), so this fetches it live on demand instead. Signed as the
  // MAILBOX OWNER (item.userId), not the caller — same delegation the sync
  // job already uses, since it's that person's Outlook token that can
  // actually read their own mailbox. The controller's RBAC gate (which
  // already decided the caller may see this item's summary) is what makes
  // that safe to do on their behalf.
  async getFullBody(item: EmailIntelligenceItemDocument): Promise<{ contentType: string; content: string }> {
    const token = this.jwt.sign({ sub: item.userId }, { expiresIn: '5m' });
    try {
      const { data } = await firstValueFrom(
        this.http.get<{ contentType: string; content: string }>(
          `${this.pythonAgentUrl}/outlook/message/${item.externalMessageId}/body`,
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      return data;
    } catch (err) {
      const message = (err as { response?: { data?: { detail?: string } }; message?: string }).response?.data?.detail ?? (err as Error).message;
      throw new BadRequestException(`Failed to fetch email body: ${message}`);
    }
  }

  // One filter for list() and counts(), so a tab's badge can never disagree with
  // the rows under it. Combined with $and because the response-state matches
  // carry their own $and/$or.
  private buildListMatch(userId: string, q: ListEmailsQuery): Record<string, unknown> {
    // One row per conversation: its newest customer message (older messages of
    // the same conversation are reachable through the row's thread).
    const clauses: Record<string, unknown>[] = [{ userId }, THREAD_HEAD_MATCH];
    if (q.status) clauses.push({ status: q.status });
    if (q.view) clauses.push(responseStatusMatch(q.view));
    if (q.box) clauses.push(inboxBoxMatch(q.box));
    if (q.action) clauses.push(actionStatusMatch(q.action));
    if (q.overdue) clauses.push(needsResponseMatch(), { slaDueAt: { $lt: new Date() } });
    // Mail the AI has not read yet has no real type ("other" is only a placeholder), so a mail-type
    // filter must not hide it: mail that arrived while the AI was unavailable, and mail brought in
    // from mailbox history that is from someone outside and may be owed a reply.
    if (q.intents?.length) {
      clauses.push({ $or: [{ intent: { $in: q.intents } }, { analysisState: 'pending' }, { 'deterministicInput.skippedLlmCall': true, expectedNextAction: 'company_reply' }] });
    }
    // receivedAt is a real Date field (unlike TimelineEvent.occurredAt's plain
    // string) — `to` must be pushed to the end of that calendar day, otherwise
    // a date-only value (e.g. "2026-08-05" from DateRangeControl) means
    // midnight and silently excludes that entire day's own emails. Explicit 'Z'
    // (UTC) end-of-day — `.setHours()` mutates in the server process's local
    // timezone, which drifts hours off this boundary on any server not in UTC.
    if (q.from || q.to) {
      clauses.push({
        receivedAt: {
          ...(q.from ? { $gte: new Date(q.from) } : {}),
          ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}),
        },
      });
    }
    const search = q.search?.trim().slice(0, SEARCH_MAX_LENGTH);
    if (search) {
      const rx = new RegExp(escapeRegExp(search), 'i');
      clauses.push({ $or: [{ subject: rx }, { fromAddress: rx }, { matchedBusinessName: rx }, { bodyPreview: rx }] });
    }
    return { $and: clauses };
  }

  async list(userId: string, q: ListEmailsQuery = {}): Promise<EmailIntelligenceItemDocument[]> {
    const match = this.buildListMatch(userId, q);
    const limit = Math.min(Math.max(q.limit ?? LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT);
    const skip = Math.max(q.skip ?? 0, 0);
    const sort = q.sort ?? 'newest';

    if (sort === 'urgency') {
      // What needs answering soonest first: urgency (time pressure) over
      // priority (importance), newest breaking ties. Done in Mongo so paging
      // through the queue keeps one consistent order — sorting the fetched page
      // in the browser (the old behavior) reorders differently per page.
      const rows = await this.itemModel
        .aggregate<EmailIntelligenceItem>([
          { $match: match },
          {
            $addFields: {
              _urgencyRank: { $indexOfArray: [SEVERITY_ORDER, '$urgency'] },
              _priorityRank: { $indexOfArray: [SEVERITY_ORDER, '$priority'] },
            },
          },
          { $sort: { _urgencyRank: -1, _priorityRank: -1, receivedAt: -1, _id: -1 } },
          { $skip: skip },
          { $limit: limit },
          { $project: { _urgencyRank: 0, _priorityRank: 0 } },
        ])
        .exec();
      // hydrate() so the derived response-state virtuals come along, as they do
      // for a normal find().
      return rows.map((row) => this.itemModel.hydrate(row) as unknown as EmailIntelligenceItemDocument);
    }

    const direction = sort === 'oldest' ? 1 : -1;
    return this.itemModel.find(match).sort({ receivedAt: direction, _id: direction }).skip(skip).limit(limit).exec();
  }

  // The three tab badges, under the same date/type/search filters as the list.
  async counts(
    userId: string,
    q: Pick<ListEmailsQuery, 'from' | 'to' | 'intents' | 'search'> = {},
  ): Promise<EmailInboxCounts> {
    const views: EmailResponseStatus[] = ['needs_response', 'responded', 'resolved'];
    const [totals, boxTotals, actionTotals, overdue, groups] = await Promise.all([
      Promise.all(views.map((view) => this.itemModel.countDocuments(this.buildListMatch(userId, { ...q, view })).exec())),
      // The boxes replace the mail-type filter: every email is in exactly one of them.
      Promise.all(INBOX_BOXES.map((box) => this.itemModel.countDocuments(this.buildListMatch(userId, { ...q, intents: undefined, box })).exec())),
      Promise.all(EMAIL_ACTION_STATUSES.map((action) => this.itemModel.countDocuments(this.buildListMatch(userId, { ...q, intents: undefined, action })).exec())),
      this.itemModel.countDocuments(this.buildListMatch(userId, { ...q, intents: undefined, overdue: true })).exec(),
      // The finer categories, counted with the very function that labels a row
      // (deriveCategory): rows are grouped by the handful of facts it reads.
      this.itemModel
        .aggregate<{ _id: Record<string, unknown>; count: number }>([
          { $match: this.buildListMatch(userId, q) },
          {
            $group: {
              _id: {
                status: '$status',
                shouldDraft: '$shouldDraft',
                expectedNextAction: '$expectedNextAction',
                aiStatus: '$aiStatus',
                fromRole: '$fromRole',
                // Only the types the rules read; the others would split the groups for nothing.
                intent: { $cond: [{ $in: ['$intent', HUMAN_DECISION_INTENTS] }, '$intent', null] },
                urgent: { $or: [{ $eq: ['$urgency', 'urgent'] }, { $eq: ['$priority', 'urgent'] }] },
                awaits: { $eq: ['$replyAwaitsCustomer', true] },
                removed: { $gt: ['$mailboxRemovedAt', null] },
                // Day the reply went out — enough to tell "waiting" from "follow-up due".
                respondedDay: {
                  $dateToString: { format: '%Y-%m-%dT%H:00:00.000Z', date: { $ifNull: ['$sentAt', { $ifNull: ['$externalReplyDetectedAt', '$threadRespondedAt'] }] } },
                },
              },
              count: { $sum: 1 },
            },
          },
        ])
        .exec(),
    ]);
    const categories = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<EmailCategory, number>;
    for (const group of groups) {
      const g = group._id;
      const respondedAt = typeof g.respondedDay === 'string' ? new Date(g.respondedDay) : undefined;
      const category = deriveCategory({
        status: g.status as string | undefined,
        shouldDraft: g.shouldDraft as boolean | undefined,
        expectedNextAction: (g.expectedNextAction as string | null) ?? undefined,
        aiStatus: (g.aiStatus as string | null) ?? undefined,
        fromRole: (g.fromRole as string | null) ?? undefined,
        intent: (g.intent as string | null) ?? undefined,
        externalReplyDetectedAt: respondedAt,
        urgency: g.urgent ? 'urgent' : undefined,
        replyAwaitsCustomer: g.awaits === true,
        mailboxRemovedAt: g.removed ? new Date(0) : undefined,
      });
      categories[category] += group.count;
    }
    const boxes = Object.fromEntries(INBOX_BOXES.map((box, i) => [box, boxTotals[i]])) as Record<InboxBox, number>;
    const actions = Object.fromEntries(EMAIL_ACTION_STATUSES.map((action, i) => [action, actionTotals[i]])) as Record<EmailActionStatus, number>;
    return { needs_response: totals[0], responded: totals[1], resolved: totals[2], categories, boxes, actions, overdue };
  }

  // The stored messages of one conversation, oldest first — each with its own
  // derived response state — so the detail view can show what was asked and
  // what has been answered. Only messages this mailbox has analysed are here
  // (the full thread lives in Outlook); an item with no conversation id is its
  // own one-message thread.
  async thread(
    userId: string,
    id: string,
  ): Promise<{ conversationId: string | null; messages: EmailIntelligenceItemDocument[] }> {
    const item = await this.getOne(userId, id);
    const filter = item.conversationId ? { userId, conversationId: item.conversationId } : { _id: item._id };
    const messages = await this.itemModel
      .find(filter)
      .sort({ receivedAt: 1, _id: 1 })
      .limit(100)
      .select(
        'subject fromAddress fromName receivedAt bodyPreview isRead intent priority urgency status shouldDraft expectedNextAction aiStatus fromRole draftReply finalDraftReply slaDueAt slaEscalatedAt sendError sentAt externalReplyDetectedAt threadRespondedAt threadHead mailboxRemovedAt replyAwaitsCustomer replyPreview',
      )
      .exec();
    return { conversationId: item.conversationId ?? null, messages };
  }

  async getOne(userId: string, id: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.itemModel.findOne({ _id: id, userId }).exec();
    if (!item) throw new NotFoundException('Email intelligence item not found');
    return item;
  }

  // ---- how the mailbox owner wants replies handled ------------------------------

  async getInboxSettings(userId: string): Promise<EmailInboxSettings> {
    if (!isValidObjectId(userId)) return { ...DEFAULT_INBOX_SETTINGS };
    const user = await this.itemModel.db.collection('users').findOne({ _id: new Types.ObjectId(userId) }, { projection: { 'preferences.emailInbox': 1 } });
    const saved = ((user?.preferences as Record<string, unknown> | undefined)?.emailInbox ?? {}) as Partial<EmailInboxSettings>;
    return {
      autoDraft: typeof saved.autoDraft === 'boolean' ? saved.autoDraft : DEFAULT_INBOX_SETTINGS.autoDraft,
      sendOnApprove: typeof saved.sendOnApprove === 'boolean' ? saved.sendOnApprove : DEFAULT_INBOX_SETTINGS.sendOnApprove,
    };
  }

  async updateInboxSettings(userId: string, patch: Partial<EmailInboxSettings>): Promise<EmailInboxSettings> {
    if (!isValidObjectId(userId)) throw new BadRequestException('Settings can’t be saved for this account.');
    const set: Record<string, boolean> = {};
    if (typeof patch.autoDraft === 'boolean') set['preferences.emailInbox.autoDraft'] = patch.autoDraft;
    if (typeof patch.sendOnApprove === 'boolean') set['preferences.emailInbox.sendOnApprove'] = patch.sendOnApprove;
    if (Object.keys(set).length > 0) await this.itemModel.db.collection('users').updateOne({ _id: new Types.ObjectId(userId) }, { $set: set });
    return this.getInboxSettings(userId);
  }

  // ---- mail waiting for a reply that has no draft yet ------------------------------

  // Waiting on a reply, nothing drafted, and the AI has never read it: imported
  // from mailbox history, or it arrived while the AI was unavailable. Mail the
  // AI did read and chose not to draft for is not in here — asking again would
  // only cost a second call for the same answer.
  private withoutDraftMatch(userId: string, maxAgeDays?: number): Record<string, unknown> {
    return {
      userId,
      status: 'pending',
      ...(maxAgeDays ? { receivedAt: { $gte: new Date(Date.now() - maxAgeDays * 24 * 60 * 60_000) } } : {}),
      $and: [
        ...(needsResponseMatch().$and as Record<string, unknown>[]),
        { $or: [{ draftReply: { $exists: false } }, { draftReply: null }, { draftReply: '' }] },
        { $or: [{ 'deterministicInput.skippedLlmCall': true }, { analysisState: 'pending' }] },
      ],
    };
  }

  /** Newest first: the mail most worth answering is the mail that just came in. */
  listWithoutDraft(userId: string, limit: number, maxAgeDays?: number): Promise<EmailIntelligenceItemDocument[]> {
    return this.itemModel.find(this.withoutDraftMatch(userId, maxAgeDays)).sort({ receivedAt: -1 }).limit(limit).exec();
  }

  countWithoutDraft(userId: string, maxAgeDays?: number): Promise<number> {
    return this.itemModel.countDocuments(this.withoutDraftMatch(userId, maxAgeDays)).exec();
  }

  async draftSummary(userId: string): Promise<EmailDraftSummary> {
    const waiting = needsResponseMatch().$and as Record<string, unknown>[];
    const [total, withDraft, withoutDraft, recentWithoutDraft] = await Promise.all([
      this.itemModel.countDocuments({ userId, $and: waiting }).exec(),
      this.itemModel.countDocuments({ userId, $and: [...waiting, { draftReply: { $exists: true, $nin: [null, ''] } }] }).exec(),
      this.countWithoutDraft(userId),
      this.countWithoutDraft(userId, AUTO_DRAFT_MAX_AGE_DAYS),
    ]);
    return { waiting: total, withDraft, withoutDraft, recentWithoutDraft, autoDraftWindowDays: AUTO_DRAFT_MAX_AGE_DAYS };
  }

  /**
   * Approves the reply and sends it, in one step — what "Approve & send" does. The text is the
   * reply: the AI's draft as it stands, an edited one, or one written by hand for an email the AI
   * drafted nothing for. If the send fails the reply stays approved and unsent, with the reason, so
   * it can simply be sent again; the email stays in "needs a reply" until something really goes out.
   */
  async reply(userId: string, id: string, text: string): Promise<EmailIntelligenceItemDocument> {
    if (!text?.trim()) throw new BadRequestException('Write the reply before sending it.');
    const item = await this.getOne(userId, id);
    if (item.sentAt) throw new BadRequestException('This item has already been sent');
    if (item.externalReplyDetectedAt || item.threadRespondedAt) {
      throw new BadRequestException('This email has already been replied to — sending another reply would duplicate it.');
    }
    await this.approve(userId, id, text);
    return this.send(userId, id);
  }

  async approve(userId: string, id: string, finalDraftReply?: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    const written = finalDraftReply?.trim();
    // A reply written by a person for an email the AI drafted nothing for: they have decided it
    // gets an answer, so it is an email with a reply now — not one approved as "no reply needed".
    if (written && !item.shouldDraft) {
      item.shouldDraft = true;
      item.expectedNextAction = 'company_reply';
    }
    const resolvedFinal = item.shouldDraft ? written || item.draftReply : undefined;
    item.finalDraftReply = resolvedFinal;
    item.wasEdited = !!resolvedFinal && resolvedFinal !== item.draftReply;
    item.status = 'approved';
    item.approvedAt = new Date();
    item.approvedBy = userId;
    await item.save();
    return item;
  }

  // Phase 14d — the explicit, separate action that actually dispatches an
  // approved draft. Never called as a side effect of approve() — the
  // frontend requires its own confirmation step before calling this.
  async send(userId: string, id: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    if (item.status !== 'approved') throw new BadRequestException('Item must be approved before it can be sent');
    if (item.sentAt) throw new BadRequestException('This item has already been sent');
    // Answered some other way since the draft was approved (typed into Outlook,
    // or covered by a later reply in the thread) — sending it now would be a
    // duplicate reply to the customer.
    if (item.externalReplyDetectedAt || item.threadRespondedAt) {
      throw new BadRequestException(
        'This email has already been replied to — sending this draft as well would duplicate the reply.',
      );
    }
    if (!item.finalDraftReply) throw new BadRequestException('No draft text to send');

    // Claim the send before dispatching. Two clicks, two tabs or a retried
    // request all pass the checks above at the same moment; only one of them
    // can win this write, so the customer can never get the same reply twice.
    const claimedAt = new Date();
    const claim = await this.itemModel
      .updateOne(
        {
          _id: item._id,
          userId,
          status: 'approved',
          sentAt: { $exists: false },
          externalReplyDetectedAt: { $exists: false },
          threadRespondedAt: { $exists: false },
          $or: [{ sendingAt: { $exists: false } }, { sendingAt: { $lt: new Date(claimedAt.getTime() - SEND_CLAIM_MS) } }],
        },
        { $set: { sendingAt: claimedAt } },
      )
      .exec();
    if (claim.modifiedCount !== 1) throw new BadRequestException('This reply is already being sent.');
    item.sendingAt = claimedAt;

    const token = this.jwt.sign({ sub: userId }, { expiresIn: '5m' });
    try {
      await firstValueFrom(
        this.http.post(
          `${this.pythonAgentUrl}/outlook/send-reply`,
          { messageId: item.externalMessageId, comment: item.finalDraftReply },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
    } catch (err) {
      const message = (err as { response?: { data?: { detail?: string } }; message?: string }).response?.data?.detail ?? (err as Error).message;
      item.sendError = message;
      item.sendingAt = undefined;
      await item.save();
      throw new BadRequestException(`Failed to send reply: ${message}`);
    }

    item.sentAt = new Date();
    item.sendError = undefined;
    item.sendingAt = undefined;
    item.replyPreview = item.finalDraftReply.slice(0, 240);
    item.replyAwaitsCustomer = replyAwaitsCustomer(item.finalDraftReply);
    await item.save();

    // The reply answers the whole conversation so far, not just the message it
    // was addressed to: resolve the older open messages in the thread now, so
    // they leave the pending views immediately instead of at the next sync.
    // Best-effort — the email is already sent, and the next sync's Sent Items
    // check would find this reply and cover the thread anyway.
    if (item.conversationId) {
      await this.coverThreads(userId, new Map([[item.conversationId, item.sentAt]]), 'app').catch((err) =>
        this.logger.error(`Thread resolution failed for ${item._id.toString()}: ${(err as Error).message}`),
      );
    }

    // Phase 14e — best-effort enrichment on top of an already-completed
    // action, never a transaction: a failure here must not roll back the
    // already-sent email or fail this response. Each internal step also
    // self-catches, this is a final safety net only.
    this.runPostSendActions(item).catch((err) =>
      this.logger.error(`Post-send actions failed for ${item._id.toString()}: ${(err as Error).message}`),
    );

    // Email SLA — the real, gated "first response" timestamp (only ever set
    // after a real successful Graph dispatch, never on approve() alone).
    // Best-effort, same reasoning as the other new call-sites in this file.
    this.emailSla
      .recordFirstResponse(item.organizationId, item._id.toString(), item.sentAt)
      .catch((err) => this.logger.error(`SLA first-response recording failed for ${item._id.toString()}: ${(err as Error).message}`));

    return item;
  }

  // ---- Phase 14e — Post-Send Actions: CRM update, manager notification,
  // follow-up reminder, native draft Quote creation ----

  private async runPostSendActions(item: EmailIntelligenceItemDocument): Promise<void> {
    const salesperson = await this.usersService.findById(item.userId);
    if (!salesperson) return;

    let dealId: string | undefined;
    if (item.resolvedGroupKey) {
      try {
        const touch = await this.customerActivityService.touchBusinessActivity(item.organizationId, item.resolvedGroupKey);
        dealId = touch.dealId;
      } catch (err) {
        this.logger.error(`CRM activity touch failed for ${item._id.toString()}: ${(err as Error).message}`);
      }
    }

    try {
      await this.notifyManagers(item.organizationId, salesperson, item);
    } catch (err) {
      this.logger.error(`Manager notification failed for ${item._id.toString()}: ${(err as Error).message}`);
    }

    try {
      await this.createFollowUpReminder(item);
    } catch (err) {
      this.logger.error(`Follow-up reminder creation failed for ${item._id.toString()}: ${(err as Error).message}`);
    }

    if (item.intent === 'quotation_request') {
      try {
        await this.createDraftQuoteFromItem(item, dealId);
      } catch (err) {
        this.logger.error(`Draft quote creation failed for ${item._id.toString()}: ${(err as Error).message}`);
      }
    }
  }

  // Mirrors finance-documents.service.ts's notifyAndEnqueue() exactly: role
  // filter, Promise.allSettled, fire-and-forget error handling. Falls back
  // to owner/admin when the salesperson's store has no manager — a
  // zero-manager store is a real, confirmed-possible case, not an edge case
  // to ignore. Never notifies the salesperson about their own send (they
  // already got the original review-queue notification).
  private async notifyManagers(organizationId: string, salesperson: UserDocument, item: EmailIntelligenceItemDocument): Promise<void> {
    const users = await this.usersService.findAll(organizationId);
    const salespersonId = salesperson._id.toString();

    let targets = users.filter(
      (u) => u._id.toString() !== salespersonId && u.roles.includes('manager') && u.storeId === salesperson.storeId,
    );
    if (targets.length === 0) {
      targets = users.filter((u) => u._id.toString() !== salespersonId && (u.roles.includes('owner') || u.roles.includes('admin')));
    }

    const businessLabel = item.matchedBusinessName ?? item.fromAddress;
    await Promise.allSettled(
      targets.map((u) =>
        this.notificationsService.create(
          u._id.toString(),
          {
            kind: 'system',
            title: `Reply sent to ${businessLabel}`,
            description: item.subject || '(no subject)',
            source: 'email-intelligence-manager-notify',
          },
          organizationId,
        ),
      ),
    );
  }

  // Dedup fix (audited bug): switched from a blind .create() to an upsert
  // keyed on the same {organizationId, emailIntelligenceItemId, reminderType}
  // unique index the schema now declares — replying more than once to the
  // same email within the reminder window now updates the one existing
  // 'post_reply' reminder instead of stacking a duplicate. Only touches
  // dueDate/title on the (rare) re-trigger; never resurrects a reminder the
  // user already marked done/dismissed back to 'pending'.
  private async createFollowUpReminder(item: EmailIntelligenceItemDocument): Promise<void> {
    const existing = await this.followUpModel.findOne({ organizationId: item.organizationId, emailIntelligenceItemId: item._id.toString(), reminderType: 'post_reply' }).exec();
    if (existing) return;

    await this.followUpModel.create({
      organizationId: item.organizationId,
      userId: item.userId,
      emailIntelligenceItemId: item._id.toString(),
      reminderType: 'post_reply',
      businessName: item.matchedBusinessName,
      title: `Follow up: ${item.subject || '(no subject)'}`,
      dueDate: new Date(Date.now() + FOLLOW_UP_DEFAULT_DAYS * 86_400_000),
      status: 'pending',
    });
  }

  // ---- AI Follow-up Agent (additive) — SLA-breach trigger. Called from
  // backend/src/email-follow-up's scheduler (a thin orchestration module
  // that polls EmailSlaService.listBreached() on the same 5-minute cadence
  // EmailSlaEscalationService's own breach scan already runs on, then calls
  // this method once per breached record — this module never imports that
  // one, keeping the existing one-directional email-intelligence ->
  // email-sla dependency intact). Reuses the exact same
  // EmailFollowUpReminder schema/state-machine and generate/approve/send
  // actions as the existing 'post_reply' reminders above — only the trigger
  // and the draft-generation prompt differ (see
  // draftSlaBreachReply/SLA_BREACH_FOLLOWUP_SYSTEM_PROMPT). ----

  /** Idempotent: the existing {organizationId, emailIntelligenceItemId,
   * reminderType} unique index (declared on the schema for the 'post_reply'
   * dedup fix) guards this trigger too — calling this repeatedly for the
   * same breached email (e.g. the scheduler's next tick before the record
   * is resolved) never creates a second reminder. Best-effort past the
   * initial create: a context-gathering or AI failure leaves the reminder
   * at draftStatus:'failed' rather than throwing — this must never affect
   * SLA tracking, Email Intelligence, or the underlying email itself, and
   * the employee can still reply manually regardless. */
  async createSlaBreachFollowUp(record: { organizationId: string; emailId: string; assignedUserId: string; slaRecordId: string }): Promise<void> {
    if (!(this.config.get<boolean>('emailSla.aiFollowupActionsEnabled') ?? false)) return;

    const sourceItem = await this.itemModel.findOne({ _id: record.emailId, organizationId: record.organizationId }).exec();
    if (!sourceItem) return; // email no longer exists — nothing to follow up on

    let reminder: EmailFollowUpReminderDocument;
    try {
      reminder = await this.followUpModel.create({
        organizationId: record.organizationId,
        userId: record.assignedUserId,
        emailIntelligenceItemId: record.emailId,
        reminderType: 'sla_breach',
        slaRecordId: record.slaRecordId,
        businessName: sourceItem.matchedBusinessName,
        title: `AI follow-up: ${sourceItem.subject || '(no subject)'}`,
        dueDate: new Date(),
        status: 'pending',
        draftStatus: 'generating',
      });
    } catch (err) {
      if ((err as { code?: number }).code === DUPLICATE_KEY_ERROR) return; // already created — idempotent
      this.logger.error(`SLA-breach follow-up creation failed for email ${record.emailId}: ${(err as Error).message}`);
      return;
    }

    await this.draftSlaBreachReply(reminder, sourceItem);
    await reminder.save();

    if (reminder.draftStatus === 'pending_review') {
      await this.notificationsService
        .create(
          record.assignedUserId,
          {
            kind: 'sla_breach',
            title: 'AI follow-up ready',
            description: `${reminder.businessName ?? sourceItem.fromAddress} — ${sourceItem.subject || '(no subject)'}`,
            source: 'email-ai-followup',
            // No 'emailFollowUp' entityType exists (only email/financeDocument/
            // deal/task/outlookAccount/dailyReport) — 'email' pointing at the
            // underlying email is the closest fit and the more useful deep
            // link anyway (opens the actual email, not just the reminder).
            entityType: 'email',
            entityId: sourceItem._id.toString(),
          },
          record.organizationId,
        )
        .catch((err: Error) => this.logger.error(`AI follow-up notification failed for reminder ${reminder._id.toString()}: ${err.message}`));
    }
  }

  // Shared by createSlaBreachFollowUp (first generation) and
  // generateFollowUpDraft's sla_breach branch (Regenerate) — gathers CRM
  // context via the EXISTING CustomerActivityService relationship view
  // (never a new CRM query), then calls the new python-agent route, which
  // itself gathers the Outlook thread + Business Knowledge context using
  // already-existing primitives (see routes/email_intelligence.py's
  // sla_breach_followup_draft). Mutates `reminder` in place; caller saves it.
  private async draftSlaBreachReply(
    reminder: EmailFollowUpReminderDocument,
    sourceItem: EmailIntelligenceItemDocument,
    // Asked for by a person (Regenerate): a wallet with no credits is told to them, not swallowed.
    options: { askedByPerson?: boolean } = {},
  ): Promise<void> {
    let crmContext: string | undefined;
    const businessKey = sourceItem.resolvedGroupKey ?? sourceItem.matchedBusinessKey;
    if (businessKey) {
      try {
        const syntheticCaller = { sub: reminder.userId, email: '', roles: [], organizationId: reminder.organizationId } as JwtPayload;
        const view = await this.customerActivityService.getRelationshipView(syntheticCaller, businessKey);
        crmContext = JSON.stringify(view);
      } catch (err) {
        // Not found in this scope, or any other lookup failure — CRM
        // context is optional enrichment, never a hard requirement.
        this.logger.warn(`CRM context lookup failed for AI follow-up ${reminder._id.toString()}: ${(err as Error).message}`);
      }
    }

    const requestId = randomUUID();
    const reserve = () => this.reservations.reserve(this.reservations.resolveTenantKey(reminder.organizationId, reminder.userId), reminder.userId, requestId, 'email-ai-followup');
    if (options.askedByPerson) await reserve();
    try {
      if (!options.askedByPerson) await reserve();
      const token = this.jwt.sign({ sub: reminder.userId, organizationId: reminder.organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<{ draftReply: string; usedThreadMessages: number; usedCrmContext: boolean; usedBusinessKnowledge: boolean }>(
          `${this.pythonAgentUrl}/email-intelligence/follow-ups/sla-breach-draft`,
          {
            subject: sourceItem.subject,
            bodyPreview: sourceItem.bodyPreview,
            fromAddress: sourceItem.fromAddress,
            conversationId: sourceItem.conversationId,
            priority: sourceItem.priority,
            crmContext,
            requestId,
          },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      await this.reservations.settle(requestId);
      reminder.draftReply = data.draftReply;
      reminder.draftStatus = 'pending_review';
      reminder.draftGeneratedAt = new Date();
      reminder.contextUsed = { thread: data.usedThreadMessages > 0, crm: data.usedCrmContext, businessKnowledge: data.usedBusinessKnowledge };
    } catch (err) {
      await this.reservations.release(requestId);
      reminder.draftStatus = 'failed';
      this.logger.error(`AI follow-up draft generation failed for reminder ${reminder._id.toString()}: ${(err as Error).message}`);
    }
  }

  async dismissFollowUp(userId: string, id: string, reason?: string): Promise<EmailFollowUpReminderDocument> {
    const reminder = await this.followUpModel.findOne({ _id: id, userId }).exec();
    if (!reminder) throw new NotFoundException('Follow-up reminder not found');
    reminder.status = 'dismissed';
    reminder.dismissedAt = new Date();
    reminder.dismissedReason = reason;
    await reminder.save();
    return reminder;
  }

  // Only called for intent === 'quotation_request'. requestedItems comes
  // from analyze_email's own result (python-agent, never invented — see
  // EMAIL_INTENT_TOOL's system prompt) and may be absent; the created Quote
  // is always an honest, unpriced draft shell (quoteAmount: 0) regardless.
  private async createDraftQuoteFromItem(item: EmailIntelligenceItemDocument, dealId?: string): Promise<void> {
    const requestedItems = (item.result as Record<string, unknown> | undefined)?.requestedItems as string | undefined;
    await this.quotesService.createDraftQuote(item.organizationId, {
      dealId,
      businessName: item.matchedBusinessName ?? item.fromAddress,
      contactEmail: item.fromAddress,
      requestedItems: requestedItems ?? undefined,
      createdBy: item.userId,
      // The real Enquiry->Quote Conversion traceability link (Business
      // Intelligence section 4) — see CreateDraftQuoteInput's own comment.
      sourceEmailIntelligenceItemId: item._id.toString(),
    });
  }

  async listFollowUps(userId: string) {
    // A draft that has been "generating" for minutes was interrupted (a restart, a dropped
    // connection). Say so, so it can be asked for again instead of sitting there for ever.
    await this.followUpModel
      .updateMany({ userId, status: 'pending', draftStatus: 'generating', updatedAt: { $lt: new Date(Date.now() - STALE_DRAFT_MS) } }, { $set: { draftStatus: 'failed' } })
      .exec();
    return this.followUpModel.find({ userId, status: 'pending' }).sort({ dueDate: 1 }).exec();
  }

  // Business Intelligence's AI Follow-Up Summary (section 6) — org-wide
  // counterpart to listFollowUps' self-scoped list. Always shown directly on
  // the BI page regardless of AI generation state (see the plan's own note)
  // — AI adds prioritization/narrative on top, never replaces this real list.
  async listFollowUpsForOrg(
    organizationId: string,
    filters: { employeeId?: string[]; storeId?: string[] } = {},
  ): Promise<EmailFollowUpReminderDocument[]> {
    const match: Record<string, unknown> = { organizationId, status: 'pending' };
    if (filters.employeeId?.length) {
      match.userId = { $in: filters.employeeId };
    } else if (filters.storeId?.length) {
      const users = await this.usersService.findAll(organizationId);
      const ids = users.filter((u) => u.storeId && filters.storeId!.includes(u.storeId)).map((u) => u._id.toString());
      match.userId = { $in: ids };
    }
    return this.followUpModel.find(match).sort({ dueDate: 1 }).exec();
  }

  async markFollowUpDone(userId: string, id: string): Promise<EmailFollowUpReminderDocument> {
    const reminder = await this.followUpModel.findOne({ _id: id, userId }).exec();
    if (!reminder) throw new NotFoundException('Follow-up reminder not found');
    reminder.status = 'done';
    reminder.completedAt = new Date();
    reminder.completedVia = 'marked_done';
    await reminder.save();
    return reminder;
  }

  // ---- AI Follow-up action layer (additive) — generate -> human review ->
  // approve -> send, reusing the send() method's exact real Graph-call
  // shape below rather than inventing a second send mechanism. No auto-send:
  // the frontend requires its own explicit approve/send clicks, same
  // human-in-the-loop discipline as approve()/send() above. ----

  /**
   * Writes (or rewrites) the draft for one follow-up because a person asked for it — the "Draft
   * follow-up" / "Generate draft" / "Regenerate" buttons. Always available: someone clicking is the
   * permission. (AI_FOLLOWUP_ACTIONS_ENABLED governs only the drafts written with no click at all —
   * createSlaBreachFollowUp, from the scheduler.) Billed like every other button-triggered AI action:
   * credits are reserved first — no credits is said plainly, before anything changes — then settled
   * on success and released on failure. A failed draft leaves the reminder at 'failed', never throws.
   */
  async generateFollowUpDraft(userId: string, id: string): Promise<EmailFollowUpReminderDocument> {
    const reminder = await this.followUpModel.findOne({ _id: id, userId }).exec();
    if (!reminder) throw new NotFoundException('Follow-up reminder not found');
    if (reminder.sentAt) throw new BadRequestException('This follow-up has already been sent.');

    const sourceItem = await this.itemModel.findOne({ _id: reminder.emailIntelligenceItemId, userId }).exec();
    if (!sourceItem) throw new NotFoundException('Source email for this follow-up no longer exists');

    const before = reminder.draftStatus;

    // SLA-breach reminders need a genuinely different draft (answer the
    // customer's actual message, not a "just checking in" nudge — see
    // draftSlaBreachReply/SLA_BREACH_FOLLOWUP_SYSTEM_PROMPT's own comment)
    // and richer context-gathering (thread/CRM/Business Knowledge). Also
    // doubles as this reminder type's "Regenerate" action — same method,
    // fresh context gathered every call.
    if (reminder.reminderType === 'sla_breach') {
      reminder.draftStatus = 'generating';
      await reminder.save();
      try {
        await this.draftSlaBreachReply(reminder, sourceItem, { askedByPerson: true });
      } catch (err) {
        // No credits: nothing was written, so the reminder goes back to how it was.
        reminder.draftStatus = before;
        await reminder.save();
        throw err;
      }
      await reminder.save();
      return reminder;
    }

    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(reminder.organizationId, userId), userId, requestId, 'email-ai-followup');
    reminder.draftStatus = 'generating';
    await reminder.save();
    try {
      const token = this.jwt.sign({ sub: userId, organizationId: reminder.organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<{ draftReply: string }>(
          `${this.pythonAgentUrl}/business-intelligence/followups/draft`,
          {
            request_id: requestId,
            organizationId: reminder.organizationId,
            businessName: reminder.businessName,
            originalSubject: sourceItem.subject,
            originalBodyPreview: sourceItem.bodyPreview,
            // For a promised follow-up, what we said we'd do is the thing to follow up on.
            ourPreviousReply: reminder.promiseExcerpt ?? sourceItem.finalDraftReply ?? sourceItem.draftReply,
            daysSinceSent: sourceItem.sentAt ? Math.floor((Date.now() - sourceItem.sentAt.getTime()) / 86_400_000) : undefined,
          },
          { headers: { Authorization: `Bearer ${token}` }, timeout: 90_000 },
        ),
      );
      if (!data.draftReply?.trim()) throw new Error('the AI returned an empty draft');
      await this.reservations.settle(requestId);
      reminder.draftReply = data.draftReply;
      reminder.draftStatus = 'pending_review';
      reminder.draftGeneratedAt = new Date();
    } catch (err) {
      await this.reservations.release(requestId);
      reminder.draftStatus = 'failed';
      this.logger.error(`Follow-up draft generation failed for reminder ${id}: ${(err as Error).message}`);
    }
    await reminder.save();
    return reminder;
  }

  async approveFollowUpDraft(userId: string, id: string, finalDraftReply?: string): Promise<EmailFollowUpReminderDocument> {
    const reminder = await this.followUpModel.findOne({ _id: id, userId }).exec();
    if (!reminder) throw new NotFoundException('Follow-up reminder not found');
    if (finalDraftReply?.trim()) reminder.draftReply = finalDraftReply.trim();
    if (!reminder.draftReply) throw new BadRequestException('No draft text to approve');
    reminder.draftStatus = 'approved';
    await reminder.save();
    return reminder;
  }

  // Mirrors send()'s real Graph-dispatch shape line-for-line — same
  // endpoint, same error handling — rather than inventing a second send
  // mechanism (spec's own explicit requirement). Threads as a reply on the
  // *original* email (sourceItem.externalMessageId), since a reminder has
  // no message id of its own.
  async sendFollowUp(userId: string, id: string): Promise<EmailFollowUpReminderDocument> {
    const reminder = await this.followUpModel.findOne({ _id: id, userId }).exec();
    if (!reminder) throw new NotFoundException('Follow-up reminder not found');
    if (reminder.draftStatus !== 'approved') throw new BadRequestException('Draft must be approved before it can be sent');
    if (reminder.sentAt) throw new BadRequestException('This follow-up has already been sent');
    if (!reminder.draftReply) throw new BadRequestException('No draft text to send');

    const sourceItem = await this.itemModel.findOne({ _id: reminder.emailIntelligenceItemId, userId }).exec();
    if (!sourceItem) throw new NotFoundException('Source email for this follow-up no longer exists');

    const token = this.jwt.sign({ sub: userId }, { expiresIn: '5m' });
    try {
      await firstValueFrom(
        this.http.post(
          `${this.pythonAgentUrl}/outlook/send-reply`,
          { messageId: sourceItem.externalMessageId, comment: reminder.draftReply },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
    } catch (err) {
      const message = (err as { response?: { data?: { detail?: string } }; message?: string }).response?.data?.detail ?? (err as Error).message;
      reminder.sendError = message;
      await reminder.save();
      throw new BadRequestException(`Failed to send follow-up: ${message}`);
    }

    reminder.sentAt = new Date();
    reminder.sendError = undefined;
    reminder.draftStatus = 'sent';
    reminder.status = 'done';
    reminder.completedAt = reminder.sentAt;
    reminder.completedVia = 'sent';
    await reminder.save();

    // The real "employee eventually responded" signal for the email that
    // breached SLA — only for the sla_breach trigger; a 'post_reply'
    // reminder's own email was already responded to long ago (that's WHY
    // the reminder exists), so recordFirstResponse would be a no-op there
    // anyway (see its own already-RESPONDED guard), but gating here keeps
    // intent explicit. Never rewrites the fact that a breach happened —
    // isBreached stays exactly what it was calculated as at breach time
    // (see EmailSlaService.recordFirstResponse's own comment).
    if (reminder.reminderType === 'sla_breach') {
      this.emailSla
        .recordFirstResponse(reminder.organizationId, reminder.emailIntelligenceItemId, reminder.sentAt)
        .catch((err: Error) => this.logger.error(`SLA first-response recording failed for AI follow-up ${reminder._id.toString()}: ${err.message}`));
    }

    return reminder;
  }

  /**
   * "I already replied": the person answered this email where HaiVE can't see it
   * (on the phone, from another mailbox) or before HaiVE could read their Sent
   * Items. Recorded as a reply made outside HaiVE — so it counts as answered
   * everywhere (the queues, missed-email figures, Team Performance, response
   * times) — marked as the person's own word, which they can take back.
   */
  async markReplied(userId: string, id: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    if (deriveResponseStatus(item) === 'responded') return item;
    const at = new Date();
    item.externalReplyDetectedAt = at;
    item.replyMatchedVia = MANUAL_REPLY;
    await item.save();
    await this.emailSla.recordFirstResponse(item.organizationId, item._id.toString(), at).catch((err: Error) => this.logger.warn(`SLA first response: ${err.message}`));
    return item;
  }

  /** Takes back markReplied — only a reply the person marked; one HaiVE found or sent stays. */
  async unmarkReplied(userId: string, id: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    if (item.replyMatchedVia !== MANUAL_REPLY) {
      throw new BadRequestException('This reply was sent from HaiVE or found in your Sent Items, so it can’t be undone here.');
    }
    item.set('externalReplyDetectedAt', undefined);
    item.set('replyMatchedVia', undefined);
    await item.save();
    return item;
  }

  async reject(userId: string, id: string, reason?: string): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    if (item.status === 'approved') throw new BadRequestException('Cannot reject an already-approved item');
    item.status = 'rejected';
    item.rejectedAt = new Date();
    item.rejectedBy = userId;
    item.rejectionReason = reason;
    await item.save();
    // Closed without a reply: nobody is late with it any more.
    this.trackResponseTime(item);
    return item;
  }

  /** Emails that stopped needing an answer by themselves (deleted, or recognised as automated) stop their response-time clock. */
  private async stopResponseTimes(match: Record<string, unknown>): Promise<void> {
    for (const item of await this.itemModel.find({ ...match, slaDueAt: { $exists: true } }).exec()) this.trackResponseTime(item);
  }

  /** Starts, or stops, the response-time clock of one email to match whether an answer is owed. Best-effort; does nothing while response times are off. */
  private trackResponseTime(item: EmailIntelligenceItemDocument): void {
    const id = item._id.toString();
    this.emailSla
      .createOrUpdateRecordForItem({
        organizationId: item.organizationId,
        emailId: id,
        assignedUserId: item.userId,
        receivedAt: item.receivedAt,
        priority: item.priority,
        aiStatus: item.aiStatus ?? '',
        replyOwed: deriveResponseStatus(item) === 'needs_response',
      })
      .catch((err) => this.logger.error(`SLA tracking failed for ${id}: ${(err as Error).message}`));
  }

  async regenerate(userId: string, id: string, context: EmailCorrelationContext, extras: IngestExtras = {}): Promise<EmailIntelligenceItemDocument> {
    const item = await this.getOne(userId, id);
    if (item.status === 'approved') throw new BadRequestException('Cannot regenerate an already-approved item');

    const email: TodaysEmail = {
      id: item.externalMessageId,
      subject: item.subject,
      from: item.fromAddress,
      to: item.toAddresses,
      receivedAt: item.receivedAt.toISOString(),
      preview: item.bodyPreview,
      isRead: item.isRead,
      importance: item.importance,
    };
    const { correlation, matchedBusinessSummary } = this.correlate(email, context);

    item.matchConfidence = correlation?.matchConfidence ?? 'none';
    item.matchedBusinessKey = correlation?.matchedBusinessKey;
    item.matchedBusinessName = correlation?.matchedBusinessName;
    item.resolvedGroupKey = correlation?.resolvedGroupKey ?? undefined;
    item.matchedBusinessSummary = matchedBusinessSummary;

    const preFilterMatch = this.preFilter(email);

    // Phase 17, Layer 1 — same deterministic pre-gate as analyzeAndCreate.
    if (this.isOwnAddress(item.fromAddress, item.mailboxEmail, extras.ownAddresses)) {
      item.intent = 'internal';
      item.priority = 'low';
      item.urgency = 'low';
      item.sentiment = 'neutral';
      item.recommendedAction = 'No action needed — this message was sent from your own mailbox.';
      item.shouldDraft = false;
      item.draftReply = undefined;
      item.draftReasoning = undefined;
      item.fromRole = 'internal';
      item.aiStatus = 'no_reply_needed';
      item.expectedNextAction = 'awaiting_customer';
      item.reason = 'This message was sent from your own connected mailbox — no reply needed.';
      item.deterministicInput = { skippedLlmCall: true, reasonForSkip: 'fromAddress matches mailboxEmail' };
      item.result = {};
    } else if (preFilterMatch) {
      // Deterministic pre-filter — applied here too so a manual "regenerate"
      // on an already-stored bounce/auto-reply/marketing message doesn't
      // burn an LLM call either.
      item.intent = 'other';
      item.priority = 'low';
      item.urgency = 'low';
      item.sentiment = 'neutral';
      item.recommendedAction = preFilterMatch.reason;
      item.shouldDraft = false;
      item.draftReply = undefined;
      item.draftReasoning = undefined;
      item.fromRole = 'external_other';
      item.aiStatus = 'no_reply_needed';
      item.expectedNextAction = 'no_action_required';
      item.reason = preFilterMatch.reason;
      item.deterministicInput = { skippedLlmCall: true, reasonForSkip: `deterministic pre-filter: ${preFilterMatch.ruleName}` };
      item.result = {};
    } else {
      const salesperson = await this.usersService.findById(userId);
      const deterministicInput = this.buildAnalysisPayload(email, correlation, matchedBusinessSummary, item.mailboxEmail, salesperson?.name, extras.thread);
      let result: Record<string, unknown>;
      try {
        result = await this.callAnalyze(item.organizationId, userId, deterministicInput);
      } catch (err) {
        if (item.analysisState === 'pending') {
          const reason = analysisFailureReason(err);
          // A live-fetched email said "the AI is reading it": now it says why it couldn't.
          const said = item.reason === AWAITING_AI_REASON ? { reason, recommendedAction: 'Reply to this email. ' + reason } : {};
          await this.itemModel.updateOne({ _id: item._id }, { $inc: { analysisAttempts: 1 }, $set: { analysisError: reason, ...said } }).exec();
        }
        throw err;
      }
      const decision = this.applyPerspectiveValidation(item._id.toString(), email.from, result.intent as string, result);

      item.intent = result.intent as string;
      item.priority = result.priority as string;
      item.urgency = result.urgency as string;
      item.sentiment = result.sentiment as string;
      item.recommendedAction = result.recommendedAction as string;
      item.shouldDraft = decision.shouldDraftFinal;
      item.draftReply = decision.draftReply;
      item.draftReasoning = (result.draftReasoning as string) ?? undefined;
      item.fromRole = decision.fromRole;
      item.aiStatus = decision.aiStatus;
      item.expectedNextAction = decision.expectedNextAction;
      item.reason = decision.reason;
      item.deterministicInput = deterministicInput;
      item.result = result;
    }

    // The AI has read it now (or it turned out never to need the AI).
    item.analysisState = undefined;
    item.analysisError = undefined;
    item.regeneratedCount += 1;
    item.lastRegeneratedAt = new Date();
    if (item.status === 'rejected') item.status = 'pending';
    await item.save();

    // Email SLA — the AI may now say that an answer is owed, or that none is.
    this.trackResponseTime(item);

    return item;
  }

  // ---- Phase 14c — Customer Timeline + Risk Score ----
  //
  // Lives here (not on CustomerActivityService) because it needs both CRM
  // data (via the unchanged, already-verified getRelationshipView/
  // getPersonalRelationshipView, called as a black box) AND this module's
  // own EmailIntelligenceItem history — CrmModule cannot depend on this
  // module without creating a cycle, since this module already depends on
  // CrmModule (one-directional, established in Phase 14b).

  async getCustomerTimeline(caller: JwtPayload, businessKey: string, storeConstraint?: string) {
    const relationship = await this.customerActivityService.getRelationshipView(caller, businessKey, storeConstraint);
    return this.enrichWithTimeline(caller.organizationId, businessKey, relationship);
  }

  // Consultant-only, self-scoped — mirrors getPersonalRelationshipView's
  // own precedent (no owner/admin override to view a specific consultant's feed).
  async getPersonalCustomerTimeline(caller: JwtPayload, businessKey: string) {
    const relationship = await this.customerActivityService.getPersonalRelationshipView(caller, businessKey);
    return this.enrichWithTimeline(caller.organizationId, businessKey, relationship);
  }

  private async enrichWithTimeline(organizationId: string, businessKey: string, relationship: RelationshipView) {
    // Org-wide, not filtered by userId — a customer relationship spans
    // whichever employee's mailbox happened to handle each message, not one
    // person's inbox. Queried on resolvedGroupKey, NOT matchedBusinessKey —
    // see the schema's own comment for why the latter is unreliable as a
    // join key for exact/domain-confidence matches.
    const emailHistory = await this.itemModel
      .find({ organizationId, resolvedGroupKey: businessKey })
      .sort({ receivedAt: -1 })
      .limit(EMAIL_HISTORY_LIMIT)
      .exec();

    const lifetimeValue = relationship.deals.filter((d) => d.dealStatus === 'won').reduce((sum, d) => sum + d.monetaryValue, 0);
    const { score: riskScore, label: riskLabel } = this.computeRiskScore(relationship, emailHistory);
    const timeline = this.buildTimeline(relationship, emailHistory);

    return { ...relationship, emailHistory, lifetimeValue, riskScore, riskLabel, timeline };
  }

  // Cheap deterministic weighted composite — an MVP heuristic to give one
  // at-a-glance number, matching business-dashboard.service.ts's
  // businessHealthScore convention exactly, not a model.
  private computeRiskScore(
    relationship: RiskScoreInput,
    emailHistory: EmailIntelligenceItemDocument[],
  ): { score: number; label: string } {
    let score = 100;

    const activityTimestamps = [
      ...relationship.deals.map((d) => d.createdAt),
      ...relationship.quotes.map((q) => q.createdAt),
      ...emailHistory.map((e) => e.receivedAt),
    ]
      .filter((d): d is Date => !!d)
      .map((d) => new Date(d).getTime());
    const daysSinceActivity = activityTimestamps.length
      ? Math.floor((Date.now() - Math.max(...activityTimestamps)) / 86_400_000)
      : Infinity;

    if (daysSinceActivity > 30) score -= 30;
    else if (daysSinceActivity > 14) score -= 15;

    if (relationship.deals.some((d) => d.dealStatus === 'lost')) score -= 15;

    const recentCutoff = Date.now() - RECENT_SENTIMENT_WINDOW_DAYS * 86_400_000;
    const hasRecentNegativeSentiment = emailHistory.some(
      (e) => new Date(e.receivedAt).getTime() >= recentCutoff && (e.sentiment === 'negative' || e.sentiment === 'frustrated'),
    );
    if (hasRecentNegativeSentiment) score -= 20;

    const hasUnresolvedComplaint = emailHistory.some(
      (e) => (e.intent === 'complaint' || e.intent === 'escalation') && e.status === 'pending',
    );
    if (hasUnresolvedComplaint) score -= 20;

    score = Math.max(0, Math.min(100, score));
    const label = score >= 80 ? 'Healthy' : score >= 50 ? 'Needs Attention' : 'At Risk';
    return { score, label };
  }

  // Business Intelligence's AI Follow-Up Summary (section 6) — "high-priority
  // customers" reuses this same deterministic MVP heuristic (never a second
  // definition of risk), scored across every business in the org at once
  // rather than one at a time like getCustomerTimeline. gatherCorrelationContext
  // already builds every BusinessGroup's real deals/quotes (org-wide, the
  // same computation the scheduled poller uses); email history is fetched
  // once here and grouped by resolvedGroupKey rather than N+1 queried.
  async getHighRiskCustomers(
    organizationId: string,
    limit = 10,
  ): Promise<{ businessKey: string; businessName: string; riskScore: number; riskLabel: string }[]> {
    const context = await this.customerActivityService.gatherCorrelationContext(organizationId);
    const emails = await this.itemModel
      .find({ organizationId, resolvedGroupKey: { $exists: true, $ne: null } })
      .select('resolvedGroupKey receivedAt sentiment intent status')
      .sort({ receivedAt: -1 })
      .limit(5000)
      .exec();

    const emailsByGroup = new Map<string, EmailIntelligenceItemDocument[]>();
    for (const e of emails) {
      if (!e.resolvedGroupKey) continue;
      if (!emailsByGroup.has(e.resolvedGroupKey)) emailsByGroup.set(e.resolvedGroupKey, []);
      emailsByGroup.get(e.resolvedGroupKey)!.push(e);
    }

    const results: { businessKey: string; businessName: string; riskScore: number; riskLabel: string }[] = [];
    for (const [key, group] of context.groups) {
      const emailHistory = emailsByGroup.get(key) ?? [];
      // A group with no real activity at all contributes no signal — never
      // scored, never shown, rather than reporting a fabricated "At Risk"
      // for a business with nothing on record.
      if (group.deals.length === 0 && group.quotes.length === 0 && emailHistory.length === 0) continue;
      const { score, label } = this.computeRiskScore({ deals: group.deals, quotes: group.quotes }, emailHistory);
      results.push({ businessKey: key, businessName: group.businessName, riskScore: score, riskLabel: label });
    }

    return results
      .filter((r) => r.riskLabel !== 'Healthy')
      .sort((a, b) => a.riskScore - b.riskScore)
      .slice(0, limit);
  }

  // Merges deals/quotes (created dates) and email history into one
  // chronological feed, newest first.
  private buildTimeline(relationship: RelationshipView, emailHistory: EmailIntelligenceItemDocument[]) {
    const entries: { type: string; date: string; title: string; description: string }[] = [];

    for (const d of relationship.deals) {
      if (!d.createdAt) continue;
      entries.push({
        type: 'deal_created',
        date: new Date(d.createdAt).toISOString(),
        title: `Deal created: ${d.name}`,
        description: `${d.dealStatus} · ${d.monetaryValue}`,
      });
    }
    for (const q of relationship.quotes) {
      if (!q.createdAt) continue;
      entries.push({
        type: 'quote_created',
        date: new Date(q.createdAt).toISOString(),
        title: q.quoteNumber ? `Quote #${q.quoteNumber} created` : 'Quote created',
        description: `${q.quoteStatus} · ${q.quoteAmount} ${q.currency}`,
      });
    }
    for (const e of emailHistory) {
      entries.push({
        type: 'email',
        date: e.receivedAt.toISOString(),
        title: e.subject || '(no subject)',
        description: `${e.intent} · ${e.sentiment}`,
      });
    }

    return entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }
}
