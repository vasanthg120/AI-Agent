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
import { coachingBrief, coachingHistory, coachState, type CoachState, type EarlierCall } from './coaching-brief';
import { CallSessionDocument } from './schemas/call-session.schema';

// The AI Coach as a conversation about one reviewed call ("Coach me" on the AI
// Coach tab, and the Ask Haive tab). The coach works from a ranked coaching
// brief of the saved review (coaching-brief.ts), the salesperson's earlier
// reviewed calls and what this conversation has already covered, and python-agent
// (app/agent/call_discussion.py) decides what kind of reply the person needs:
// one or two points to start, an example, a role-play, the complete review.
// Every quote is checked against the transcript there.
//
// One thread per person per call (collection call_discussions), so a manager
// and the salesperson each keep their own conversation about the same call,
// and coming back to the call carries on where it stopped. Each reply is one
// AI call, billed to the person asking (reserve, settle, release). Asking for
// the opening coaching again replays the one already given: no second AI call.

export const CALL_DISCUSSIONS = 'call_discussions';
const KEEP_MESSAGES = 40;
const HISTORY_SENT = 10;
/** A long earlier answer (a full review, an email) is cut to this in the history sent with a question. */
const HISTORY_CHARS = 700;
const EARLIER_CALLS = 10;
const DISCUSS_TIMEOUT_MS = 90_000;
/**
 * What "Coach me" says. 2 (2026-12-01): three lines — what you missed, what to change, what to do next.
 * An opening of an older format, or in another language, is written afresh rather than replayed.
 */
export const OPENING_FORMAT = 2;

export interface DiscussionCitation {
  lineId: string;
  quote: string;
  at: number | null;
  speaker: string;
}

export type CoachIntent =
  | 'opening'
  | 'quick'
  | 'explain'
  | 'improve'
  | 'moment'
  | 'challenge'
  | 'roleplay'
  | 'full_review'
  | 'skill'
  | 'progress'
  | 'praise'
  | 'score'
  | 'draft'
  | 'general';

export interface DiscussionMessage {
  role: 'user' | 'assistant';
  text: string;
  at: Date;
  citations?: DiscussionCitation[];
  followUps?: string[];
  warnings?: string[];
  grounded?: string;
  // The coach's side (assistant messages):
  /** What is said aloud: a few plain sentences, never the lists and headings on screen. */
  spoken?: string;
  intent?: CoachIntent;
  /** The brief's insights this reply was about (so they aren't repeated unasked). */
  insightIds?: string[];
  /** Their skills, remembered for coaching on this person's later calls. */
  skills?: string[];
  mentionsScore?: boolean;
  /** The coach asked the person something and is waiting for the answer. */
  awaitsReply?: boolean;
  roleplay?: 'none' | 'start' | 'continue' | 'end';
  // The person's side:
  byVoice?: boolean;
  // An opening: the language it was written in, and its format (OPENING_FORMAT).
  language?: string;
  format?: number;
}

/** The opening already given in this language (and the current format), if any: replayed, never written twice. */
export function openingFor(messages: DiscussionMessage[], language = 'en'): DiscussionMessage | undefined {
  return [...messages]
    .reverse()
    .find((m) => m.role === 'assistant' && m.intent === 'opening' && (m.format ?? 1) >= OPENING_FORMAT && (m.language ?? 'en') === language);
}

export interface CallDiscussion {
  sessionId: string;
  messages: DiscussionMessage[];
  // Things worth asking first, from this call's own review.
  starters: string[];
  state: { roleplayActive: boolean; hasOpening: boolean };
}

type Doc = Record<string, any>;

const score10 = (n: unknown) => (typeof n === 'number' && n > 0 ? Math.round(n * 10) / 10 : null);

/** The first things offered to ask about a call: from what its review actually found, worded for whoever is asking. */
export function starterQuestions(session: Doc, employeeName: string, askerIsSalesperson: boolean): string[] {
  const brief = coachingBrief(session);
  const who = employeeName || 'the salesperson';
  const objection = brief.insights.find((x) => x.kind === 'objection' && x.tone === 'improve');
  const objectionWords = objection?.text.match(/"([^"]{3,60})"/)?.[1];
  const out: string[] = [];
  if (askerIsSalesperson) {
    if (objectionWords) out.push(`How should I have handled “${objectionWords}”?`);
    else if (brief.insights.some((x) => x.tone === 'improve')) out.push('What should I have done differently?');
    if (brief.insights.some((x) => x.tone === 'positive')) out.push('What did I do well?');
    out.push('Practise it with me — you be the customer.');
    if (!brief.missing) out.push('Give me the complete review.');
    out.push('Draft a follow-up email to the customer.');
  } else {
    if (brief.insights.some((x) => x.tone === 'improve')) out.push(`What should ${who} work on first?`);
    if (brief.scoreOutOf10 !== null) out.push(`Why did ${who} get ${brief.scoreOutOf10}/10?`);
    if (objectionWords) out.push('How should the objection have been handled? Give me the exact words.');
    out.push('Was the customer interested?');
    out.push(`Write a coaching plan for ${who} from this call.`);
    out.push('Draft a follow-up email to the customer.');
  }
  return out.slice(0, 5);
}

interface CoachReply {
  answer: string;
  spoken?: string;
  citations: DiscussionCitation[];
  followUps: string[];
  warnings: string[];
  grounded: string;
  intent?: CoachIntent;
  insightIds?: string[];
  skills?: string[];
  mentionsScore?: boolean;
  awaitsReply?: boolean;
  roleplay?: 'none' | 'start' | 'continue' | 'end';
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

  private view(caller: JwtPayload, session: CallSessionDocument, messages: DiscussionMessage[], name: string): CallDiscussion {
    const state = coachState(messages);
    return {
      sessionId: session._id.toString(),
      messages,
      starters: starterQuestions(session.toObject?.() ?? session, name, caller.sub === String(session.userId)),
      state: { roleplayActive: state.roleplayActive, hasOpening: state.hasOpening },
    };
  }

  /** The caller's conversation about this call (empty to start), with questions to start from. */
  async thread(caller: JwtPayload, session: CallSessionDocument): Promise<CallDiscussion> {
    const [doc, name] = await Promise.all([this.threads.findOne({ sessionId: session._id.toString(), userId: caller.sub }), this.employeeName(session)]);
    return this.view(caller, session, (doc?.messages ?? []) as DiscussionMessage[], name);
  }

  async clear(caller: JwtPayload, session: CallSessionDocument): Promise<CallDiscussion> {
    await this.threads.deleteOne({ sessionId: session._id.toString(), userId: caller.sub });
    return this.thread(caller, session);
  }

  /** One question and the coach's reply, added to the caller's conversation about this call. */
  async ask(caller: JwtPayload, session: CallSessionDocument, question: string, opts: { byVoice?: boolean; language?: string; now?: Date } = {}): Promise<CallDiscussion> {
    const text = question.trim();
    if (!text) throw new BadRequestException('Ask a question about the call.');
    const now = opts.now ?? new Date();
    const asked: DiscussionMessage = { role: 'user', text: text.slice(0, 2000), at: now, ...(opts.byVoice ? { byVoice: true } : {}) };
    // The reply comes in the language picked for the AI Coach, whatever language the question was typed in.
    return this.turn(caller, session, { question: asked.text, byVoice: !!opts.byVoice, language: opts.language }, asked);
  }

  /**
   * "Coach me": the opening coaching on this call — the one or two things that
   * matter most, said in a few sentences. Given once per conversation: asking
   * again returns the same opening, with no second AI call.
   */
  async opening(caller: JwtPayload, session: CallSessionDocument, language = 'en'): Promise<CallDiscussion> {
    const doc = await this.threads.findOne({ sessionId: session._id.toString(), userId: caller.sub });
    const messages = (doc?.messages ?? []) as DiscussionMessage[];
    if (openingFor(messages, language)) return this.view(caller, session, messages, await this.employeeName(session));
    return this.turn(caller, session, { question: '', mode: 'opening', language }, null);
  }

  private async turn(
    caller: JwtPayload,
    session: CallSessionDocument,
    ask: { question: string; mode?: 'opening'; language?: string; byVoice?: boolean },
    asked: DiscussionMessage | null,
  ): Promise<CallDiscussion> {
    const lines = transcriptLines(session as never);
    if (lines.length === 0) throw new BadRequestException('This call has no transcript yet, so there’s nothing to coach on.');
    const sessionId = session._id.toString();
    const plain = (session.toObject?.() ?? session) as Doc;
    const [doc, employeeName, earlier] = await Promise.all([
      this.threads.findOne({ sessionId, userId: caller.sub }),
      this.employeeName(session),
      // The same salesperson's reviewed calls from BEFORE this one: what "previous performance" means for this call.
      this.connection
        .collection('call_sessions')
        .find(
          {
            organizationId: session.organizationId,
            userId: session.userId,
            overallScore: { $gt: 0 },
            _id: { $ne: session._id },
            ...(plain.createdAt ? { createdAt: { $lt: new Date(plain.createdAt) } } : {}),
          },
          {
            projection: {
              createdAt: 1,
              overallScore: 1,
              headline: 1,
              'evaluation.version': 1,
              'evaluation.categories.key': 1,
              'evaluation.categories.score': 1,
              'evaluation.categories.assessable': 1,
              'evaluation.challenge.missedOpportunities.kind': 1,
            },
          },
        )
        .sort({ createdAt: -1 })
        .limit(EARLIER_CALLS)
        .toArray(),
    ]);
    const messages = (doc?.messages ?? []) as DiscussionMessage[];
    // The asker's own coaching conversations on those earlier calls: which skills they were about.
    const earlierThreads = earlier.length
      ? await this.threads
          .find({ userId: caller.sub, sessionId: { $in: earlier.map((c) => c._id.toString()) } }, { projection: { 'messages.skills': 1 } })
          .toArray()
      : [];
    const earlierSkills = earlierThreads.map((t) => ((t.messages ?? []) as DiscussionMessage[]).flatMap((m) => m.skills ?? []));

    const state: CoachState = coachState(messages);
    const history = messages.slice(-HISTORY_SENT).map((m) => ({
      role: m.role,
      text: m.text.length > HISTORY_CHARS ? `${m.text.slice(0, HISTORY_CHARS)}…` : m.text,
      ...(m.role === 'assistant' && m.intent ? { intent: m.intent } : {}),
      ...(m.role === 'assistant' && m.roleplay && m.roleplay !== 'none' ? { roleplay: m.roleplay } : {}),
    }));
    const category = recordingCategory(session);
    const askerIsSalesperson = caller.sub === String(session.userId);

    const requestId = randomUUID();
    await this.reservations.reserve(this.reservations.resolveTenantKey(caller.organizationId, caller.sub), caller.sub, requestId, 'call-discussion');
    let reply: CoachReply;
    try {
      const token = this.jwt.sign({ sub: caller.sub, organizationId: caller.organizationId }, { expiresIn: '5m' });
      const { data } = await firstValueFrom(
        this.http.post<CoachReply>(
          `${this.pythonAgentUrl}/call-copilot/discuss`,
          {
            sessionId,
            question: ask.question.slice(0, 2000),
            mode: ask.mode,
            language: ask.language,
            byVoice: !!ask.byVoice,
            lines,
            brief: coachingBrief(plain),
            meta: {
              category,
              categoryLabel: RECORDING_LABEL[category],
              durationSeconds: callDurationSeconds(session as never),
              speakersSeparated: speakersSeparated(session as never),
              employeeName,
              headline: session.headline,
            },
            asker: { isSalesperson: askerIsSalesperson },
            longitudinal: coachingHistory(plain, earlier as EarlierCall[], earlierSkills),
            state,
            history,
            request_id: requestId,
          },
          { headers: { Authorization: `Bearer ${token}` }, timeout: DISCUSS_TIMEOUT_MS },
        ),
      );
      reply = data;
      await this.reservations.settle(requestId);
    } catch (err) {
      await this.reservations.release(requestId);
      const status = (err as AxiosError).response?.status;
      const detail = ((err as AxiosError).response?.data as { detail?: unknown } | undefined)?.detail;
      this.logger.warn(`Call coaching for ${sessionId} failed: ${status ?? ''} ${(err as Error).message}`);
      if (status === 400 && typeof detail === 'string') throw new BadRequestException(detail);
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException('Haive couldn’t answer about this call right now. Please try again in a moment.');
    }

    const answered: DiscussionMessage = {
      role: 'assistant',
      text: reply.answer,
      at: new Date(),
      citations: reply.citations ?? [],
      followUps: reply.followUps ?? [],
      warnings: reply.warnings ?? [],
      grounded: reply.grounded,
      spoken: reply.spoken || undefined,
      intent: ask.mode === 'opening' ? 'opening' : reply.intent,
      ...(ask.mode === 'opening' ? { language: ask.language ?? 'en', format: OPENING_FORMAT } : {}),
      insightIds: reply.insightIds ?? [],
      skills: reply.skills ?? [],
      mentionsScore: !!reply.mentionsScore,
      awaitsReply: !!reply.awaitsReply,
      roleplay: reply.roleplay ?? 'none',
    };
    const added = asked ? [asked, answered] : [answered];
    await this.threads.updateOne(
      { sessionId, userId: caller.sub },
      {
        $setOnInsert: { sessionId, userId: caller.sub, organizationId: caller.organizationId, callOrganizationId: session.organizationId, createdAt: asked?.at ?? new Date() },
        $set: { updatedAt: new Date() },
        $push: { messages: { $each: added, $slice: -KEEP_MESSAGES } },
      } as never,
      { upsert: true },
    );
    return this.view(caller, session, [...messages, ...added].slice(-KEEP_MESSAGES), employeeName);
  }
}
