import { HttpService } from '@nestjs/axios';
import { BadRequestException, HttpException, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectConnection } from '@nestjs/mongoose';
import { AxiosError } from 'axios';
import { randomUUID } from 'crypto';
import { Connection } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ReservationService } from '../billing/reservation.service';
import { TeamScopeService } from '../team-activity/team-scope.service';
import { callDurationSeconds, RECORDING_LABEL, recordingCategory, speakersSeparated, transcriptLines } from './call-intelligence';
import { CallSessionDocument } from './schemas/call-session.schema';

// "Ask Haive about this call": a conversation about one reviewed call, after
// the AI Coach report. The person asks why it scored what it did, what went
// wrong, what to say instead, for a coaching plan or a follow-up email, and
// python-agent answers from the call's own transcript and report
// (app/agent/call_discussion.py), every quote checked against the transcript.
//
// One thread per person per call (collection call_discussions), so a manager
// and the salesperson each keep their own conversation about the same call,
// and coming back to the call carries on where it stopped. Each answer is one
// AI call, billed to the person asking, like every other AI action
// (reserve, settle, release).

export const CALL_DISCUSSIONS = 'call_discussions';
const KEEP_MESSAGES = 40;
const HISTORY_SENT = 10;
const DISCUSS_TIMEOUT_MS = 90_000;

export interface DiscussionCitation {
  lineId: string;
  quote: string;
  at: number | null;
  speaker: string;
}

export interface DiscussionMessage {
  role: 'user' | 'assistant';
  text: string;
  at: Date;
  citations?: DiscussionCitation[];
  followUps?: string[];
  warnings?: string[];
  grounded?: string;
}

export interface CallDiscussion {
  sessionId: string;
  messages: DiscussionMessage[];
  // Questions worth asking first, from this call's own report.
  starters: string[];
}

type Doc = Record<string, any>;

const score10 = (n: unknown) => (typeof n === 'number' && n > 0 ? Math.round(n * 10) / 10 : null);

/**
 * The parts of the saved report worth discussing, small enough to send with every
 * question: the score out of 10 and each category's mark and reason, objections,
 * buying signals, unanswered questions, missed opportunities, concerns, strengths,
 * weaknesses, the verdict and the next steps. A report from before Call
 * Intelligence (no `evaluation`) gives its older fields instead.
 */
export function discussionReport(session: Doc): Record<string, unknown> {
  const e: Doc | undefined = session.evaluation;
  const overall = score10(session.overallScore);
  if (e?.version === 2) {
    const a: Doc = e.analysis ?? {};
    const ch: Doc = e.challenge ?? {};
    const c: Doc = e.conclusion ?? {};
    return {
      scoreOutOf10: overall,
      band: e.bandLabel ?? e.band,
      coveragePercent: e.coverage,
      notAssessableReason: e.assessable ? undefined : e.notAssessableReason,
      categories: (e.categories ?? []).map((x: Doc) => ({
        category: x.label ?? x.key,
        markOutOf10: x.assessable ? x.score : null,
        weight: x.weight,
        reason: x.rationale || x.notAssessableReason || undefined,
        evidence: (x.evidence ?? []).map((q: Doc) => ({ lineId: q.lineId, quote: q.quote, judgement: q.judgement })),
      })),
      callPurpose: e.understanding?.callPurpose,
      customerRequirements: e.understanding?.customerRequirements,
      customerQuestions: (a.customerQuestions ?? []).map((q: Doc) => ({ question: q.question, answered: q.answered, lineId: q.lineId })),
      objections: (a.objections ?? []).map((o: Doc) => ({ objection: o.objection, handling: o.handling, how: o.how, lineId: o.lineId })),
      buyingSignals: (a.buyingSignals ?? []).map((s: Doc) => ({ signal: s.signal, actedOn: s.actedOn, lineId: s.lineId })),
      commitments: (a.commitments ?? []).map((m: Doc) => ({ by: m.by, text: m.text, realistic: m.realistic, lineId: m.lineId })),
      customerSentiment: a.customerSentiment,
      customerEngagement: a.customerEngagement,
      missedOpportunities: (ch.missedOpportunities ?? []).map((m: Doc) => ({ kind: m.kind, text: m.text, betterApproach: m.betterApproach, quote: m.evidence?.quote })),
      seriousConcerns: (ch.seriousConcerns ?? []).map((s: Doc) => ({ kind: s.kind, text: s.text, quote: s.evidence?.quote })),
      expertWouldHaveDone: ch.expertWouldHaveDone,
      outcome: c.outcome,
      verdict: c.verdict,
      strengths: (c.strengths ?? []).map((s: Doc) => s.text),
      weaknesses: (c.weaknesses ?? []).map((w: Doc) => ({ text: w.text, severity: w.severity, impact: w.impact })),
      coaching: c.coaching,
      nextActions: c.nextActions,
      qualityReview: e.qa ? { reviewed: e.qa.reviewed, adjustments: (e.qa.adjustments ?? []).slice(0, 8) } : undefined,
    };
  }
  return {
    scoreOutOf10: overall,
    categories: (session.categoryScores ?? []).map((x: Doc) => ({ category: x.category, markOutOf10: x.score, reason: x.rationale })),
    whatWentWell: session.whatWentWell,
    whatToImprove: session.whatToImprove,
    whatWouldHaveDoneDifferently: session.whatWouldHaveDoneDifferently,
    nextCallFocus: session.nextCallFocus,
    coachingSummary: session.coachingSummary,
    keyMoments: (session.keyMoments ?? []).map((m: Doc) => ({ type: m.momentType, text: m.text, recommendation: m.recommendation })),
  };
}

/** The first questions offered for a call: from what its report actually found. */
export function starterQuestions(session: Doc, employeeName: string): string[] {
  const report = discussionReport(session) as Doc;
  const who = employeeName || 'the salesperson';
  const out: string[] = [];
  if (report.scoreOutOf10 !== null && report.scoreOutOf10 !== undefined) out.push(`Why did ${who} get ${report.scoreOutOf10}/10?`);
  if ((report.objections ?? []).some((o: Doc) => o.handling !== 'well')) out.push('How should the objection have been handled? Give me the exact words.');
  else if ((report.missedOpportunities ?? []).length) out.push('What opportunities were missed?');
  out.push('Was the customer interested?');
  out.push('What should happen next?');
  out.push(`Write a coaching plan for ${who} from this call.`);
  out.push('Draft a follow-up email to the customer.');
  return out.slice(0, 6);
}

@Injectable()
export class CallDiscussionService implements OnModuleInit {
  private readonly logger = new Logger(CallDiscussionService.name);
  private readonly pythonAgentUrl: string;

  constructor(
    @InjectConnection() private connection: Connection,
    private http: HttpService,
    private jwt: JwtService,
    private config: ConfigService,
    private reservations: ReservationService,
    private scopes: TeamScopeService,
  ) {
    this.pythonAgentUrl = this.config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  private get threads() {
    return this.connection.collection(CALL_DISCUSSIONS);
  }

  async onModuleInit(): Promise<void> {
    await this.threads
      .createIndex({ sessionId: 1, userId: 1 }, { unique: true, name: 'one_per_person' })
      .catch((err: Error) => this.logger.warn(`${CALL_DISCUSSIONS} index: ${err.message}`));
  }

  private async employeeName(session: CallSessionDocument): Promise<string> {
    const { ownerName } = await this.scopes.describeOwner(session.organizationId, session.userId);
    return ownerName;
  }

  /** The caller's conversation about this call (empty to start), with questions to start from. */
  async thread(caller: JwtPayload, session: CallSessionDocument): Promise<CallDiscussion> {
    const doc = await this.threads.findOne({ sessionId: session._id.toString(), userId: caller.sub });
    const name = await this.employeeName(session);
    return { sessionId: session._id.toString(), messages: (doc?.messages ?? []) as DiscussionMessage[], starters: starterQuestions(session.toObject?.() ?? session, name) };
  }

  async clear(caller: JwtPayload, session: CallSessionDocument): Promise<CallDiscussion> {
    await this.threads.deleteOne({ sessionId: session._id.toString(), userId: caller.sub });
    return this.thread(caller, session);
  }

  /** One question and its answer, added to the caller's conversation about this call. */
  async ask(caller: JwtPayload, session: CallSessionDocument, question: string, now = new Date()): Promise<CallDiscussion> {
    const text = question.trim();
    if (!text) throw new BadRequestException('Ask a question about the call.');
    const lines = transcriptLines(session as never);
    if (lines.length === 0) throw new BadRequestException('This call has no transcript yet, so there’s nothing to discuss.');
    const sessionId = session._id.toString();
    const [doc, employeeName, previous] = await Promise.all([
      this.threads.findOne({ sessionId, userId: caller.sub }),
      this.employeeName(session),
      this.connection
        .collection('call_sessions')
        .find(
          { organizationId: session.organizationId, userId: session.userId, overallScore: { $gt: 0 }, _id: { $ne: session._id } },
          { projection: { createdAt: 1, overallScore: 1, headline: 1 } },
        )
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    ]);
    const history = ((doc?.messages ?? []) as DiscussionMessage[]).slice(-HISTORY_SENT).map((m) => ({ role: m.role, text: m.text }));
    const plain = (session.toObject?.() ?? session) as Doc;
    const category = recordingCategory(session);

    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(caller.organizationId, caller.sub), caller.sub, requestId, 'call-discussion');
    let answer: { answer: string; citations: DiscussionCitation[]; followUps: string[]; warnings: string[]; grounded: string };
    try {
      const token = this.jwt.sign({ sub: caller.sub, organizationId: caller.organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<typeof answer>(
          `${this.pythonAgentUrl}/call-copilot/discuss`,
          {
            sessionId,
            question: text.slice(0, 2000),
            lines,
            report: discussionReport(plain),
            meta: {
              category,
              categoryLabel: RECORDING_LABEL[category],
              durationSeconds: callDurationSeconds(session as never),
              speakersSeparated: speakersSeparated(session as never),
              employeeName,
              headline: session.headline,
            },
            previous: previous.map((p) => ({ date: new Date(p.createdAt).toISOString().slice(0, 10), score: score10(p.overallScore), headline: p.headline })),
            history,
            request_id: requestId,
          },
          { headers: { Authorization: `Bearer ${token}` }, timeout: DISCUSS_TIMEOUT_MS },
        ),
      );
      answer = data;
      await this.reservations.settle(requestId);
    } catch (err) {
      await this.reservations.release(requestId);
      const status = (err as AxiosError).response?.status;
      const detail = ((err as AxiosError).response?.data as { detail?: unknown } | undefined)?.detail;
      this.logger.warn(`Call discussion for ${sessionId} failed: ${status ?? ''} ${(err as Error).message}`);
      if (status === 400 && typeof detail === 'string') throw new BadRequestException(detail);
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException('Haive couldn’t answer about this call right now. Please try again in a moment.');
    }

    const asked: DiscussionMessage = { role: 'user', text: text.slice(0, 2000), at: now };
    const answered: DiscussionMessage = {
      role: 'assistant',
      text: answer.answer,
      at: new Date(),
      citations: answer.citations ?? [],
      followUps: answer.followUps ?? [],
      warnings: answer.warnings ?? [],
      grounded: answer.grounded,
    };
    await this.threads.updateOne(
      { sessionId, userId: caller.sub },
      {
        $setOnInsert: { sessionId, userId: caller.sub, organizationId: caller.organizationId, callOrganizationId: session.organizationId, createdAt: now },
        $set: { updatedAt: new Date() },
        $push: { messages: { $each: [asked, answered], $slice: -KEEP_MESSAGES } },
      } as never,
      { upsert: true },
    );
    return this.thread(caller, session);
  }
}
