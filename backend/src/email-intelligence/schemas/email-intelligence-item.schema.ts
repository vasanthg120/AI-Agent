import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import {
  deriveActionStatus,
  deriveCategory,
  deriveRespondedInfo,
  deriveResponseStatus,
  EmailActionStatus,
  EmailCategory,
  EmailRespondedVia,
  EmailResponseStatus,
  isOverdue,
} from '../email-response-state';
import { inboxBoxOf } from '../email-inbox-boxes';

export type EmailIntelligenceItemDocument = EmailIntelligenceItem & Document<Types.ObjectId>;

@Schema({ _id: false })
export class MatchedQuoteSummary {
  @Prop() quoteNumber?: string;
  @Prop() quoteName?: string;
  @Prop({ required: true }) quoteAmount: number;
  @Prop({ required: true }) currency: string;
  @Prop({ required: true }) quoteStatus: string;
}
const MatchedQuoteSummarySchema = SchemaFactory.createForClass(MatchedQuoteSummary);

@Schema({ _id: false })
export class MatchedBusinessSummary {
  @Prop({ default: 0 }) openDealCount: number;
  @Prop({ default: 0 }) wonDealCount: number;
  // Never a cost/margin/discount field — Phase 14b explicitly defers
  // quotation pricing intelligence (no real cost/margin data exists yet).
  @Prop({ type: [MatchedQuoteSummarySchema], default: [] }) previousQuotes: MatchedQuoteSummary[];
}
const MatchedBusinessSummarySchema = SchemaFactory.createForClass(MatchedBusinessSummary);

// Phase 14b — one row per analyzed inbound email, scoped to the mailbox
// owner (userId) alone; there is no org-wide oversight view in this pass
// (see plan notes). organizationId/createdAt index below is unused by any
// endpoint today but costs nothing to add now for a future oversight view.
@Schema({ timestamps: true, collection: 'email_intelligence_items' })
export class EmailIntelligenceItem {
  @Prop({ required: true, index: true })
  organizationId: string;

  // Mailbox owner / assigned salesperson — the self-scope key every read/
  // write in this feature filters on.
  @Prop({ required: true, index: true })
  userId: string;

  @Prop({ required: true })
  mailboxEmail: string;

  // ---- raw message, captured once at ingest — regenerate reuses these,
  // never re-fetches from Graph ----
  @Prop({ required: true })
  externalMessageId: string;

  // Graph's thread id — absent on items ingested before this field existed.
  // Used only to cross-reference against Sent Items during sync (see
  // externalReplyDetectedAt below); never displayed.
  @Prop({ index: true })
  conversationId?: string;

  // The message's own RFC Message-ID. Unlike externalMessageId (Outlook's id,
  // which changes when a message is moved to another folder) it never changes,
  // so it is what recognises a moved message as one already stored, and what a
  // reply's In-Reply-To / References headers point at.
  @Prop()
  internetMessageId?: string;

  // The Message-IDs this message replies to / refers back to.
  @Prop()
  inReplyTo?: string;

  @Prop({ type: [String], default: undefined })
  references?: string[];

  @Prop({ required: true, index: true })
  receivedAt: Date;

  @Prop({ default: '' })
  subject: string;

  @Prop({ required: true })
  fromAddress: string;

  // The sender's display name as Outlook shows it.
  @Prop()
  fromName?: string;

  @Prop({ type: [String], default: [] })
  toAddresses: string[];

  @Prop({ type: [String], default: undefined })
  ccAddresses?: string[];

  // Where a reply goes when not to the sender: the Reply-To a website enquiry
  // form puts the customer in. Captured by the sync (and filled in for waiting
  // mail by the mailbox check); the send itself reads it from Outlook.
  @Prop({ type: [String], default: undefined })
  replyToAddresses?: string[];

  @Prop({ default: '' })
  bodyPreview: string;

  @Prop({ default: false })
  isRead: boolean;

  @Prop({ default: 'normal' })
  importance: string;

  // ---- CRM correlation ----
  @Prop({ enum: ['exact', 'domain', 'fuzzy', 'none'], default: 'none' })
  matchConfidence: 'exact' | 'domain' | 'fuzzy' | 'none';

  // Raw matched email/domain string for 'exact'/'domain' tiers, or the real
  // group key for 'fuzzy' — see EmailMatch's own doc comment. NOT reliable
  // as a join key back to a BusinessGroup for exact/domain matches — use
  // resolvedGroupKey below for that (Phase 14c's Customer Timeline).
  @Prop()
  matchedBusinessKey?: string;

  @Prop()
  matchedBusinessName?: string;

  // Always a real, resolvable BusinessGroup.key when one exists, regardless
  // of confidence tier — the correct field to query on when joining email
  // history back to a specific business (see customer-grouping.util.ts's
  // EmailMatch.resolvedGroupKey and Phase 14c's Customer Timeline).
  @Prop({ index: true })
  resolvedGroupKey?: string;

  @Prop({ type: MatchedBusinessSummarySchema })
  matchedBusinessSummary?: MatchedBusinessSummary;

  // ---- AI classification — real Mongoose enums, a genuinely fixed/
  // structural vocabulary (drives the queue's filter tabs), same reasoning
  // as FinanceDocument.paymentStatus. ----
  @Prop({
    required: true,
    index: true,
    enum: [
      'new_enquiry', 'existing_customer', 'quotation_request', 'price_negotiation', 'complaint',
      'technical_support', 'payment', 'purchase_order', 'vendor', 'refund', 'meeting_request',
      'escalation', 'internal', 'spam', 'other',
    ],
  })
  intent: string;

  @Prop({ required: true, enum: ['low', 'medium', 'high', 'urgent'] })
  priority: string;

  @Prop({ required: true, enum: ['low', 'medium', 'high', 'urgent'] })
  urgency: string;

  @Prop({ required: true, enum: ['positive', 'neutral', 'negative', 'frustrated'] })
  sentiment: string;

  @Prop({ required: true })
  recommendedAction: string;

  @Prop({ required: true })
  shouldDraft: boolean;

  @Prop()
  draftReply?: string;

  @Prop()
  draftReasoning?: string;

  // ---- Phase 17 — perspective-correctness fields, all computed by
  // EmailIntelligenceService (deterministic, not raw LLM output — see
  // deriveFromRole/the Layer 1+2 gates in the service). Existing pre-Phase-17
  // documents simply lack these; frontend renders a neutral fallback. ----
  @Prop({ enum: ['internal', 'customer', 'vendor', 'external_other'] })
  fromRole?: 'internal' | 'customer' | 'vendor' | 'external_other';

  @Prop({ enum: ['company_reply', 'awaiting_customer', 'no_action_required'] })
  expectedNextAction?: 'company_reply' | 'awaiting_customer' | 'no_action_required';

  @Prop({ enum: ['draft_ready', 'no_reply_needed', 'awaiting_customer_response', 'validation_failed'] })
  aiStatus?: 'draft_ready' | 'no_reply_needed' | 'awaiting_customer_response' | 'validation_failed';

  // Human-readable explanation of aiStatus/expectedNextAction — either the
  // deterministic Layer 1/Layer 2 sentence, or draftReasoning/recommendedAction
  // for the normal case.
  @Prop()
  reason?: string;

  // ---- approval-queue lifecycle — approved is terminal, no "un-approve"
  // path. Sending (Phase 14d) is a separate, explicit action layered on top
  // of an already-approved item — see sentAt/sendError below — not a status
  // value of its own, since "approved but not yet sent" and "approved and
  // sent" both need reject/regenerate to stay blocked identically. ----
  @Prop({ enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true })
  status: 'pending' | 'approved' | 'rejected';

  @Prop()
  finalDraftReply?: string;

  @Prop({ default: false })
  wasEdited: boolean;

  @Prop()
  approvedAt?: Date;

  @Prop()
  approvedBy?: string;

  // ---- Phase 14d — real sending, layered on top of an approved item ----
  // Set only on a real, successful Microsoft Graph reply dispatch. Absence
  // (with status === 'approved') means "approved but not yet sent" — the
  // Send action is still available. A one-way flag — there is no un-send.
  @Prop()
  sentAt?: Date;

  // Set on a failed send attempt (e.g. insufficient scope on a
  // not-yet-reconnected account, or a stale message id) so the failure is
  // visible and the item stays retryable rather than stuck silently.
  // Cleared on the next successful send.
  @Prop()
  sendError?: string;

  // Set when EmailIntelligenceSyncService's external-reply detection finds
  // an outbound message in the same Outlook conversation thread, sent after
  // receivedAt, that did NOT go through this app's own approve/send flow
  // (status stays 'pending' — sentAt is only ever set by a real send() call
  // above). Represents a reply sent directly in the mailbox owner's real
  // Outlook client. Without this, an email a salesperson genuinely already
  // answered — just not through this app — eventually gets misclassified as
  // "missed" once it crosses the 24h cutoff, which was the original bug
  // report this field fixes. Distinct from sentAt so "AI-assisted send" vs
  // "handled directly in Outlook" both stay visible to reporting, while
  // buildActivityKindMatch's 'missed' definition excludes either.
  @Prop()
  externalReplyDetectedAt?: Date;

  // Set when a LATER reply in the same conversation answered this message — an
  // older message in a thread the user has since replied to (through this app's
  // Send, immediately; see EmailIntelligenceService.coverThread). The reply
  // answers everything received before it was sent, so those messages must not
  // linger as pending or resurface as "missed"; a message that arrives AFTER
  // the reply is a new question and is evaluated on its own. Distinct from
  // sentAt (this message's own draft was sent) and externalReplyDetectedAt (a
  // reply found in Outlook's Sent Items), so reporting can still tell "I
  // answered this" from "a later reply in the thread covered it". One-way,
  // like the other two: nothing ever clears it.
  @Prop()
  threadRespondedAt?: Date;

  // ---- conversation state, maintained by EmailConversationService ----
  // False on an older message of a conversation in which the customer has
  // since written again. A conversation is one row — its newest customer
  // message — so three emails from one customer are one thing to answer, not
  // three. Absent / true: this message represents its conversation.
  @Prop()
  threadHead?: boolean;

  // How many customer messages the conversation holds (kept on its newest one).
  @Prop()
  threadMessageCount?: number;

  // How the answering message was recognised ('reference' | 'conversation' |
  // 'recipient_subject', see email-thread.util.ts), and which sent message it was.
  @Prop()
  replyMatchedVia?: string;

  @Prop()
  replyMessageId?: string;

  // The opening words of what we last wrote back, and whether that asked the
  // customer for something (so the conversation is now waiting on them).
  @Prop()
  replyPreview?: string;

  @Prop()
  replyAwaitsCustomer?: boolean;

  // Set when the message was deleted in Outlook or is no longer in the
  // mailbox: nobody is going to answer an email they deleted, so it stops
  // counting as waiting. 'deleted' = in Deleted Items / Junk, 'gone' = removed.
  @Prop()
  mailboxRemovedAt?: Date;

  @Prop({ enum: ['deleted', 'gone'] })
  mailboxState?: 'deleted' | 'gone';

  @Prop()
  mailboxCheckedAt?: Date;

  // 'pending': stored and tracked, but the AI has not read it yet (no credits,
  // or the AI was unavailable) — retried on later syncs. Absent on items the AI
  // analysed or that never needed it.
  @Prop({ enum: ['pending', 'failed'] })
  analysisState?: 'pending' | 'failed';

  @Prop({ default: 0 })
  analysisAttempts: number;

  @Prop()
  analysisError?: string;

  // A send in flight. Claimed atomically before the reply is dispatched so a
  // double click or a retry can never send the same reply twice.
  @Prop()
  sendingAt?: Date;

  @Prop()
  rejectedAt?: Date;

  @Prop()
  rejectedBy?: string;

  @Prop()
  rejectionReason?: string;

  // Kept by email-sla (the owner of response times) so the inbox can show and
  // filter on them: when an answer is due, and when a missed one was escalated.
  @Prop()
  slaDueAt?: Date;

  @Prop()
  slaEscalatedAt?: Date;

  @Prop({ default: 0 })
  regeneratedCount: number;

  @Prop()
  lastRegeneratedAt?: Date;

  // ---- LLM audit trail — same convention as CustomerActivitySummary's
  // deterministicInput/result pair. ----
  @Prop({ type: Object, required: true })
  deterministicInput: Record<string, unknown>;

  @Prop({ type: Object, required: true })
  result: Record<string, unknown>;

  createdAt: Date;
  updatedAt: Date;

  // Backend-derived, never stored (see email-response-state.ts) — present on
  // every serialized item so no client has to guess "answered?" from status.
  responseStatus: EmailResponseStatus;
  respondedAt?: Date;
  respondedVia?: EmailRespondedVia;
  category: EmailCategory;
  /** What has to happen next and who does it, apart from whether a draft exists (see deriveActionStatus). */
  actionStatus: EmailActionStatus;
  /** Unanswered past its response time. */
  overdue: boolean;
  /** False for mail the AI has not read: brought in from mailbox history, or it arrived while the AI was unavailable. */
  aiRead: boolean;
}

export const EmailIntelligenceItemSchema = SchemaFactory.createForClass(EmailIntelligenceItem);

EmailIntelligenceItemSchema.virtual('responseStatus').get(function (this: EmailIntelligenceItemDocument) {
  return deriveResponseStatus(this);
});
EmailIntelligenceItemSchema.virtual('respondedAt').get(function (this: EmailIntelligenceItemDocument) {
  return deriveRespondedInfo(this).respondedAt;
});
EmailIntelligenceItemSchema.virtual('respondedVia').get(function (this: EmailIntelligenceItemDocument) {
  return deriveRespondedInfo(this).respondedVia;
});
// Which inbox box it is in (email-inbox-boxes.ts) — so the page can move a row the moment it changes.
EmailIntelligenceItemSchema.virtual('inboxBox').get(function (this: EmailIntelligenceItemDocument) {
  return inboxBoxOf(this);
});
EmailIntelligenceItemSchema.virtual('category').get(function (this: EmailIntelligenceItemDocument) {
  return deriveCategory(this);
});
EmailIntelligenceItemSchema.virtual('actionStatus').get(function (this: EmailIntelligenceItemDocument) {
  return deriveActionStatus(this);
});
EmailIntelligenceItemSchema.virtual('overdue').get(function (this: EmailIntelligenceItemDocument) {
  return isOverdue(this);
});
EmailIntelligenceItemSchema.virtual('aiRead').get(function (this: EmailIntelligenceItemDocument) {
  return this.analysisState !== 'pending' && (this.deterministicInput as { skippedLlmCall?: boolean } | undefined)?.skippedLlmCall !== true;
});
// Virtuals are opt-in for JSON; without this the derived fields would exist on
// the document but never reach a response. `id` (mongoose's default string
// alias of _id) is dropped so payloads don't grow a duplicate.
EmailIntelligenceItemSchema.set('toJSON', {
  virtuals: true,
  transform: (_doc, ret) => {
    delete (ret as { id?: unknown }).id;
    return ret;
  },
});
// The entire dedup mechanism for the scheduled poller — no separate
// watermark/cursor collection needed (see poller service's own comment).
EmailIntelligenceItemSchema.index({ userId: 1, externalMessageId: 1 }, { unique: true });
EmailIntelligenceItemSchema.index({ userId: 1, status: 1, receivedAt: -1 });
EmailIntelligenceItemSchema.index({ organizationId: 1, createdAt: -1 });
// A whole business's mail by arrival: what is waiting for a reply across its mailboxes, and the dashboard's period counts.
EmailIntelligenceItemSchema.index({ organizationId: 1, receivedAt: -1 });
// External-reply detection's own lookup — every still-pending item with a
// captured thread id, for one user, each sync run.
EmailIntelligenceItemSchema.index({ userId: 1, status: 1, conversationId: 1 });
// Thread lookups — coverThread (a reply answers every earlier message in its
// conversation) and the detail view's conversation timeline.
EmailIntelligenceItemSchema.index({ userId: 1, conversationId: 1, receivedAt: 1 });
// One stored row per real message per mailbox, even when Outlook has re-issued
// its id (a move between folders) or two syncs race: the Message-ID decides.
EmailIntelligenceItemSchema.index(
  { userId: 1, internetMessageId: 1 },
  { unique: true, partialFilterExpression: { internetMessageId: { $type: 'string' } } },
);
// The inbox list: one mailbox's conversations, newest first.
EmailIntelligenceItemSchema.index({ userId: 1, threadHead: 1, receivedAt: -1 });
