import { HttpService } from '@nestjs/axios';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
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
import { CallContext, CallContextError, CallContextRef, CallContextService } from './call-context.service';
import { KeyedQueue } from './session-queue';

const AUDIO_BUCKET = 'call_recordings';

// A part is ~7 seconds; python-agent refuses anything over 10 MB.
const MAX_PART_BYTES = 10 * 1024 * 1024;
// A day of 7-second parts is ~12,000: anything beyond this isn't a real call's numbering.
const MAX_PART_SEQUENCE = 100_000;
// Ending a call takes one AI summary (minutes). A claim older than this belongs to a server that stopped part-way.
const FINALIZE_ABANDONED_AFTER_MS = AI_REPORT_TIMEOUT_MS * 2 + 5 * 60_000;
// Parts whose words are missing get one more try as the call ends; a long outage isn't replayed in full.
const MAX_RETRANSCRIBE_AT_END = 40;

/** Why one audio part wasn't taken. Sending the same part again won't help. */
export class AudioPartError extends Error {}

export interface AudioPartResult {
  transcript: string;
  transcribeFailed: boolean;
  // This part had already been saved: nothing was stored, transcribed or charged again.
  duplicate?: boolean;
}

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
  // Already worded for the person (no credits left, for one).
  if (err instanceof HttpException) return err;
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

/** The call's words in spoken order, whatever order its parts were saved in. */
export function callTranscript(session: Pick<CallSession, 'transcript'>): string {
  return [...session.transcript]
    .sort((a, b) => a.sequence - b.sequence)
    .map((s) => s.text)
    .filter(Boolean)
    .join(' ');
}

/** The part numbers, up to the last one recorded, that were never saved. */
export function missingParts(session: Pick<CallSession, 'transcript'>, lastSequence?: number): number[] {
  const received = new Set(session.transcript.map((s) => s.sequence));
  const last = Number.isInteger(lastSequence) && lastSequence! <= MAX_PART_SEQUENCE ? lastSequence! : Math.max(-1, ...received);
  const missing: number[] = [];
  for (let n = 0; n < last + 1 && missing.length < 500; n++) if (!received.has(n)) missing.push(n);
  return received.size || lastSequence !== undefined ? missing : [];
}

const partExtension = (mimeType: string): string => (mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm');

/** A stored part's type, from its own first bytes. */
function partMimeType(content: Buffer): string {
  if (content.subarray(4, 8).toString('latin1') === 'ftyp') return 'audio/mp4';
  return content.subarray(0, 4).toString('latin1') === 'OggS' ? 'audio/ogg' : 'audio/webm';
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
  // One call's parts are transcribed in turn, and its end waits for them.
  private readonly parts = new KeyedQueue();
  // Calls with a live analysis running: a second one waits for more words instead of running beside it.
  private readonly analysing = new Set<string>();

  constructor(
    @InjectModel(CallSession.name) private sessionModel: Model<CallSessionDocument>,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private gridFs: GridFsService,
    private reservations: ReservationService,
    // Tells Haive's background agents a call was reviewed. Optional: the tests build this service without it.
    @Optional() private intelligenceEvents?: IntelligenceEventsService,
    // The customer picked for a call, read by exact id. Without it a call with a customer is refused, never guessed.
    @Optional() private callContext?: CallContextService,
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

  /** The customer picked for a call, or a CallContextError saying why it can't be used. */
  private async customerContext(organizationId: string, userId: string, ref: CallContextRef): Promise<CallContext | null> {
    if (!ref.dealId && !ref.contactId) return null;
    if (!this.callContext) throw new CallContextError('The selected customer could not be checked. Please try again.');
    return this.callContext.build(organizationId, userId, ref);
  }

  /** Refuses a picked customer that isn't this business's, before anything is stored. */
  async assertContext(organizationId: string, ref: CallContextRef): Promise<void> {
    if (!ref.dealId && !ref.contactId) return;
    if (!this.callContext) throw new CallContextError('The selected customer could not be checked. Please try again.');
    await this.callContext.assertValid(organizationId, ref);
  }

  /** What the AI knows going into the call: the picked customer's own records (exact ids,
   * never a name search) plus Business Knowledge about what is being sold. With nobody
   * picked there are no customer facts at all, and the AI is told so. */
  private async describeContext(session: CallSessionDocument, customer: CallContext | null): Promise<void> {
    let knowledge = '';
    try {
      const { data } = await firstValueFrom(
        this.http.post<{ contextBlob: string }>(
          `${this.pythonAgentUrl}/call-copilot/context`,
          { sessionId: session._id.toString(), query: customer?.knowledgeQuery ?? 'products, pricing and sales process', source: 'business_knowledge' },
          { headers: { Authorization: `Bearer ${this.bridgeToken(session.userId, session.organizationId)}` } },
        ),
      );
      knowledge = data.contextBlob?.trim() ?? '';
    } catch (err) {
      // Business Knowledge missing weakens the suggestions but never blocks the call:
      // the salesperson is already on the phone. The customer's own records are still used.
      this.logger.warn(`Call copilot knowledge lookup failed for session ${session._id}: ${(err as Error).message}`);
    }
    session.contextBlob = [
      customer?.text ?? 'No customer was selected for this call. Don’t assume who they are, and don’t state any past deals, quotes or conversations with them.',
      knowledge ? `## Business Knowledge (for the salesperson; internal unless marked customer-facing)\n${knowledge}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    session.contextRefs = customer ? { ...customer.refs, ...customer.counts } : undefined;
    await session.save();
  }

  /** An uploaded or phone recording's context. The recording already exists, so a customer that can't be
   * used (a deal deleted since the call) is said on the session; nobody else's details take its place. */
  async loadContext(session: CallSessionDocument): Promise<void> {
    let customer: CallContext | null = null;
    try {
      customer = await this.customerContext(session.organizationId, session.userId, { dealId: session.dealId, contactId: session.contactId });
      session.contextError = undefined;
    } catch (err) {
      if (!(err instanceof CallContextError)) throw err;
      session.contextError = err.message;
      this.logger.warn(`Call copilot context refused for session ${session._id}: ${err.message}`);
    }
    await this.describeContext(session, customer);
  }

  /** Creates the session, reserves one credit hold for its whole duration
   * (see the schema's own comment on why this is one reservation, not
   * per-analysis-tick metering), and reads the customer's context once —
   * never re-fetched for the rest of the call. Refused before anything is
   * created when the picked customer isn't this business's, and before any
   * recording when there are no credits. */
  async startSession(
    organizationId: string,
    userId: string,
    dealId: string | undefined,
    contactId: string | undefined,
    // Kept for older callers. Not used to look customers up: a name or a phrase could match someone else.
    _contextQuery?: string,
  ): Promise<CallSessionDocument> {
    const customer = await this.customerContext(organizationId, userId, { dealId, contactId });
    const creditRequestId = randomUUID();
    const session = await this.sessionModel.create({
      organizationId,
      userId,
      dealId,
      contactId,
      status: 'active',
      creditRequestId,
      lastPartAt: new Date(),
    });

    try {
      // resolveTenantKey(), not organizationId directly — billing is scoped
      // per-user by default (see ReservationService.resolveTenantKey's own
      // comment); a purchased plan's credits land in the wallet keyed by
      // userId, not organizationId, so reserving against organizationId
      // directly always misses a real balance and hits Insufficient Balance
      // regardless of what was actually purchased.
      await this.reservations.reserve(this.reservations.resolveTenantKey(organizationId, userId), userId, creditRequestId, session._id.toString());
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === HttpStatus.PAYMENT_REQUIRED) {
        session.status = 'error';
        session.errorMessage = 'You’ve run out of HaiVE credits, so the call copilot couldn’t start.';
        session.endedAt = new Date();
        await session.save();
        throw err;
      }
      // Billing itself being unavailable doesn't take the copilot away mid-sale; it is loud in the log.
      this.logger.error(`Call copilot billing reserve failed for session ${session._id} (proceeding): ${(err as Error).message}`);
    }

    await this.describeContext(session, customer);
    return session;
  }

  /** Brings a call the caller holds in memory up to what is saved, without marking anything as changed.
   * Never while something else may be working on the same object: parts, analysis and ending each read their own copy. */
  private async refresh(session: CallSessionDocument, saved?: CallSessionDocument | null): Promise<void> {
    const current = saved ?? (await this.sessionModel.findById(session._id).exec());
    if (current) session.init(current.toObject() as never);
  }

  /** A live call the same person reconnects to. Null when it isn't theirs. */
  async resumeSession(organizationId: string, userId: string, sessionId: string): Promise<CallSessionDocument | null> {
    if (!isValidObjectId(sessionId)) return null;
    return this.sessionModel.findOne({ _id: sessionId, organizationId, userId, source: 'live' }).exec();
  }

  /** One audio part of a live call. Safe to send again, twice at once, late or out of order:
   *
   * 1. The audio is stored and its line added to the call in one atomic write that only
   *    lands if that part number isn't there yet, kept in part order by the database.
   * 2. Its words are filled in, one part of a call at a time.
   *
   * So a repeated part changes nothing (or gets its missing words another try), and no
   * write ever replaces the whole transcript another part is being added to.
   *
   * Returns `transcript` (empty for a genuinely quiet part) AND `transcribeFailed`, so a
   * real outage is shown while the call is live instead of looking like silence. Throws
   * AudioPartError when the part can't belong to this call. */
  async appendAudioSegment(session: CallSessionDocument, sequence: number, audioBuffer: Buffer, mimeType: string, languageCode: string): Promise<AudioPartResult> {
    if (!Number.isInteger(sequence) || sequence < 0 || sequence > MAX_PART_SEQUENCE) throw new AudioPartError('A moment of audio arrived without a valid number and was not added.');
    if (!audioBuffer.length) throw new AudioPartError('A moment of audio arrived empty and was not added.');
    if (audioBuffer.length > MAX_PART_BYTES) throw new AudioPartError('A moment of audio was too large and was not added.');

    const stored = await this.storePart(session, sequence, audioBuffer, mimeType, languageCode);

    // A part arrives every few seconds for as long as the call is live,
    // quiet stretches included. A dropped call stops sending, so its hold
    // still expires and is released.
    await this.keepHold(session);

    const result = await this.parts.run(session._id.toString(), () => this.transcribePart(session, sequence, languageCode, { content: audioBuffer, mimeType }));
    return stored === 'duplicate' ? { ...result, duplicate: true } : result;
  }

  private async hasPart(session: CallSessionDocument, sequence: number): Promise<boolean> {
    return !!(await this.sessionModel.exists({ _id: session._id, 'transcript.sequence': sequence }));
  }

  private async storePart(session: CallSessionDocument, sequence: number, audio: Buffer, mimeType: string, languageCode: string): Promise<'stored' | 'duplicate'> {
    if (await this.hasPart(session, sequence)) return 'duplicate';
    const sessionId = session._id.toString();
    const audioFileId = await this.gridFs.upload(AUDIO_BUCKET, `${sessionId}-${sequence}.${partExtension(mimeType)}`, audio, {
      organizationId: session.organizationId,
      sessionId,
      sequence,
      mimeType,
    });
    const now = new Date();
    const part = { sequence, text: '', audioFileId, recordedAt: now, transcription: 'pending' };
    const saved = await this.sessionModel
      .findOneAndUpdate(
        { _id: session._id, organizationId: session.organizationId, status: 'active', finalizingAt: null, 'transcript.sequence': { $ne: sequence } },
        { $push: { transcript: { $each: [part], $sort: { sequence: 1 } } }, $set: { lastPartAt: now, languageCode } },
        { new: true },
      )
      .exec();
    if (saved) return 'stored';
    // The same part landed first from another connection, or the call is over: this copy of the audio isn't needed.
    await this.gridFs.delete(AUDIO_BUCKET, audioFileId).catch((err: Error) => this.logger.warn(`Unused call part ${audioFileId} not removed: ${err.message}`));
    if (await this.hasPart(session, sequence)) return 'duplicate';
    throw new AudioPartError('The call had already ended, so the last moment of audio wasn’t added to it.');
  }

  /** Fills in one stored part's words. A part that already has them is left alone (never transcribed twice). */
  private async transcribePart(session: CallSessionDocument, sequence: number, languageCode: string, audio?: { content: Buffer; mimeType: string }): Promise<AudioPartResult> {
    const current = await this.sessionModel.findOne({ _id: session._id }, { transcript: { $elemMatch: { sequence } } }).exec();
    const part = current?.transcript[0];
    if (!part) return { transcript: '', transcribeFailed: true };
    // No state: a part from before states were kept, finished then.
    if (!part.transcription || part.transcription === 'done') return { transcript: part.text, transcribeFailed: false };

    let transcript = '';
    let transcribeFailed = false;
    try {
      const content = audio?.content ?? (await this.gridFs.download(AUDIO_BUCKET, part.audioFileId));
      const mimeType = audio?.mimeType ?? partMimeType(content);
      const form = new FormData();
      form.append('audio', content, { filename: `segment.${partExtension(mimeType)}`, contentType: mimeType });
      form.append('languageCode', languageCode);
      const { data } = await firstValueFrom(
        this.http.post<{ transcript: string }>(`${this.pythonAgentUrl}/call-copilot/transcribe`, form, {
          headers: { ...form.getHeaders(), Authorization: `Bearer ${this.usageToken(session)}` },
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        }),
      );
      transcript = data.transcript ?? '';
    } catch (err) {
      // The audio is already safely stored: its words are tried again when the
      // part is re-sent and once more as the call ends. The call goes on.
      transcribeFailed = true;
      this.logger.warn(`Call copilot transcribe failed for session ${session._id} seg ${sequence}: ${(err as Error).message}`);
    }
    await this.sessionModel
      .updateOne(
        { _id: session._id, 'transcript.sequence': sequence },
        { $set: { 'transcript.$.text': transcript, 'transcript.$.transcription': transcribeFailed ? 'failed' : 'done' } },
      )
      .exec();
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

  /** One analysis request. Nothing is saved here: the live path adds the signals
   * atomically beside arriving parts, the upload pipeline (the only writer of its
   * session) saves the document. */
  private async requestAnalysis(session: CallSessionDocument, transcriptWindow: string, mode: 'live' | 'batch'): Promise<AnalyzeResult> {
    const nothing: AnalyzeResult = { skipped: true, events: [], recommendations: [] };
    if (!transcriptWindow.trim()) return nothing;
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
      return data;
    } catch (err) {
      this.logger.warn(`Call copilot analyze failed for session ${session._id}: ${(err as Error).message}`);
      return nothing;
    }
  }

  /** Throttling itself happens on the python-agent side (Redis rate limiter
   * + minimum-new-words gate — see routes/call_copilot.py's own comment);
   * this always calls through and trusts the `skipped` flag back. What is new
   * is every part not yet marked analysed (never "after number N": a late part
   * has a lower number than one already analysed), so a skipped cycle's words
   * keep building toward the threshold and no part is left out. One analysis
   * at a time per call. */
  async maybeAnalyze(session: CallSessionDocument): Promise<AnalyzeResult> {
    const nothing: AnalyzeResult = { skipped: true, events: [], recommendations: [] };
    const key = session._id.toString();
    if (this.analysing.has(key)) return nothing;
    this.analysing.add(key);
    try {
      const current = await this.sessionModel.findById(session._id).exec();
      if (!current || current.status !== 'active' || current.finalizingAt) return nothing;
      const fresh = current.transcript.filter((s) => !s.analyzed && s.text?.trim());
      const result = await this.requestAnalysis(current, fresh.map((s) => s.text).join(' '), 'live');
      if (result.skipped) return result;
      const now = new Date();
      const sequences = fresh.map((s) => s.sequence);
      await this.sessionModel
        .updateOne(
          { _id: session._id },
          {
            $set: { 'transcript.$[part].analyzed': true, ...(result.sentiment ? { sentiment: result.sentiment } : {}) },
            $max: { lastAnalyzedSequence: Math.max(...sequences) },
            $push: {
              events: { $each: result.events.map((e) => ({ ...e, detectedAt: now })) },
              recommendations: { $each: result.recommendations.map((r) => ({ ...r, createdAt: now })) },
            },
          },
          { arrayFilters: [{ 'part.sequence': { $in: sequences } }] },
        )
        .exec();
      return result;
    } finally {
      this.analysing.delete(key);
    }
  }

  /** Upload-pipeline entry point: runs one analysis pass over a fixed
   * transcript window (a chunk of an already-complete transcript, not a
   * "since last time" slice — see CallCopilotUploadService), in batch mode
   * (bypasses the live path's rate-limit interval gate on the python-agent
   * side, since there's no real-time clock to pace against). Does not touch
   * lastAnalyzedSequence — that field is meaningless for a transcript that
   * was never built up incrementally in the first place. */
  async runBatchAnalysisWindow(session: CallSessionDocument, transcriptWindow: string): Promise<AnalyzeResult> {
    const result = await this.requestAnalysis(session, transcriptWindow, 'batch');
    if (!result.skipped) {
      session.sentiment = result.sentiment ?? session.sentiment;
      for (const event of result.events) session.events.push(event as never);
      for (const rec of result.recommendations) session.recommendations.push(rec as never);
      await session.save();
    }
    return result;
  }

  /** Ends the call: waits for its parts, gives parts without words one more try,
   * writes the one-shot summary and settles the credit hold. Follow-up actions are
   * stored for display only — nothing is written back to the CRM automatically (per
   * the confirmed requirement; the salesperson decides what to action). The
   * ONE place the live gateway's call:end, the recovery of a dropped call and the
   * upload pipeline all converge.
   *
   * Only one caller ever does it: the claim below is atomic, so a double "End",
   * two tabs or two servers can't summarise or charge twice. Anyone else gets the
   * call as it now stands (status still 'active' while the first is working).
   * `inactiveSince`: only if no part has arrived since then (recovery).
   * `lastSequence`: the last part the browser recorded, so parts that never arrived are known. */
  async endSession(session: CallSessionDocument, options: { inactiveSince?: Date; lastSequence?: number } = {}): Promise<CallSessionDocument> {
    await this.parts.idle(session._id.toString());
    const now = new Date();
    const claimed = await this.sessionModel
      .findOneAndUpdate(
        {
          _id: session._id,
          status: { $in: ['active', 'processing'] },
          $or: [{ finalizingAt: null }, { finalizingAt: { $lt: new Date(now.getTime() - FINALIZE_ABANDONED_AFTER_MS) } }],
          ...(options.inactiveSince ? { lastPartAt: { $lt: options.inactiveSince } } : {}),
        },
        { $set: { finalizingAt: now } },
        { new: true },
      )
      .exec();
    if (!claimed) {
      await this.refresh(session);
      return session;
    }

    // The summary can take minutes, after the last audio segment.
    await this.keepHold(claimed);
    await this.finishTranscription(claimed);
    const missing = claimed.source === 'live' ? missingParts(claimed, options.lastSequence) : [];
    if (missing.length) {
      this.logger.warn(`Call copilot session ${claimed._id} ended with ${missing.length} part(s) that never arrived: ${missing.slice(0, 20).join(', ')}`);
      claimed.missingParts = missing;
    }
    await this.summarize(claimed, this.usageToken(claimed, true));

    claimed.status = 'ended';
    claimed.endedAt = options.inactiveSince ? (claimed.lastPartAt ?? new Date()) : new Date();
    claimed.finalizingAt = undefined;
    await claimed.save();
    await this.refresh(session, claimed);

    try {
      await this.reservations.settle(claimed.creditRequestId);
    } catch (err) {
      this.logger.error(`Call copilot billing settle failed for session ${claimed._id}: ${(err as Error).message}`);
    }

    // Fire-and-forget — indexing must never add latency to the "End Call"
    // response the live salesperson is actively waiting on, nor block the
    // upload pipeline's own already-async completion.
    void this.indexSession(session, callTranscript(session)).catch((err) =>
      this.logger.warn(`Call copilot Qdrant indexing failed for session ${session._id}: ${(err as Error).message}`),
    );

    return session;
  }

  /** Parts saved without their words (a transcription outage, a server that stopped part-way), from the stored audio. */
  private async finishTranscription(session: CallSessionDocument): Promise<void> {
    const missing = session.transcript.filter((s) => s.transcription === 'pending' || s.transcription === 'failed').map((s) => s.sequence);
    if (!missing.length || !session.languageCode) return;
    let failures = 0;
    for (const sequence of missing.slice(0, MAX_RETRANSCRIBE_AT_END)) {
      const { transcribeFailed } = await this.transcribePart(session, sequence, session.languageCode);
      // Still down: the person is waiting for their summary.
      if (transcribeFailed && ++failures >= 3) break;
    }
    await this.refresh(session);
  }

  /** The end-of-call summary. A failure is kept on the call in words (and can be run again): a call without its summary never looks finished. */
  private async summarize(session: CallSessionDocument, token: string): Promise<void> {
    try {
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
            fullTranscript: callTranscript(session),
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
      session.summaryError = undefined;
    } catch (err) {
      this.logger.warn(`Call copilot summarize failed for session ${session._id}: ${(err as Error).message}`);
      session.summaryError = 'The call is saved, but its summary couldn’t be written. You can try again.';
    }
  }

  /** "Try again" on a call whose summary failed: its own credit hold, since the call's was settled when it ended. */
  async retrySummary(session: CallSessionDocument): Promise<CallSessionDocument> {
    const current = await this.sessionModel.findById(session._id).exec();
    if (current?.status !== 'ended' || !current.summaryError) throw new BadRequestException('This call’s summary doesn’t need to be written again.');
    const now = new Date();
    const claimed = await this.sessionModel
      .findOneAndUpdate(
        { _id: session._id, status: 'ended', $or: [{ finalizingAt: null }, { finalizingAt: { $lt: new Date(now.getTime() - FINALIZE_ABANDONED_AFTER_MS) } }] },
        { $set: { finalizingAt: now } },
        { new: true },
      )
      .exec();
    if (!claimed) throw new ConflictException('This call’s summary is already being written.');
    try {
      await this.withUsage(claimed, 'call summary', async (token) => {
        await this.summarize(claimed, token);
        if (claimed.summaryError) throw new BadGatewayException(claimed.summaryError);
      });
    } finally {
      claimed.finalizingAt = undefined;
      await claimed.save();
    }
    return claimed;
  }

  /** AI work done after the call's own hold is settled (the review, its narration, a summary
   * run again): with metering on it takes a hold of its own and is charged by its real usage;
   * with metering off it is only recorded against the call. */
  private withUsage<T>(session: CallSessionDocument, label: string, work: (token: string) => Promise<T>): Promise<T> {
    if (!this.meteringEnabled) return work(this.usageToken(session));
    return this.reservations.metered(session.organizationId, session.userId, `${label} ${session._id.toString()}`, (requestId) =>
      work(this.bridgeToken(session.userId, session.organizationId, { executionId: requestId, billable: true })),
    );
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
      const summaryText = [session.headline, ...session.summaryPoints, ...session.keyTakeaways].filter(Boolean).join('\n');
      const category = recordingCategory(session);
      const { data } = await this.withUsage(session, 'call review', (token) => firstValueFrom(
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
      ));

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
      ({ data } = await this.withUsage(session, 'coach narration', (token) => firstValueFrom(
        this.http.post<{ sections?: { id: string; title?: string; text: string }[] }>(
          `${this.pythonAgentUrl}/call-copilot/voice-script`,
          { sessionId: session._id.toString(), languageCode, sections: english },
          { headers: { Authorization: `Bearer ${token}` }, timeout: NARRATION_TIMEOUT_MS },
        ),
      )));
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
