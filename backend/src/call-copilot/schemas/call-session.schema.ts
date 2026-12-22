import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type CallSessionDocument = CallSession & Document<Types.ObjectId>;

@Schema({ _id: false })
export class CallTranscriptSegment {
  @Prop({ required: true })
  sequence: number;

  // NOT required, unlike every other `text` field in this schema — an empty
  // string is a legitimate value here (a silent segment, or one Sarvam
  // failed to transcribe; see call-copilot.service.ts's appendAudioSegment),
  // not an error state. Mongoose's required validator rejects '' the same
  // as missing/null for a String path (the exact bug already hit once for
  // ChatMessage.content — see conversation.schema.ts), which turned every
  // quiet moment of a call into a save failure that cascaded: the failed
  // save left the invalid segment sitting in the in-memory document, so the
  // NEXT segment's save failed too, compounding until call:end's own save
  // failed the same way, leaving the session stuck 'active' with its credit
  // reservation never settled. Unlike ChatMessage.content, this can't be
  // fixed by substituting a placeholder string instead — that would pollute
  // both the analysis transcript window (`.filter(Boolean)` no longer drops
  // it) and the live transcript shown to the user.
  @Prop({ default: '' })
  text: string;

  // GridFS file id (bucket: call_recordings) for this segment's raw audio —
  // each segment is its own independently-valid WebM/Opus file (see
  // call-copilot.gateway.ts's comment on why segments are stop/restart
  // MediaRecorder instances, not a single continuous timeslice stream), so
  // no concatenation step is needed to play any segment back on its own.
  @Prop({ required: true })
  audioFileId: string;

  @Prop({ default: () => new Date() })
  recordedAt: Date;

  // A live part's words: 'pending' while the audio is saved but not transcribed yet, 'failed' when that
  // didn't work (tried again when the part is re-sent and as the call ends). Absent on uploads and older calls.
  @Prop({ enum: ['pending', 'done', 'failed'] })
  transcription?: 'pending' | 'done' | 'failed';

  // Its words have been through a live analysis (so a late part is still picked up, whatever its number).
  @Prop()
  analyzed?: boolean;

  // Diarization label ("0"/"1", per Sarvam's batch STT speaker_id) — only
  // ever set for an uploaded recording processed with diarization; always
  // undefined for a live call (single-mic capture has no speaker channel to
  // separate) and for an upload where diarization wasn't available.
  @Prop()
  speaker?: string;

  // When this turn starts and ends, in seconds into the recording — Sarvam's
  // batch transcription gives them for an uploaded or phone recording. A live
  // call has none (its timing comes from recordedAt; see call-intelligence.ts).
  @Prop()
  startSeconds?: number;

  @Prop()
  endSeconds?: number;
}

@Schema({ _id: false })
export class CallEvent {
  @Prop({
    required: true,
    enum: [
      'intent', 'requirement', 'objection', 'pain_point', 'competitor',
      'budget', 'timeline', 'buying_signal', 'commitment',
    ],
  })
  type: string;

  @Prop({ required: true })
  text: string;

  @Prop({ default: () => new Date() })
  detectedAt: Date;
}

@Schema({ _id: false })
export class CallRecommendation {
  @Prop({ required: true, enum: ['say', 'ask', 'handle_objection', 'next_action'] })
  type: string;

  @Prop({ required: true })
  text: string;

  @Prop({ default: () => new Date() })
  createdAt: Date;
}

// AI Sales Coach — one row per graded category (see call_copilot_analysis.py's
// COACHING_TOOL, which mirrors this exact enum). Six categories, consolidated
// from the feature's original 12-area evaluation list so the score breakdown
// stays scannable rather than an overloaded metrics dump.
@Schema({ _id: false })
export class CallCategoryScore {
  @Prop({
    required: true,
    // The first six: the earlier AI Coach (calls reviewed before Call Intelligence).
    // Then Call Intelligence's nine weighted categories (app/agent/call_intelligence.py).
    enum: [
      'opening_rapport', 'discovery_listening', 'value_communication',
      'objection_handling', 'engagement_confidence', 'closing_followup',
      'discovery', 'listening', 'product_knowledge', 'communication',
      'value_proposition', 'trust_building', 'opportunity', 'closure',
    ],
  })
  category: string;

  @Prop({ required: true })
  score: number;

  @Prop({ required: true })
  rationale: string;
}

// The coach's spoken narration rewritten in a specific language, cached so
// replaying (or re-selecting) a language never re-runs the LLM — see
// CallCopilotService.getCoachNarration. English is never stored here (it is
// built from the report each time). `narrationKey` identifies the English it
// was written from (coach-narration.ts narrationKey): a different report or
// narration wording gets a new key, and an entry without one (the earlier short
// script) is never reused.
@Schema({ _id: false })
export class CallVoiceScript {
  @Prop({ required: true })
  languageCode: string;

  @Prop({ required: true })
  script: string;

  @Prop()
  narrationKey?: string;

  @Prop({ type: [Object], default: undefined })
  sections?: { id: string; title: string; text: string }[];
}

// A coaching-selected highlight from the call — distinct from CallEvent above
// (which is the raw, real-time detection signal): a moment is the coaching
// layer's curated, annotated subset of those signals (plus ones only visible
// in hindsight), each with a recommendation. `occurredAt` is populated
// server-side (CallCopilotService.generateCoaching) by matching the LLM's
// `relatedEventText` back against this session's own events[] — undefined
// when a moment isn't tied to one specific detected instant.
@Schema({ _id: false })
export class CallKeyMoment {
  @Prop({ required: true, enum: ['great_moment', 'missed_opportunity', 'buying_signal', 'risk_signal'] })
  momentType: string;

  @Prop({ required: true })
  text: string;

  @Prop({ default: '' })
  recommendation: string;

  @Prop()
  occurredAt?: Date;
}

@Schema({ _id: false })
export class CallFollowUpAction {
  @Prop({ required: true })
  text: string;

  @Prop({ required: true, enum: ['high', 'medium', 'low'] })
  priority: string;

  // Optional, NOT required — added after this schema shipped, so existing
  // ended sessions' stored follow-up actions have no owner field at all.
  // Marking it required would fail Mongoose validation the next time one of
  // those old documents gets re-saved (e.g. a future unrelated field update
  // on the same session), the exact class of bug already hit once for
  // CallTranscriptSegment.text above. The frontend defaults a missing value
  // to 'salesperson' for display.
  @Prop({ enum: ['salesperson', 'customer'] })
  owner?: string;
}

// One row per Record session. Mirrors credit-reservation.schema.ts's
// pending/settled/released-style lifecycle convention (see that schema's own
// comment) — here as active/ended/error, since a call session's "unit of
// work" is the whole call, not a single request.
@Schema({ timestamps: true, collection: 'call_sessions' })
export class CallSession {
  @Prop({ required: true, index: true })
  organizationId: string;

  @Prop({ required: true, index: true })
  userId: string;

  // Optional CRM linkage (confirmed: linkage is recommended, not required —
  // an unlinked call still works with thinner context). Deal is the primary
  // link since Deal already carries contactId/accountId; contactId is kept
  // as a fallback for a call about a contact with no deal yet.
  @Prop()
  dealId?: string;

  @Prop()
  contactId?: string;

  // 'processing' is new — an uploaded recording's session sits here while
  // the background transcribe/analyze/summarize pipeline runs (see
  // call-copilot-upload.service.ts), before landing on 'ended'/'error' the
  // same as a live call. A live call never enters 'processing' — it goes
  // straight from 'active' to 'ended'/'error'.
  @Prop({ required: true, enum: ['active', 'processing', 'ended', 'error'], default: 'active', index: true })
  status: 'active' | 'processing' | 'ended' | 'error';

  // Distinguishes a live-recorded call from an uploaded pre-recorded one —
  // drives the Library page's Live/Uploaded badge and which playback
  // granularity applies (per-segment clips vs. one call-level file).
  @Prop({ required: true, enum: ['live', 'upload'], default: 'live' })
  source: 'live' | 'upload';

  // GridFS id (bucket: call_recordings) of the untouched originally-uploaded
  // file — only set for source:'upload'. Distinct from transcript[].audioFileId:
  // an uploaded call's segments all point back at THIS one file (there's no
  // per-turn clip, since the whole file went to Sarvam's batch API in one
  // shot), unlike a live call where every segment has its own GridFS file.
  @Prop()
  originalRecordingFileId?: string;

  // A live call's parts joined into ONE continuous recording (GridFS, call_recordings) —
  // built when the call ends or first played, rebuilt if parts were added since (see
  // CallRecordingService). segmentStartsMs: where each transcript segment's audio starts
  // in it, by sequence. Absent for uploads (their original file is already one recording).
  @Prop({ type: Object })
  fullRecording?: { fileId: string; durationMs: number; partCount: number; segmentStartsMs: Record<string, number>; builtAt: Date };

  @Prop()
  originalFilename?: string;

  // The language the recording was transcribed in (short code, e.g. 'en') —
  // kept so a failed recording can be processed again in the same language.
  // Absent on sessions created before 2026-11-11.
  @Prop()
  languageCode?: string;

  // Fetched once at call start (business_search_tool.run() — CRM + shared
  // documents + business knowledge + Mem0), never re-fetched mid-call.
  @Prop()
  contextBlob?: string;

  // Which records that context was read from (by id), and how many of each it found.
  @Prop({ type: Object })
  contextRefs?: Record<string, string | number | undefined>;

  // The picked customer couldn't be used (deleted, or not this business's): the call was analysed without one.
  @Prop()
  contextError?: string;

  // When the last live audio part arrived (or the call started): how a dropped call is told from a live one.
  @Prop()
  lastPartAt?: Date;

  // Someone is ending this call now. Claimed atomically, so it is summarised and charged once.
  @Prop()
  finalizingAt?: Date;

  // Parts the browser recorded that never arrived (a connection that didn't come back): the transcript has gaps there.
  @Prop({ type: [Number], default: undefined })
  missingParts?: number[];

  // The end-of-call summary couldn't be written (it can be run again).
  @Prop()
  summaryError?: string;

  @Prop({ type: [CallTranscriptSegment], default: [] })
  transcript: CallTranscriptSegment[];

  // The `sequence` of the last transcript segment already included in a
  // successful (non-skipped) analysis call — segments after this are "new"
  // for the next analysis cycle's word-count gate (see
  // call-copilot.service.ts's maybeAnalyze). Stays put across a skipped
  // cycle so new text keeps accumulating toward the threshold instead of
  // being silently dropped.
  @Prop({ default: 0 })
  lastAnalyzedSequence: number;

  @Prop({ type: [CallEvent], default: [] })
  events: CallEvent[];

  @Prop({ type: [CallRecommendation], default: [] })
  recommendations: CallRecommendation[];

  @Prop()
  sentiment?: string;

  // Legacy single-paragraph summary — kept for backward compatibility with
  // every session ended before the structured summary shipped (see headline/
  // outcome/summaryPoints below). New sessions leave this empty and use the
  // structured fields instead; CallSummaryModal falls back to rendering this
  // when summaryPoints is empty, so old sessions keep displaying correctly.
  @Prop()
  summary?: string;

  @Prop()
  headline?: string;

  @Prop({ enum: ['moving_forward', 'needs_follow_up', 'objection_raised', 'no_decision', 'lost', 'not_applicable'] })
  outcome?: string;

  @Prop({ type: [String], default: [] })
  summaryPoints: string[];

  @Prop({ type: [String], default: [] })
  customerNeeds: string[];

  @Prop({ type: [String], default: [] })
  concernsRaised: string[];

  @Prop({ type: [String], default: [] })
  keyTakeaways: string[];

  @Prop({ type: [CallFollowUpAction], default: [] })
  followUpActions: CallFollowUpAction[];

  // AI Sales Coach — generated by CallCopilotService.generateCoaching(),
  // best-effort and fire-and-forget right after the summary above (both live
  // and uploaded calls), or on demand via POST sessions/:id/coach for a call
  // that ended before this feature existed. All optional/defaulted so every
  // pre-existing session stays valid with no migration — a session with none
  // of these set simply hasn't been coached yet.
  @Prop({ type: [CallCategoryScore], default: [] })
  categoryScores: CallCategoryScore[];

  // Out of 10, which every list, filter and average reads. Call Intelligence:
  // the score out of 100 ÷ 10 (0 = too little conversation to judge); before
  // it, the mean of the six categories. Never asked from the model directly.
  @Prop()
  overallScore?: number;

  // Call Intelligence (app/agent/call_intelligence.py): the whole report —
  // understanding, analysis, nine weighted categories with checked quotes,
  // missed opportunities, coaching, next actions and the quality review. Absent
  // on calls reviewed before it, which keep the fields below only.
  @Prop({ type: Object })
  evaluation?: Record<string, unknown>;

  // The weighted score out of 100 (null when not assessable) and its band.
  @Prop()
  score100?: number;

  @Prop()
  scoreBand?: string;

  @Prop({ type: [String], default: [] })
  whatWentWell: string[];

  @Prop({ type: [String], default: [] })
  whatToImprove: string[];

  @Prop({ type: [String], default: [] })
  whatWouldHaveDoneDifferently: string[];

  @Prop({ type: [String], default: [] })
  nextCallFocus: string[];

  @Prop({ type: [CallKeyMoment], default: [] })
  keyMoments: CallKeyMoment[];

  @Prop()
  coachingSummary?: string;

  // Separate from the written coachingSummary above — this is the TTS-tuned
  // spoken script sent to /voice/speak when the user clicks the speaker icon,
  // deliberately written to sound like a manager talking, not a recitation of
  // the written coaching fields.
  @Prop()
  voiceScript?: string;

  // voiceScript above translated on demand into other languages the user
  // picked in the AI Coach panel. Cleared whenever coaching is regenerated
  // (the cached translations would describe a report that no longer exists).
  @Prop({ type: [CallVoiceScript], default: [] })
  voiceScripts: CallVoiceScript[];

  @Prop()
  coachingGeneratedAt?: Date;

  // When the latest AI Coach run started, and why it failed if it did. A run
  // that started after coachingGeneratedAt with no error is still going — the
  // on-demand button joins it instead of paying for a second one, and the
  // panel waits on these (the review takes a minute or more on a long call).
  @Prop()
  coachingStartedAt?: Date;

  @Prop()
  coachingError?: string;

  // Reservation.requestId for ReservationService.reserve/settle/release —
  // one reservation covers the whole call session (no lightweight per-
  // analysis-tick metering primitive exists; see the plan's own note on
  // this tradeoff), settled at call end, released if the session errors
  // out before ending normally.
  @Prop({ required: true, unique: true })
  creditRequestId: string;

  @Prop()
  endedAt?: Date;

  // Shown to the user as-is (see processing-failure.ts), never a raw HTTP error.
  @Prop()
  errorMessage?: string;

  // The recording is safely stored, so processing can be run again
  // (POST call-copilot/sessions/:id/retry, or the call log's "Try again").
  @Prop()
  retryable?: boolean;
}

export const CallSessionSchema = SchemaFactory.createForClass(CallSession);
CallSessionSchema.index({ organizationId: 1, userId: 1, createdAt: -1 });
// Finding dropped live calls (call-recovery.service.ts).
CallSessionSchema.index({ status: 1, lastPartAt: 1 }, { partialFilterExpression: { status: 'active' } });
