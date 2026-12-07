import { HttpService } from '@nestjs/axios';
import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, isValidObjectId } from 'mongoose';
import { AxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';
import { randomUUID } from 'crypto';
import FormData from 'form-data';
import { GridFsService } from '../common/gridfs/gridfs.service';
import { ReservationService } from '../billing/reservation.service';
import { IntelligenceEventsService } from '../intelligence/events/intelligence-events.service';
import { CallSession, CallSessionDocument } from './schemas/call-session.schema';
import { sessionRangeEnd, sessionRangeStart } from './session-date-range';
import { AI_REPORT_TIMEOUT_MS, COACHING_ABANDONED_AFTER_MS, describeCoachingFailure } from './processing-failure';
import { scrubSecrets } from '../common/security/redact';
import { EvaluateReply, RECORDING_LABEL, callDurationSeconds, recordingCategory, speakersSeparated, transcriptLines } from './call-intelligence';
import { CoachReportSource, NarrationPart, NarrationSection, buildCoachNarration, narrationKey, narrationParts } from './coach-narration';
import { CallPerformance, PerformanceCall, buildCallPerformance } from './call-performance';
import { CallPerformanceQueryDto } from './dto/call-performance-query.dto';

const AUDIO_BUCKET = 'call_recordings';

// The Performance tab reads at most this many calls per period (newest first); it says so when cut.
const PERFORMANCE_MAX_CALLS = 3000;
const PERFORMANCE_DEFAULT_DAYS = 30;

// What the Performance tab reads of a call: the review's figures, never the transcript.
const PERFORMANCE_FIELDS = {
  organizationId: 1,
  userId: 1,
  createdAt: 1,
  source: 1,
  originalFilename: 1,
  headline: 1,
  overallScore: 1,
  sentiment: 1,
  'evaluation.version': 1,
  'evaluation.assessable': 1,
  'evaluation.bandLabel': 1,
  'evaluation.categories.key': 1,
  'evaluation.categories.label': 1,
  'evaluation.categories.score': 1,
  'evaluation.conclusion.outcome.result': 1,
  'evaluation.conclusion.strengths.text': 1,
  'evaluation.conclusion.nextActions.text': 1,
  'evaluation.analysis.customerSentiment.end': 1,
  'evaluation.analysis.customerQuestions.answered': 1,
  'evaluation.analysis.objections.handling': 1,
  'evaluation.challenge.seriousConcerns.text': 1,
  'evaluation.challenge.missedOpportunities.kind': 1,
} as const;

/** Live, uploaded or phone (a Plivo/Twilio recording is stored as an upload), as a Mongo condition. */
export function callKindMatch(kind?: 'live' | 'upload' | 'phone'): Record<string, unknown>[] {
  const phone = /^(plivo|twilio)-/;
  if (kind === 'live') return [{ $or: [{ source: 'live' }, { source: { $exists: false } }] }];
  if (kind === 'phone') return [{ source: 'upload', originalFilename: phone }];
  if (kind === 'upload') return [{ source: 'upload', originalFilename: { $not: phone } }];
  return [];
}

// Rewriting a full report in another language runs one short AI call per section, side by side.
const NARRATION_TIMEOUT_MS = 3 * 60_000;

/** The AI Coach's spoken narration as the panel plays it. */
export interface CoachNarration {
  languageCode: string;
  // Changes when the report (or the narration's wording) changes: the panel's audio is cached against it.
  narrationKey: string;
  sections: NarrationSection[];
  // What /voice/speak is sent, in order: each under its limit, never cut mid-sentence.
  parts: NarrationPart[];
  // The whole narration as one text (the field's earlier meaning, kept for older callers).
  voiceScript: string;
}

/** Why the narration couldn't be prepared, in words for the person (python-agent's own words when it gave some). */
export function narrationFailure(err: unknown): HttpException {
  const axiosErr = err as AxiosError<{ detail?: unknown }>;
  const detail = axiosErr?.response?.data?.detail;
  if (typeof detail === 'string' && detail.trim()) return new BadGatewayException(detail);
  const code = axiosErr?.code ?? '';
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return new GatewayTimeoutException('Preparing the AI Coach report in this language took too long. Please try again.');
  }
  if (!axiosErr?.response) {
    return new ServiceUnavailableException('HaiVE’s AI service isn’t running, so the report can’t be prepared in this language right now.');
  }
  return new BadGatewayException('The AI Coach report couldn’t be prepared in this language. Please try again.');
}

/** The Call Library's status and score filters, as a Mongo condition. */
export function callFilterMatch(options: { status?: string; score?: string }): Record<string, unknown>[] {
  const and: Record<string, unknown>[] = [];
  if (options.status) and.push({ status: options.status });
  if (options.score === 'good') and.push({ overallScore: { $gte: 7 } });
  else if (options.score === 'fair') and.push({ overallScore: { $gte: 5, $lt: 7 } });
  else if (options.score === 'low') and.push({ overallScore: { $gt: 0, $lt: 5 } });
  else if (options.score === 'none') and.push({ $or: [{ overallScore: { $exists: false } }, { overallScore: 0 }] });
  return and;
}

/** An AI Coach run has started for this call and hasn't finished, failed or been abandoned. */
export function coachingInProgress(
  session: Pick<CallSession, 'coachingStartedAt' | 'coachingGeneratedAt' | 'coachingError'>,
  now = Date.now(),
): boolean {
  const started = session.coachingStartedAt?.getTime();
  if (!started || session.coachingError) return false;
  if (session.coachingGeneratedAt && session.coachingGeneratedAt.getTime() >= started) return false;
  return now - started < COACHING_ABANDONED_AFTER_MS;
}

/** python-agent reads this from the bridge token (app/billing/attribution.py). */
export interface CallCopilotUsageClaim {
  executionId: string;
  billable: boolean;
}

export interface AnalyzeResult {
  skipped: boolean;
  sentiment?: string;
  events: { type: string; text: string }[];
  recommendations: { type: string; text: string }[];
}

// Real-Time AI Sales Call Copilot — session lifecycle, GridFS storage, and
// the bridge to python-agent's /call-copilot/* routes. Mirrors VoiceService's
// bridgeToken idiom exactly (a short-lived service JWT, never a static
// secret) for every python-agent call; billing reuses ReservationService
// directly (in-process, no HTTP round trip — unlike python-agent's own
// chat-turn billing, which has to cross the process boundary).
@Injectable()
export class CallCopilotService {
  private readonly logger = new Logger(CallCopilotService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectModel(CallSession.name) private sessionModel: Model<CallSessionDocument>,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private gridFs: GridFsService,
    private reservations: ReservationService,
    // Tells Haive's background agents a call was reviewed. Optional: the tests build this service without it.
    @Optional() private intelligenceEvents?: IntelligenceEventsService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  private bridgeToken(userId: string, organizationId: string, usage?: CallCopilotUsageClaim): string {
    return this.jwt.sign({ sub: userId, organizationId, ...(usage ? { callCopilotUsage: usage } : {}) }, { expiresIn: '10m' });
  }

  /** Whether this deployment charges for the call's analysis and summary. */
  private get meteringEnabled(): boolean {
    return this.config.get<boolean>('billing.callCopilotMeteringEnabled') === true;
  }

  /** A bridge token whose model usage is filed under this session's own credit
   * hold. `inHold` marks the work the hold was made for (analysis and the
   * summary, both before it is settled): billable when metering is on.
   * Everything else is only referenced, never charged. The claim is signed
   * here, so no request body can point usage at someone else's hold. */
  usageToken(session: Pick<CallSession, 'userId' | 'organizationId' | 'creditRequestId'>, inHold = false): string {
    const usage = session.creditRequestId ? { executionId: session.creditRequestId, billable: inHold && this.meteringEnabled } : undefined;
    return this.bridgeToken(session.userId, session.organizationId, usage);
  }

  /** With metering on, the hold has to outlive the call: the 5-minute sweep
   * would otherwise release it 10 minutes in, and settle() would then charge
   * nothing. With metering off the hold behaves as it always has. */
  private async keepHold(session: CallSessionDocument): Promise<void> {
    if (!this.meteringEnabled) return;
    try {
      await this.reservations.touch(session.creditRequestId);
    } catch (err) {
      this.logger.warn(`Call copilot billing hold not extended for session ${session._id}: ${(err as Error).message}`);
    }
  }

  async getSession(organizationId: string, userId: string, sessionId: string): Promise<CallSessionDocument | null> {
    return this.sessionModel.findOne({ _id: sessionId, organizationId, userId }).exec();
  }

  async listSessions(organizationId: string, userId: string): Promise<CallSessionDocument[]> {
    return this.sessionModel
      .find({ organizationId, userId })
      .select({ transcript: 0, evaluation: 0 }) // history list doesn't need the full transcript payload
      .sort({ createdAt: -1 })
      .limit(50)
      .exec();
  }

  /** Powers the Call Library page — a separate endpoint from listSessions
   * above (which stays untouched for whatever already calls it) since this
   * one has two genuinely different modes: plain filtered/paginated browsing
   * when `q` is empty, or a ranked semantic-search hydrate when it's not.
   * Search results are a ranked top-N, not a stable paginated set — the
   * caller shows "top matches" rather than page controls in that mode. */
  async searchSessions(
    organizationId: string,
    userId: string,
    options: { q?: string; dealId?: string; dateFrom?: string; dateTo?: string; page?: number; pageSize?: number; status?: string; score?: string },
  ): Promise<{ items: CallSessionDocument[]; total: number; page: number; pageSize: number; mode: 'browse' | 'search' }> {
    const query = options.q?.trim();
    if (query) {
      const token = this.bridgeToken(userId, organizationId);
      const { data } = await firstValueFrom(
        this.http.post<{ hits: { sessionId: string; score: number; snippet: string; sourceType: string }[] }>(
          `${this.pythonAgentUrl}/call-copilot/search`,
          { query },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      const match: Record<string, unknown> = { _id: { $in: data.hits.map((h) => h.sessionId) }, organizationId, userId };
      if (options.dealId) match.dealId = options.dealId;
      const docs = await this.sessionModel.find(match).select({ transcript: 0, evaluation: 0 }).exec();
      const byId = new Map(docs.map((d) => [d._id.toString(), d]));
      // Preserve the SEARCH's ranking (best match first), not Mongo's own
      // find() order — hits are already sorted best-first by
      // hybrid_search.search's rerank step.
      const items = data.hits.map((h) => byId.get(h.sessionId)).filter(Boolean) as CallSessionDocument[];
      return { items, total: items.length, page: 1, pageSize: items.length, mode: 'search' };
    }

    const page = options.page ?? 1;
    const pageSize = options.pageSize ?? 25;
    const match: Record<string, unknown> = { organizationId, userId };
    if (options.dealId) match.dealId = options.dealId;
    const filters = callFilterMatch(options);
    if (filters.length) match.$and = filters;
    if (options.dateFrom || options.dateTo) {
      const range: Record<string, Date> = {};
      if (options.dateFrom) range.$gte = sessionRangeStart(options.dateFrom);
      if (options.dateTo) range.$lte = sessionRangeEnd(options.dateTo);
      match.createdAt = range;
    }

    const [items, total] = await Promise.all([
      this.sessionModel
        .find(match)
        .select({ transcript: 0, evaluation: 0 })
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.sessionModel.countDocuments(match).exec(),
    ]);
    return { items, total, page, pageSize, mode: 'browse' };
  }

  /** Any session by id, whoever made it — the caller decides whether it may be shown (TeamScopeService.canSee). */
  async findSessionById(sessionId: string): Promise<CallSessionDocument | null> {
    if (!isValidObjectId(sessionId)) return null;
    return this.sessionModel.findById(sessionId).exec();
  }

  /**
   * The Call Library across a team. `owners` is a filter TeamScopeService's
   * scope was turned into (which businesses, which people) — never the
   * client's. Words are matched in the summary and the transcript (the
   * semantic search only covers the caller's own calls), page by page.
   */
  async browseTeamSessions(
    owners: Record<string, unknown>,
    options: { q?: string; dateFrom?: string; dateTo?: string; page?: number; pageSize?: number; status?: string; score?: string },
  ): Promise<{ items: CallSessionDocument[]; total: number; page: number; pageSize: number; mode: 'browse' }> {
    const page = options.page ?? 1;
    const pageSize = options.pageSize ?? 25;
    const and: Record<string, unknown>[] = [owners, ...callFilterMatch(options)];
    if (options.dateFrom || options.dateTo) {
      const range: Record<string, Date> = {};
      if (options.dateFrom) range.$gte = sessionRangeStart(options.dateFrom);
      if (options.dateTo) range.$lte = sessionRangeEnd(options.dateTo);
      and.push({ createdAt: range });
    }
    const words = options.q?.trim();
    if (words) {
      const pattern = new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      and.push({
        $or: [{ headline: pattern }, { summary: pattern }, { summaryPoints: pattern }, { keyTakeaways: pattern }, { originalFilename: pattern }, { 'transcript.text': pattern }],
      });
    }
    const match = { $and: and };
    const [items, total] = await Promise.all([
      this.sessionModel
        .find(match)
        .select({ transcript: 0, evaluation: 0 })
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.sessionModel.countDocuments(match).exec(),
    ]);
    return { items, total, page, pageSize, mode: 'browse' };
  }

  /** getStats across a team (see browseTeamSessions). */
  async getTeamStats(owners: Record<string, unknown>): Promise<{ total: number; last7Days: number; live: number; uploaded: number; avgScore: number | null; scored: number }> {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000);
    const within = (extra: Record<string, unknown>) => ({ $and: [owners, extra] });
    const [total, last7Days, live, uploaded, scores] = await Promise.all([
      this.sessionModel.countDocuments(owners).exec(),
      this.sessionModel.countDocuments(within({ createdAt: { $gte: sevenDaysAgo } })).exec(),
      this.sessionModel.countDocuments(within({ $or: [{ source: 'live' }, { source: { $exists: false } }] })).exec(),
      this.sessionModel.countDocuments(within({ source: 'upload' })).exec(),
      this.sessionModel
        .aggregate<{ _id: null; avg: number; n: number }>([{ $match: within({ overallScore: { $gt: 0 } }) }, { $group: { _id: null, avg: { $avg: '$overallScore' }, n: { $sum: 1 } } }])
        .exec(),
    ]);
    const avg = scores[0]?.avg;
    return { total, last7Days, live, uploaded, avgScore: typeof avg === 'number' ? Math.round(avg * 10) / 10 : null, scored: scores[0]?.n ?? 0 };
  }

  /** The Performance tab: the AI Coach's reviews of these people's calls over a period, against the
   * period of the same length just before it (see call-performance.ts). Reads only saved reviews. */
  async getPerformance(
    owners: Record<string, unknown>,
    query: CallPerformanceQueryDto,
    context: { names: Map<string, string>; businessNames: Map<string, string>; viewer: { organizationId: string; userId: string } },
  ): Promise<CallPerformance> {
    const to = query.dateTo ? new Date(query.dateTo) : new Date();
    const from = query.dateFrom ? new Date(query.dateFrom) : new Date(to.getTime() - PERFORMANCE_DEFAULT_DAYS * 86_400_000);
    if (from.getTime() > to.getTime()) throw new BadRequestException('The start date is after the end date.');
    const span = to.getTime() - from.getTime();
    const previousFrom = new Date(from.getTime() - span - 1);
    const filters = [owners, ...callKindMatch(query.kind), ...callFilterMatch({ score: query.score })];
    const [found, previous] = await Promise.all([
      this.sessionModel
        .find({ $and: [...filters, { createdAt: { $gte: from, $lte: to } }] })
        .select(PERFORMANCE_FIELDS)
        .sort({ createdAt: -1 })
        .limit(PERFORMANCE_MAX_CALLS + 1)
        .lean()
        .exec(),
      this.sessionModel
        .find({ $and: [...filters, { createdAt: { $gte: previousFrom, $lt: from } }, { overallScore: { $gt: 0 } }] })
        .select({ organizationId: 1, userId: 1, overallScore: 1, createdAt: 1 })
        .limit(PERFORMANCE_MAX_CALLS)
        .lean()
        .exec(),
    ]);
    const capped = found.length > PERFORMANCE_MAX_CALLS;
    return buildCallPerformance(found.slice(0, PERFORMANCE_MAX_CALLS) as unknown as PerformanceCall[], previous as unknown as PerformanceCall[], {
      from,
      to,
      previousFrom,
      previousTo: new Date(from.getTime() - 1),
      utcOffsetMinutes: query.utcOffsetMinutes ?? 0,
      names: context.names,
      businessNames: context.businessNames,
      viewer: context.viewer,
      capped,
    });
  }

  /** Backs the Call Library's StatTile summary row — computed independently
   * of whatever page is currently loaded, so the numbers stay accurate
   * regardless of pagination/search state. */
  async getStats(organizationId: string, userId: string): Promise<{ total: number; last7Days: number; live: number; uploaded: number; avgSentiment: string | null }> {
    const base = { organizationId, userId };
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000);
    const [total, last7Days, live, uploaded, sentiments] = await Promise.all([
      this.sessionModel.countDocuments(base).exec(),
      this.sessionModel.countDocuments({ ...base, createdAt: { $gte: sevenDaysAgo } }).exec(),
      // $exists:false catches every session created before the `source`
      // field existed — Mongoose applies the schema default ('live') when
      // HYDRATING a fetched document for display, but a raw query filter
      // like {source:'live'} only matches what's actually stored in Mongo,
      // so every pre-upload-feature session would otherwise be invisible to
      // this count despite genuinely being a live call.
      this.sessionModel.countDocuments({ ...base, $or: [{ source: 'live' }, { source: { $exists: false } }] }).exec(),
      this.sessionModel.countDocuments({ ...base, source: 'upload' }).exec(),
      this.sessionModel.find({ ...base, sentiment: { $exists: true, $ne: null } }).select({ sentiment: 1 }).exec(),
    ]);

    let avgSentiment: string | null = null;
    if (sentiments.length > 0) {
      const counts = new Map<string, number>();
      for (const s of sentiments) counts.set(s.sentiment!, (counts.get(s.sentiment!) ?? 0) + 1);
      avgSentiment = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }

    return { total, last7Days, live, uploaded, avgSentiment };
  }

  /** Creates the session, reserves one credit hold for its whole duration
   * (see the schema's own comment on why this is one reservation, not
   * per-analysis-tick metering), and fetches the initial CRM/RAG/Mem0
   * context blob once — never re-fetched for the rest of the call. */
  async startSession(
    organizationId: string,
    userId: string,
    dealId: string | undefined,
    contactId: string | undefined,
    contextQuery: string,
  ): Promise<CallSessionDocument> {
    const creditRequestId = randomUUID();
    const session = await this.sessionModel.create({
      organizationId,
      userId,
      dealId,
      contactId,
      status: 'active',
      creditRequestId,
    });

    // Best-effort, matching chat's own reserve() semantics — an org with no
    // billing context configured (shouldn't happen behind JwtAuthGuard, but
    // reserve() itself already no-ops safely) never blocks a call from
    // starting; a genuine insufficient-balance 402 is the one case worth
    // surfacing to the caller before any recording begins.
    try {
      // resolveTenantKey(), not organizationId directly — billing is scoped
      // per-user by default (see ReservationService.resolveTenantKey's own
      // comment); a purchased plan's credits land in the wallet keyed by
      // userId, not organizationId, so reserving against organizationId
      // directly always misses a real balance and hits Insufficient Balance
      // regardless of what was actually purchased.
      await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, userId), userId, creditRequestId, session._id.toString());
    } catch (err) {
      this.logger.warn(`Call copilot billing reserve failed (proceeding): ${(err as Error).message}`);
    }

    try {
      const token = this.bridgeToken(userId, organizationId);
      const { data } = await firstValueFrom(
        this.http.post<{ contextBlob: string }>(
          `${this.pythonAgentUrl}/call-copilot/context`,
          { sessionId: session._id.toString(), query: contextQuery, dealId, contactId },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      session.contextBlob = data.contextBlob;
      await session.save();
    } catch (err) {
      // A missing context blob degrades the copilot's recommendations, but
      // must never block the call from starting — the salesperson is
      // already on the phone by the time this UI would even show an error.
      this.logger.warn(`Call copilot context fetch failed for session ${session._id}: ${(err as Error).message}`);
    }

    return session;
  }

  /** One audio segment: stored in GridFS (its own independently-playable
   * file — see the schema's comment on why segments aren't concatenated),
   * transcribed via the existing batch Sarvam endpoint, appended to the
   * session's transcript.
   *
   * Returns `transcript` (empty string for a silent/empty segment — not an
   * error) AND `transcribeFailed`, which the gateway uses to decide whether
   * to emit 'call:warning'. Distinguishing these matters: before this, an
   * empty transcript meant either "genuinely nothing was said" or "the
   * transcribe call to python-agent errored" — indistinguishable from the
   * salesperson's point of view, both silently produced nothing. That silent
   * failure mode is exactly what made a real outage (python-agent/backend
   * briefly down mid-call) look identical to a normal quiet moment, right up
   * until the call-ending "No speech was transcribed" summary — by which
   * point it's too late to do anything about it. Now a real failure surfaces
   * immediately as a warning while the call is still live. */
  async appendAudioSegment(
    session: CallSessionDocument,
    sequence: number,
    audioBuffer: Buffer,
    mimeType: string,
    languageCode: string,
  ): Promise<{ transcript: string; transcribeFailed: boolean }> {
    const extension = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm';
    const audioFileId = await this.gridFs.upload(AUDIO_BUCKET, `${session._id.toString()}-${sequence}.${extension}`, audioBuffer, {
      organizationId: session.organizationId,
      sessionId: session._id.toString(),
      sequence,
    });

    // A segment arrives every few seconds for as long as the call is live,
    // quiet stretches included. A dropped call stops sending, so its hold
    // still expires and is released.
    await this.keepHold(session);

    let transcript = '';
    let transcribeFailed = false;
    try {
      const token = this.usageToken(session);
      const form = new FormData();
      form.append('audio', audioBuffer, { filename: `segment.${extension}`, contentType: mimeType });
      form.append('languageCode', languageCode);
      const { data } = await firstValueFrom(
        this.http.post<{ transcript: string }>(`${this.pythonAgentUrl}/call-copilot/transcribe`, form, {
          headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        }),
      );
      transcript = data.transcript;
    } catch (err) {
      // The segment's audio is already safely in GridFS regardless — a
      // transcription hiccup loses this segment's text but never the
      // recording, and never tears down the session.
      transcribeFailed = true;
      this.logger.warn(`Call copilot transcribe failed for session ${session._id} seg ${sequence}: ${(err as Error).message}`);
    }

    session.transcript.push({ sequence, text: transcript, audioFileId, recordedAt: new Date() } as never);
    await session.save();
    return { transcript, transcribeFailed };
  }

  /** The batch-upload equivalent of appendAudioSegment's "store the text"
   * half — transcription already happened via Sarvam's Batch STT job (see
   * CallCopilotUploadService), so there's no per-turn GridFS upload or
   * Sarvam call here, just recording the already-known text. `audioFileId`
   * always points at the ONE original uploaded file (every segment of an
   * uploaded call shares it — there's no per-turn clip, since the whole
   * recording went to Sarvam in one shot), unlike a live call where every
   * segment has its own independently-playable GridFS file. */
  async appendTranscriptSegment(
    session: CallSessionDocument,
    sequence: number,
    text: string,
    speaker: string | undefined,
    audioFileId: string,
    // An uploaded or phone recording: when this turn starts and ends (seconds).
    timing: { startSeconds?: number | null; endSeconds?: number | null } = {},
  ): Promise<void> {
    const startSeconds = typeof timing.startSeconds === 'number' ? timing.startSeconds : undefined;
    const endSeconds = typeof timing.endSeconds === 'number' ? timing.endSeconds : undefined;
    session.transcript.push({ sequence, text, speaker, audioFileId, recordedAt: new Date(), startSeconds, endSeconds } as never);
    await session.save();
  }

  /** The HTTP-call-and-apply-result half of analysis — factored out of
   * maybeAnalyze so the live path's throttled "everything since
   * lastAnalyzedSequence" strategy and the upload pipeline's fixed
   * word-count-window strategy over an already-complete transcript can each
   * drive it without duplicating the events/recommendations/sentiment merge
   * logic. Callers are responsible for deciding WHAT transcript window to
   * send and for advancing session.lastAnalyzedSequence themselves (only
   * the live path tracks that field — see maybeAnalyze below). */
  private async runAnalysisCall(session: CallSessionDocument, transcriptWindow: string, mode: 'live' | 'batch'): Promise<AnalyzeResult> {
    if (!transcriptWindow.trim()) {
      return { skipped: true, events: [], recommendations: [] };
    }

    try {
      const token = this.usageToken(session, true);
      const { data } = await firstValueFrom(
        this.http.post<AnalyzeResult>(
          `${this.pythonAgentUrl}/call-copilot/analyze`,
          {
            sessionId: session._id.toString(),
            contextBlob: session.contextBlob ?? '',
            transcriptWindow,
            alreadyDetected: session.events.map((e) => e.type),
            mode,
          },
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );

      if (!data.skipped) {
        session.sentiment = data.sentiment ?? session.sentiment;
        for (const event of data.events) session.events.push(event as never);
        for (const rec of data.recommendations) session.recommendations.push(rec as never);
        await session.save();
      }
      return data;
    } catch (err) {
      this.logger.warn(`Call copilot analyze failed for session ${session._id}: ${(err as Error).message}`);
      return { skipped: true, events: [], recommendations: [] };
    }
  }

  /** Throttling itself happens on the python-agent side (Redis rate limiter
   * + minimum-new-words gate — see routes/call_copilot.py's own comment);
   * this always calls through and trusts the `skipped` flag back. Only the
   * transcript accumulated since the last SUCCESSFUL (non-skipped) analysis
   * is sent, so a skipped cycle's word count keeps building toward the
   * threshold rather than resetting. */
  async maybeAnalyze(session: CallSessionDocument): Promise<AnalyzeResult> {
    const newSegments = session.transcript.filter((s) => s.sequence > session.lastAnalyzedSequence);
    const newText = newSegments
      .map((s) => s.text)
      .filter(Boolean)
      .join(' ');

    if (!newText.trim()) {
      return { skipped: true, events: [], recommendations: [] };
    }

    const result = await this.runAnalysisCall(session, newText, 'live');
    if (!result.skipped) {
      session.lastAnalyzedSequence = newSegments[newSegments.length - 1].sequence;
      await session.save();
    }
    return result;
  }

  /** Upload-pipeline entry point: runs one analysis pass over a fixed
   * transcript window (a chunk of an already-complete transcript, not a
   * "since last time" slice — see CallCopilotUploadService), in batch mode
   * (bypasses the live path's rate-limit interval gate on the python-agent
   * side, since there's no real-time clock to pace against). Does not touch
   * lastAnalyzedSequence — that field is meaningless for a transcript that
   * was never built up incrementally in the first place. */
  async runBatchAnalysisWindow(session: CallSessionDocument, transcriptWindow: string): Promise<AnalyzeResult> {
    return this.runAnalysisCall(session, transcriptWindow, 'batch');
  }

  /** Ends the call: settles the credit reservation, runs the one-shot final
   * summary, and marks the session ended. Follow-up actions are stored for
   * display only — nothing is written back to the CRM automatically (per
   * the confirmed requirement; the salesperson decides what to action). The
   * ONE place both the live gateway's call:end handler and the upload
   * pipeline's completion converge, so Qdrant indexing (fire-and-forget,
   * below) covers both flows with no duplicated call site. */
  async endSession(session: CallSessionDocument): Promise<CallSessionDocument> {
    let fullTranscript = '';
    // The summary can take minutes, after the last audio segment.
    await this.keepHold(session);
    try {
      const token = this.usageToken(session, true);
      fullTranscript = session.transcript
        .map((s) => s.text)
        .filter(Boolean)
        .join(' ');
      const { data } = await firstValueFrom(
        this.http.post<{
          headline: string;
          outcome: string;
          summaryPoints: string[];
          customerNeeds: string[];
          concernsRaised: string[];
          keyTakeaways: string[];
          followUpActions: { text: string; priority: string; owner: string }[];
        }>(
          `${this.pythonAgentUrl}/call-copilot/summarize`,
          {
            sessionId: session._id.toString(),
            contextBlob: session.contextBlob ?? '',
            fullTranscript,
            detectedEvents: session.events.map((e) => e.text),
          },
          { headers: { Authorization: `Bearer ${token}` }, timeout: AI_REPORT_TIMEOUT_MS },
        ),
      );
      session.headline = data.headline;
      session.outcome = data.outcome;
      session.summaryPoints = data.summaryPoints;
      session.customerNeeds = data.customerNeeds;
      session.concernsRaised = data.concernsRaised;
      session.keyTakeaways = data.keyTakeaways;
      session.followUpActions = data.followUpActions as never;
    } catch (err) {
      this.logger.warn(`Call copilot summarize failed for session ${session._id}: ${(err as Error).message}`);
    }

    session.status = 'ended';
    session.endedAt = new Date();
    await session.save();

    try {
      await this.reservations.settle(session.creditRequestId);
    } catch (err) {
      this.logger.warn(`Call copilot billing settle failed for session ${session._id}: ${(err as Error).message}`);
    }

    // Fire-and-forget — indexing must never add latency to the "End Call"
    // response the live salesperson is actively waiting on, nor block the
    // upload pipeline's own already-async completion.
    void this.indexSession(session, fullTranscript).catch((err) =>
      this.logger.warn(`Call copilot Qdrant indexing failed for session ${session._id}: ${(err as Error).message}`),
    );

    return session;
  }

  /** Indexes the ended call's transcript + summary into the shared Qdrant
   * collection (python-agent's /call-copilot/index — see that route's own
   * comment) so it surfaces in the Call Library's search. Never called
   * directly except from endSession above. */
  private async indexSession(session: CallSessionDocument, fullTranscript: string): Promise<void> {
    const summaryText = [session.headline, ...session.summaryPoints, ...session.keyTakeaways].filter(Boolean).join('\n');
    if (!fullTranscript.trim() && !summaryText.trim()) return;

    const token = this.bridgeToken(session.userId, session.organizationId);
    await firstValueFrom(
      this.http.post(
        `${this.pythonAgentUrl}/call-copilot/index`,
        {
          sessionId: session._id.toString(),
          fullTranscript,
          summaryText,
          recordedAt: (session.endedAt ?? new Date()).toISOString(),
        },
        { headers: { Authorization: `Bearer ${token}` } },
      ),
    );
  }

  /** AI Sales Coach — best-effort, never throws (callers fire this without
   * awaiting before responding to the client, exactly like indexSession
   * above, so it can never add latency to "End Call" or an upload finishing).
   * Public (unlike indexSession) because both call-copilot.gateway.ts (live
   * calls) and call-copilot-upload.service.ts (uploads) call this directly
   * after their own existing summarize step, then emit 'call:coaching'
   * themselves once it resolves — this service is deliberately NOT given a
   * reference to the gateway, since call-copilot.gateway.ts already imports
   * CallCopilotService and the reverse import would be circular. A run
   * already going for this call (the coach button) is left to finish instead. */
  async generateCoaching(session: CallSessionDocument, fullTranscript: string): Promise<CallSessionDocument> {
    if (!fullTranscript.trim()) return session;
    if (!(await this.claimCoachingRun(session))) return session;
    return this.runCoaching(session, fullTranscript);
  }

  /** The "Generate coaching report" button. Starts the review in the
   * background and answers at once: on a long call the review takes over a
   * minute, longer than a proxy keeps a request open (the old synchronous
   * route 502'd on every 10-minute call). A run already going is joined, not
   * paid for twice. The caller waits for coachingGeneratedAt or coachingError
   * to pass `startedAt` on the session. */
  async requestCoaching(session: CallSessionDocument, fullTranscript: string): Promise<{ status: 'generating'; startedAt: Date }> {
    if (coachingInProgress(session)) return { status: 'generating', startedAt: session.coachingStartedAt! };
    if (!(await this.claimCoachingRun(session))) {
      // Someone else (a double click, the automatic run) started one just now.
      const current = await this.sessionModel.findById(session._id).select({ coachingStartedAt: 1 }).exec();
      return { status: 'generating', startedAt: current?.coachingStartedAt ?? new Date() };
    }
    void this.runCoaching(session, fullTranscript).catch((err: Error) =>
      this.logger.warn(`Call copilot coaching crashed for session ${session._id}: ${err.message}`),
    );
    return { status: 'generating', startedAt: session.coachingStartedAt! };
  }

  /** Marks a new coaching run as started — only if nobody else did since this
   * document was read, so two runs never start for the same call. */
  private async claimCoachingRun(session: CallSessionDocument): Promise<boolean> {
    const startedAt = new Date();
    const { modifiedCount } = await this.sessionModel
      .updateOne({ _id: session._id, coachingStartedAt: session.coachingStartedAt ?? null }, { $set: { coachingStartedAt: startedAt }, $unset: { coachingError: '' } })
      .exec();
    if (!modifiedCount) return false;
    // Mirrored on the document, so its own save() later writes the same values.
    session.coachingStartedAt = startedAt;
    session.coachingError = undefined;
    return true;
  }

  /** The review itself — Call Intelligence, the same for a live call, an
   * uploaded recording and a phone call (see call-intelligence.ts): the
   * transcript goes as numbered lines with their time and speaker, never as
   * one run-on string. Never throws: a failure is logged and kept on the
   * session in words the coach panel can show. (`_fullTranscript` is kept for
   * the callers; the lines are built from the session itself.) */
  private async runCoaching(session: CallSessionDocument, _fullTranscript: string): Promise<CallSessionDocument> {
    try {
      // Runs after the hold is settled, so it is never billed to it.
      const token = this.usageToken(session);
      const summaryText = [session.headline, ...session.summaryPoints, ...session.keyTakeaways].filter(Boolean).join('\n');
      const category = recordingCategory(session);
      const { data } = await firstValueFrom(
        this.http.post<EvaluateReply>(
          `${this.pythonAgentUrl}/call-copilot/evaluate`,
          {
            sessionId: session._id.toString(),
            lines: transcriptLines(session),
            meta: {
              category,
              categoryLabel: RECORDING_LABEL[category],
              durationSeconds: callDurationSeconds(session),
              languageCode: session.languageCode ?? null,
              speakersSeparated: speakersSeparated(session),
            },
            contextBlob: session.contextBlob ?? '',
            detectedEvents: session.events.map((e) => e.text),
            summary: summaryText,
          },
          { headers: { Authorization: `Bearer ${token}` }, timeout: AI_REPORT_TIMEOUT_MS },
        ),
      );

      session.evaluation = data.evaluation as never;
      session.score100 = data.evaluation.score ?? undefined;
      session.scoreBand = data.evaluation.band;
      session.categoryScores = data.categoryScores as never;
      // Out of 10 for every list and average; 0 = too little conversation to judge ("Not scored").
      session.overallScore = data.overallScore ?? 0;
      session.whatWentWell = data.whatWentWell;
      session.whatToImprove = data.whatToImprove;
      session.whatWouldHaveDoneDifferently = data.whatWouldHaveDoneDifferently;
      session.nextCallFocus = data.nextCallFocus;
      // A moment's time is its transcript line's (never the model's): shown as time into the call.
      const callStart = (session as unknown as { createdAt?: Date }).createdAt?.getTime();
      session.keyMoments = data.keyMoments.map((m) => ({
        momentType: m.momentType,
        text: m.text,
        recommendation: m.recommendation,
        occurredAt: typeof m.at === 'number' && callStart !== undefined ? new Date(callStart + m.at * 1000) : undefined,
      })) as never;
      session.coachingSummary = data.coachingSummary;
      session.voiceScript = data.voiceScript;
      session.voiceScripts = [];
      session.coachingGeneratedAt = new Date();
      await session.save();
      // Haive's call and employee agents look at it now (a flag for the manager, a trend, a good example).
      void this.intelligenceEvents?.publish({
        organizationId: session.organizationId,
        type: 'call.scored',
        userId: session.userId,
        entity: { type: 'call', id: session._id.toString() },
        idempotencyKey: `call:${session._id.toString()}:${session.coachingGeneratedAt.getTime()}`,
      });
    } catch (err) {
      const failure = describeCoachingFailure(err);
      this.logger.warn(`Call copilot coaching failed for session ${session._id}: ${failure.technical}`);
      session.coachingError = failure.message;
      await session.save().catch((saveErr: Error) => this.logger.warn(`Call copilot coaching failure not saved for session ${session._id}: ${saveErr.message}`));
    }
    return session;
  }

  /** The AI Coach's complete spoken narration in the language picked in the panel:
   * every part of the report saved on this call (coach-narration.ts), never a
   * summary of it. English is built from the report each time (no AI); any other
   * language is that English rewritten natively by python-agent, section for
   * section, then cached on the call per language and report version
   * (narrationKey), so replaying or re-selecting a language costs nothing and a
   * changed report is never read out in its old words. Each part is under
   * /voice/speak's limit and ends at a sentence, for the panel to speak in order. */
  async getCoachNarration(session: CallSessionDocument, languageCode: string): Promise<CoachNarration> {
    if (session.overallScore === undefined || session.overallScore === null) {
      throw new BadRequestException('This call has no coaching report yet — generate one first.');
    }
    const english = buildCoachNarration({
      ...(typeof session.toObject === 'function' ? session.toObject() : session),
      createdAt: (session as unknown as { createdAt?: Date }).createdAt,
    } as CoachReportSource);
    if (english.length === 0) throw new BadRequestException('This call’s coaching report has nothing to read out.');
    const key = narrationKey(english);
    const reply = (sections: NarrationSection[]): CoachNarration => ({
      languageCode,
      narrationKey: key,
      sections,
      parts: narrationParts(sections),
      voiceScript: sections.map((s) => s.text).join(' '),
    });
    if (languageCode === 'en') return reply(english);

    const cached = (session.voiceScripts ?? []).find((v) => v.languageCode === languageCode && v.narrationKey === key && v.sections?.length);
    if (cached?.sections) return reply(cached.sections as NarrationSection[]);

    let data: { sections?: { id: string; title?: string; text: string }[] };
    try {
      ({ data } = await firstValueFrom(
        this.http.post<{ sections?: { id: string; title?: string; text: string }[] }>(
          `${this.pythonAgentUrl}/call-copilot/voice-script`,
          { sessionId: session._id.toString(), languageCode, sections: english },
          { headers: { Authorization: `Bearer ${this.usageToken(session)}` }, timeout: NARRATION_TIMEOUT_MS },
        ),
      ));
    } catch (err) {
      throw narrationFailure(err);
    }
    // Every English section must come back, in order, with words: a partial narration is never spoken as the whole report.
    const byId = new Map((data?.sections ?? []).map((s) => [s.id, s]));
    const translated = english.map((s) => ({ id: s.id, title: s.title, text: (byId.get(s.id)?.text ?? '').trim() }));
    if (translated.some((s) => !s.text)) {
      this.logger.warn(`Coach narration ${languageCode} for session ${session._id} came back incomplete`);
      throw new BadGatewayException('The AI Coach report couldn’t be prepared in this language. Please try again.');
    }

    const entry = { languageCode, narrationKey: key, sections: translated, script: translated.map((s) => s.text).join(' ') };
    // One atomic write: this language's older entries out, this one in — and only while the
    // report is still the one this was written from (a review run meanwhile starts a fresh cache).
    await this.sessionModel
      .updateOne({ _id: session._id, coachingGeneratedAt: session.coachingGeneratedAt ?? null }, [
        {
          $set: {
            voiceScripts: {
              $concatArrays: [
                { $filter: { input: { $ifNull: ['$voiceScripts', []] }, cond: { $ne: ['$$this.languageCode', languageCode] } } },
                [entry],
              ],
            },
          },
        },
      ])
      .exec()
      .catch((err: Error) => this.logger.warn(`Coach narration cache not saved for session ${session._id}: ${err.message}`));
    return reply(translated);
  }

  /** A session that errors out (client disconnect mid-call, an unhandled
   * exception) releases its credit hold instead of leaving it pending
   * forever — same reasoning as chat's release() on a failed turn. */
  async errorSession(session: CallSessionDocument, message: string, options: { retryable?: boolean } = {}): Promise<void> {
    session.status = 'error';
    session.errorMessage = scrubSecrets(message);
    if (options.retryable !== undefined) session.retryable = options.retryable;
    session.endedAt = new Date();
    await session.save();
    try {
      await this.reservations.release(session.creditRequestId);
    } catch (err) {
      this.logger.warn(`Call copilot billing release failed for session ${session._id}: ${(err as Error).message}`);
    }
  }
}
