import { axiosClient } from '@/api/axiosClient';
import { getCallCopilotSocket } from '@/api/socketClient';
import { useAuthStore } from '@/stores/authStore';
import { LiveCall, type CallSocket } from './liveCall';

// Waiting on an AI Coach review started from the button: the server allows a
// run 5 minutes (plus a minute's slack before it counts as abandoned).
const COACHING_POLL_MS = 4_000;
const COACHING_WAIT_MS = 6 * 60_000;

export interface CallTranscriptSegment {
  sequence: number;
  text: string;
  audioFileId: string;
  recordedAt: string;
  speaker?: string;
  // An uploaded or phone recording: when the turn starts and ends (seconds into the call).
  startSeconds?: number;
  endSeconds?: number;
}

/** A call's recording for the player (backend recording/call-recording.service.ts). */
export interface CallRecordingInfo {
  // original: the uploaded or phone-call file; joined: a live call's parts as one file;
  // parts: parts that couldn't be joined (played one after another); none: nothing recorded.
  kind: 'original' | 'joined' | 'parts' | 'none';
  fileId: string | null;
  mimeType: string | null;
  durationSeconds: number | null;
  // Where each transcript segment starts, in seconds, keyed by its sequence.
  segmentStarts: Record<string, number>;
  parts: string[];
  note?: string;
}

export interface CallEvent {
  type: 'intent' | 'requirement' | 'objection' | 'pain_point' | 'competitor' | 'budget' | 'timeline' | 'buying_signal' | 'commitment';
  text: string;
  detectedAt?: string;
}

export interface CallRecommendation {
  type: 'say' | 'ask' | 'handle_objection' | 'next_action';
  text: string;
  createdAt?: string;
}

export interface CallFollowUpAction {
  text: string;
  priority: 'high' | 'medium' | 'low';
  owner?: 'salesperson' | 'customer';
}

export type CallOutcome = 'moving_forward' | 'needs_follow_up' | 'objection_raised' | 'no_decision' | 'lost' | 'not_applicable';

export type CallScoreCategory =
  | 'opening_rapport'
  | 'discovery_listening'
  | 'value_communication'
  | 'objection_handling'
  | 'engagement_confidence'
  | 'closing_followup'
  // Call Intelligence's nine (objection_handling is shared with the earlier six).
  | 'discovery'
  | 'listening'
  | 'product_knowledge'
  | 'communication'
  | 'value_proposition'
  | 'trust_building'
  | 'opportunity'
  | 'closure';

export interface CallCategoryScore {
  category: CallScoreCategory;
  score: number;
  rationale: string;
}

export type CallMomentType = 'great_moment' | 'missed_opportunity' | 'buying_signal' | 'risk_signal';

export interface CallKeyMoment {
  momentType: CallMomentType;
  text: string;
  recommendation: string;
  // Only set when the coaching model tied this moment to a specific detected
  // signal — undefined for a moment that isn't anchored to one instant.
  occurredAt?: string;
}

// AI Sales Coach — generated once, after the summary above (see
// CallCopilotService.generateCoaching, NestJS), fire-and-forget so it always
// arrives after (never blocking) call:summary. Flat fields (not nested)
// because that's exactly how they sit on the CallSession document and the
// call:coaching socket payload — CallSessionDetail below picks these up
// directly rather than reshaping the wire response. Absent/empty on any
// session that hasn't been coached yet — old calls show a "Generate Coaching
// Report" button instead (callCopilotService.generateCoaching below).
export interface CoachingReport {
  overallScore?: number;
  categoryScores: CallCategoryScore[];
  whatWentWell: string[];
  whatToImprove: string[];
  whatWouldHaveDoneDifferently: string[];
  nextCallFocus: string[];
  keyMoments: CallKeyMoment[];
  coachingSummary?: string;
  voiceScript?: string;
  // Call Intelligence (calls reviewed from 2026-11): the whole report, the score out of 100 and its band.
  evaluation?: CallEvaluation;
  score100?: number;
  scoreBand?: string;
}

// ---- Performance tab (backend call-copilot/call-performance.ts): saved reviews summed up, scores out of 10 ----

export interface PerformanceTrendPoint {
  start: string;
  label: string;
  calls: number;
  averageScore: number | null;
}

export interface PerformanceCategory {
  key: string;
  label: string;
  average: number;
  calls: number;
}

export interface PerformanceCallItem {
  id: string;
  organizationId: string;
  ownerId: string;
  ownerName: string;
  businessName?: string;
  headline: string;
  createdAt: string;
  kind: 'live' | 'upload' | 'phone';
  score: number | null;
  band: string | null;
  reasons: string[];
  // The viewer's own call (opens with coaching and voice); otherwise opened read-only.
  mine: boolean;
}

export interface PersonPerformance {
  userId: string;
  organizationId: string;
  name: string;
  businessName?: string;
  // The viewer themselves; and whether they are in the viewer's own business (Employee Activity is per business).
  isViewer: boolean;
  sameBusiness: boolean;
  calls: number;
  analysed: number;
  averageScore: number | null;
  previousAverage: number | null;
  change: number | null;
  direction: 'improving' | 'declining' | 'steady' | null;
  // too_few: fewer reviewed calls than limits.minCallsToRank — never ranked or labelled.
  standing: 'high' | 'coaching' | 'steady' | 'too_few';
  rank: number | null;
  successRate: number | null;
  satisfaction: number | null;
  communication: number | null;
  listening: number | null;
  categories: PerformanceCategory[];
  strengths: PerformanceCategory[];
  focus: (PerformanceCategory & { training: string })[];
  recurring: { kind: string; label: string; count: number }[];
  recognition: { sessionId: string; score: number; text: string; createdAt: string }[];
  trend: PerformanceTrendPoint[];
}

export type PerformanceListKey = 'attention' | 'top' | 'negative' | 'unresolved' | 'noFollowUp' | 'recent';

export interface CallPerformance {
  range: { from: string; to: string; previousFrom: string; previousTo: string; bucket: 'day' | 'week' | 'month' };
  overview: {
    calls: number;
    analysed: number;
    averageScore: number | null;
    previousAverage: number | null;
    change: number | null;
    successful: number;
    successRate: number | null;
    highPerformers: number;
    needCoaching: number;
    people: number;
    sentiment: Record<'positive' | 'neutral' | 'negative' | 'mixed' | 'unclear', number>;
    trend: PerformanceTrendPoint[];
  };
  categories: PerformanceCategory[];
  people: PersonPerformance[];
  lists: Record<PerformanceListKey, PerformanceCallItem[]>;
  limits: { minCallsToRank: number; capped: boolean };
}

export interface CallPerformanceParams extends CallTeamFilter {
  dateFrom?: string;
  dateTo?: string;
  kind?: 'live' | 'upload' | 'phone';
  score?: 'good' | 'fair' | 'low';
  department?: string;
}

/** The AI Coach's spoken narration (backend call-copilot/coach-narration.ts): the whole report, section by section. */
export interface CoachNarrationSection {
  id: 'overview' | 'strengths' | 'improvements' | 'skills' | 'concerns' | 'coaching' | 'next_steps';
  title: string;
  text: string;
}

export interface CoachNarration {
  languageCode: string;
  // Changes when the report changes: audio made for one key is never played for another.
  narrationKey: string;
  sections: CoachNarrationSection[];
  // What the voice is sent, in order: each under its limit, never cut mid-sentence.
  parts: { sectionId: CoachNarrationSection['id']; title: string; text: string }[];
  voiceScript: string;
}

// ---- Call Intelligence (python-agent app/agent/call_intelligence.py) ------------------

/** A quote from the call, checked against the transcript: its line, time into the call and speaker. */
export interface EvaluationEvidence {
  lineId: string;
  quote: string;
  at: number | null;
  speaker: string;
  judgement?: 'positive' | 'negative';
}

export interface EvaluationCategory {
  key: CallScoreCategory;
  label: string;
  weight: number;
  assessable: boolean;
  notAssessableReason?: string;
  // 0-10; null when it could not be judged.
  score: number | null;
  rationale: string;
  evidence: EvaluationEvidence[];
}

export interface EvaluationAdjustment {
  category: CallScoreCategory | null;
  from: number | null;
  to: number | null;
  by: 'rule' | 'review';
  reason: string;
}

export type EvaluationOutcome =
  | 'sale_confirmed'
  | 'strong_progress'
  | 'next_step_agreed'
  | 'information_only'
  | 'no_progress'
  | 'lost'
  | 'cut_short'
  | 'not_a_sales_call'
  | 'unclear';

export interface CallEvaluation {
  version: number;
  assessable: boolean;
  notAssessableReason?: string | null;
  // Out of 100, over the categories that could be judged; null when none could.
  score: number | null;
  band: 'exceptional' | 'very_good' | 'good' | 'average' | 'poor' | 'critical' | 'not_assessable';
  bandLabel: string;
  // Share of the scorecard's weight that could be judged (0-100).
  coverage: number;
  lowCoverage?: boolean;
  categories: EvaluationCategory[];
  recording: { category: 'live' | 'upload' | 'phone'; categoryLabel?: string; durationSeconds?: number | null; languageCode?: string | null; speakersSeparated?: boolean; lines?: number; transcriptCut?: boolean };
  understanding: {
    callPurpose: string;
    context: string;
    speakers: { label: string; role: 'agent' | 'customer' | 'other' | 'mixed' | 'unknown'; basis: string }[];
    customerRequirements: string[];
  } | null;
  analysis: {
    customerQuestions: { question: string; answered: 'yes' | 'partly' | 'no'; at: number | null }[];
    objections: { objection: string; handling: 'well' | 'partly' | 'not_handled'; how: string; at: number | null }[];
    buyingSignals: { signal: string; actedOn: boolean; at: number | null }[];
    commitments: { by: 'agent' | 'customer'; text: string; realistic: boolean; at: number | null }[];
    communicationIssues: { kind: string; text: string; at: number | null }[];
    customerEngagement: { level: 'high' | 'medium' | 'low' | 'unclear'; basis: string };
    customerSentiment: { start: string; end: string; basis: string };
  } | null;
  challenge: {
    missedOpportunities: { kind: string; text: string; betterApproach: string; evidence: EvaluationEvidence | null; at: number | null }[];
    seriousConcerns: { kind: string; text: string; evidence: EvaluationEvidence }[];
    expertWouldHaveDone: string[];
  };
  conclusion: {
    outcome?: { result: EvaluationOutcome; explanation: string; performanceVsOutcome: string };
    verdict: string;
    strengths: { text: string; evidence: EvaluationEvidence }[];
    weaknesses: { text: string; severity: 'critical' | 'major' | 'minor'; impact: string; evidence: EvaluationEvidence | null }[];
    coaching: { change: string; how: string; example: string }[];
    nextActions: { text: string; owner: 'agent' | 'customer' | 'manager'; priority: 'high' | 'medium' | 'low'; basis: string }[];
    summaryForAgent: string;
  };
  qa: {
    reviewed: boolean;
    quotesChecked: number;
    quotesDropped: number;
    checks: { check: string; passed: boolean; note: string }[];
    adjustments: EvaluationAdjustment[];
  };
}

// A session is loaded with every coaching field optional (older and still-
// processing sessions have none). The backend writes a report's fields
// together, so once overallScore is there the rest are too.
export function hasCoachingReport(session: Partial<CoachingReport>): session is CoachingReport {
  return session.overallScore !== undefined;
}

export interface CallSummaryResult {
  // Legacy paragraph — only ever populated on a session ended before the
  // structured summary shipped. New sessions leave this empty; render the
  // fields below instead, falling back to this when summaryPoints is empty.
  summary?: string;
  headline?: string;
  outcome?: CallOutcome;
  summaryPoints: string[];
  customerNeeds: string[];
  concernsRaised: string[];
  keyTakeaways: string[];
  followUpActions: CallFollowUpAction[];
  // Why there is no summary, when writing it failed: it can be tried again.
  summaryError?: string;
}

/** A live call's summary, with how much of its audio never arrived. */
export interface LiveCallSummary extends CallSummaryResult {
  missingParts?: number;
}

export interface CallSessionDetail extends CallSummaryResult, Partial<CoachingReport> {
  _id: string;
  organizationId: string;
  userId: string;
  dealId?: string;
  contactId?: string;
  status: 'active' | 'processing' | 'ended' | 'error';
  source: 'live' | 'upload';
  originalRecordingFileId?: string;
  originalFilename?: string;
  contextBlob?: string;
  transcript: CallTranscriptSegment[];
  events: CallEvent[];
  recommendations: CallRecommendation[];
  sentiment?: string;
  endedAt?: string;
  createdAt: string;
  updatedAt?: string;
  // Why processing failed, in words for the user (status 'error').
  errorMessage?: string;
  // Numbers of the live call's audio parts that never reached the server.
  missingParts?: number[];
  // Why the customer's details could not be given to the AI for this call.
  contextError?: string;
  // The recording is saved, so processing can be run again.
  retryable?: boolean;
  // The language it was transcribed in; absent on calls saved before 2026-11-11.
  languageCode?: string;
  // The latest AI Coach run: when it finished, when it started, and why it failed if it did.
  coachingGeneratedAt?: string;
  coachingStartedAt?: string;
  coachingError?: string;
  // Someone else's call, opened from the team view (an admin's, a manager's or
  // the Main Account owner's): who made it, in which business, and read-only.
  readOnly?: boolean;
  ownerName?: string;
  businessName?: string;
}

export type CallSessionSummary = Omit<CallSessionDetail, 'transcript'>;

/** Whose calls: your own (the default) or the team's you may see — one business or person of it. */
export interface CallTeamFilter {
  scope?: 'mine' | 'team';
  organizationId?: string;
  userId?: string;
}

export interface SearchCallSessionsParams extends CallTeamFilter {
  q?: string;
  status?: 'ended' | 'processing' | 'error';
  score?: 'good' | 'fair' | 'low' | 'none';
  dealId?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}

export interface SearchCallSessionsResult {
  items: CallSessionSummary[];
  total: number;
  page: number;
  pageSize: number;
  mode: 'browse' | 'search';
}

export interface CallLibraryStats {
  total: number;
  last7Days: number;
  live: number;
  uploaded: number;
  // Your own calls only.
  avgSentiment?: string | null;
  // The team's calls only: the mean AI Coach score (out of 10) of the scored ones.
  avgScore?: number | null;
  scored?: number;
}

/** Who the team view can show: the businesses and people the caller may look at. */
export interface CallTeamInfo {
  team: boolean;
  acrossBusinesses: boolean;
  businesses: { id: string; name: string; isMain: boolean; isCurrent: boolean }[];
  people: { id: string; name: string; businessId: string; active: boolean; department?: string }[];
}

export interface StartCallParams {
  dealId?: string;
  contactId?: string;
  contextQuery?: string;
}

export interface UploadRecordingParams {
  dealId?: string;
  contactId?: string;
  languageCode: string;
  // How much of the file has gone up (0–1).
  onProgress?: (fraction: number) => void;
}

export interface CallCopilotCallbacks {
  onStarted?: (sessionId: string) => void;
  onContextReady: (contextBlob: string) => void;
  onTranscript: (sequence: number, text: string) => void;
  onAnalysis: (result: { sentiment?: string; events: CallEvent[]; recommendations: CallRecommendation[] }) => void;
  onSummary: (result: LiveCallSummary) => void;
  /** The connection dropped (false) or the call was picked up again (true). Recording goes on either way. */
  onConnection?: (online: boolean) => void;
  // Optional and separate from onSummary — arrives a few seconds later
  // (fire-and-forget on the server, see call-copilot.gateway.ts's onEnd),
  // never blocks or delays the existing summary callback above.
  onCoaching?: (result: CoachingReport) => void;
  onWarning: (message: string) => void;
  onError: (error: Error) => void;
}

export interface CallController {
  sendAudioSegment: (blob: Blob, sequence: number, languageCode: string) => Promise<void>;
  end: () => void;
  disconnect: () => void;
}

interface SessionScopedPayload {
  sessionId?: string;
}

// Every /call-copilot socket event now carries a sessionId (see
// call-copilot.gateway.ts) — required once uploads can process in the
// background on the SAME socket connection a live call or the library page
// might also be using, so events from unrelated sessions don't cross-wire
// into the wrong UI. subscribeToSession is the shared listener-wiring logic
// both startCall (live) and watchUploadProgress (background upload) build on.
function subscribeToSession(
  sessionId: string,
  callbacks: Omit<CallCopilotCallbacks, 'onStarted'>,
): () => void {
  const token = useAuthStore.getState().accessToken ?? '';
  const socket = getCallCopilotSocket(token);
  if (!socket.connected) socket.connect();

  const matches = (payload: SessionScopedPayload) => payload.sessionId === sessionId;

  const onContextReady = (payload: SessionScopedPayload & { contextBlob: string }) => {
    if (matches(payload)) callbacks.onContextReady(payload.contextBlob);
  };
  const onTranscript = (payload: SessionScopedPayload & { sequence: number; text: string }) => {
    if (matches(payload)) callbacks.onTranscript(payload.sequence, payload.text);
  };
  const onAnalysis = (payload: SessionScopedPayload & { sentiment?: string; events: CallEvent[]; recommendations: CallRecommendation[] }) => {
    if (matches(payload)) callbacks.onAnalysis(payload);
  };
  const onSummary = (payload: SessionScopedPayload & CallSummaryResult) => {
    if (matches(payload)) callbacks.onSummary(payload);
  };
  const onCoaching = (payload: SessionScopedPayload & CoachingReport) => {
    if (matches(payload)) callbacks.onCoaching?.(payload);
  };
  const onWarning = (payload: SessionScopedPayload & { message: string }) => {
    if (matches(payload)) callbacks.onWarning(payload.message);
  };
  // call:error is emitted both with a sessionId (a specific session's
  // pipeline failed) and without one (e.g. an unauthenticated socket, or "no
  // active session" for a stale client) — the latter has no session to
  // scope against, so every subscriber sees it rather than none.
  const onErrorEvent = (payload: SessionScopedPayload & { message: string }) => {
    if (!payload.sessionId || matches(payload)) callbacks.onError(new Error(payload.message));
  };

  socket.on('call:contextReady', onContextReady);
  socket.on('call:transcript', onTranscript);
  socket.on('call:analysis', onAnalysis);
  socket.on('call:summary', onSummary);
  socket.on('call:coaching', onCoaching);
  socket.on('call:warning', onWarning);
  socket.on('call:error', onErrorEvent);

  return () => {
    socket.off('call:contextReady', onContextReady);
    socket.off('call:transcript', onTranscript);
    socket.off('call:analysis', onAnalysis);
    socket.off('call:summary', onSummary);
    socket.off('call:coaching', onCoaching);
    socket.off('call:warning', onWarning);
    socket.off('call:error', onErrorEvent);
  };
}

/** One transcript moment an answer about a call rests on, checked against the transcript. */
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
  at: string;
  citations?: DiscussionCitation[];
  followUps?: string[];
  warnings?: string[];
  grounded?: string;
  /** What the coach says aloud: a few plain sentences, never the lists on screen. */
  spoken?: string;
  intent?: CoachIntent;
  /** The coach asked something back and is waiting for the answer. */
  awaitsReply?: boolean;
  roleplay?: 'none' | 'start' | 'continue' | 'end';
  byVoice?: boolean;
  // An opening: the language it is in, and its format (2 = what you missed / what to change / what to do next).
  language?: string;
  format?: number;
}

/** The AI Coach conversation about one call ("Coach me" and Ask Haive): the person's own. */
export interface CallDiscussion {
  sessionId: string;
  messages: DiscussionMessage[];
  starters: string[];
  state?: { roleplayActive: boolean; hasOpening: boolean };
}

/** The coach's opening on a call in this language (three lines: what you missed, what to change, what to do next), if given. */
export function openingOf(thread: CallDiscussion | undefined, language = 'en'): DiscussionMessage | undefined {
  return [...(thread?.messages ?? [])]
    .reverse()
    .find((m) => m.role === 'assistant' && m.intent === 'opening' && (m.format ?? 1) >= 2 && (m.language ?? 'en') === language);
}

export const callCopilotService = {
  async getDiscussion(sessionId: string): Promise<CallDiscussion> {
    const { data } = await axiosClient.get<CallDiscussion>(`/call-copilot/sessions/${sessionId}/discussion`);
    return data;
  },

  async askAboutCall(sessionId: string, question: string, opts: { byVoice?: boolean; language?: string } = {}): Promise<CallDiscussion> {
    const { data } = await axiosClient.post<CallDiscussion>(
      `/call-copilot/sessions/${sessionId}/discussion`,
      { question, ...(opts.byVoice ? { byVoice: true } : {}), ...(opts.language ? { language: opts.language } : {}) },
      { timeout: 120_000 },
    );
    return data;
  },

  /** "Coach me": the opening coaching (given once; asking again replays it at no cost). */
  async startCoaching(sessionId: string, language?: string): Promise<CallDiscussion> {
    const { data } = await axiosClient.post<CallDiscussion>(`/call-copilot/sessions/${sessionId}/discussion/opening`, language ? { language } : {}, {
      timeout: 120_000,
    });
    return data;
  },

  async clearDiscussion(sessionId: string): Promise<CallDiscussion> {
    const { data } = await axiosClient.delete<CallDiscussion>(`/call-copilot/sessions/${sessionId}/discussion`);
    return data;
  },

  async listSessions(): Promise<CallSessionSummary[]> {
    const { data } = await axiosClient.get<CallSessionSummary[]>('/call-copilot/sessions');
    return data;
  },

  async searchSessions(params: SearchCallSessionsParams): Promise<SearchCallSessionsResult> {
    const { data } = await axiosClient.get<SearchCallSessionsResult>('/call-copilot/sessions/search', { params });
    return data;
  },

  async getStats(filter: CallTeamFilter = {}): Promise<CallLibraryStats> {
    const { data } = await axiosClient.get<CallLibraryStats>('/call-copilot/sessions/stats', { params: filter });
    return data;
  },

  async getTeam(): Promise<CallTeamInfo> {
    const { data } = await axiosClient.get<CallTeamInfo>('/call-copilot/team');
    return data;
  },

  async getSession(sessionId: string): Promise<CallSessionDetail> {
    const { data } = await axiosClient.get<CallSessionDetail>(`/call-copilot/sessions/${sessionId}`);
    return data;
  },

  // "Try again" for a recording whose transcription failed — the server
  // reprocesses the copy it already saved; the call returns to 'processing'.
  // `languageCode` is only needed for a call saved before its language was kept.
  async retrySession(
    sessionId: string,
    languageCode?: string,
  ): Promise<{ sessionId: string; status: CallSessionDetail['status'] }> {
    const { data } = await axiosClient.post<{ sessionId: string; status: CallSessionDetail['status'] }>(
      `/call-copilot/sessions/${sessionId}/retry`,
      languageCode ? { languageCode } : {},
    );
    return data;
  },

  /** Writes the summary of an ended call again, when it failed the first time. */
  async retrySummary(sessionId: string): Promise<CallSessionDetail> {
    const { data } = await axiosClient.post<CallSessionDetail>(`/call-copilot/sessions/${sessionId}/summary`, {}, { timeout: 180_000 });
    return data;
  },

  // "Generate coaching report" for a call with no report. The server starts the
  // review in the background (a long call takes over a minute — more than a
  // proxy holds one request open), so this waits on the session until the
  // report is saved or the run's failure is.
  async generateCoaching(sessionId: string): Promise<CoachingReport> {
    const { data } = await axiosClient.post<{ status: 'generating'; startedAt: string } | CoachingReport>(
      `/call-copilot/sessions/${sessionId}/coach`,
    );
    // A backend older than this answers with the finished report itself.
    if (!('startedAt' in data)) return data;
    const startedAt = new Date(data.startedAt).getTime();
    const deadline = Date.now() + COACHING_WAIT_MS;
    let failedChecks = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, COACHING_POLL_MS));
      let session: CallSessionDetail;
      try {
        session = await callCopilotService.getSession(sessionId);
        failedChecks = 0;
      } catch (err) {
        // A blip while waiting doesn't stop the review on the server.
        if (++failedChecks >= 5) throw err;
        continue;
      }
      if (session.coachingGeneratedAt && new Date(session.coachingGeneratedAt).getTime() >= startedAt) {
        return session as CoachingReport;
      }
      if (session.coachingError && session.coachingStartedAt && new Date(session.coachingStartedAt).getTime() === startedAt) {
        throw new Error(session.coachingError);
      }
    }
    throw new Error('The AI Coach is still reviewing this call. Its report will appear in Call Library when it’s ready.');
  },

  // The AI Coach's complete spoken narration of this call's report in the
  // chosen language: every section, in parts the caller speaks in order via
  // voiceService.speak(part.text, languageCode). Other languages are rewritten
  // natively once per report (cached server-side per language and report).
  // The Performance tab: the AI Coach's saved reviews summed up for a period (no AI is run).
  async getPerformance(params: CallPerformanceParams): Promise<CallPerformance> {
    const { data } = await axiosClient.get<CallPerformance>('/call-copilot/performance', {
      params: { ...params, utcOffsetMinutes: -new Date().getTimezoneOffset() },
    });
    return data;
  },

  async getCoachNarration(sessionId: string, languageCode: string): Promise<CoachNarration> {
    const { data } = await axiosClient.post<Partial<CoachNarration>>(`/call-copilot/sessions/${sessionId}/voice-script`, { languageCode });
    // A backend from before the full narration answers with its short script only: that is spoken, as one part.
    if (!data.parts?.length && data.voiceScript) {
      const part = { sectionId: 'overview' as const, title: 'AI Coach report', text: data.voiceScript };
      return { languageCode, narrationKey: '', sections: [{ id: part.sectionId, title: part.title, text: part.text }], parts: [part], voiceScript: data.voiceScript };
    }
    return data as CoachNarration;
  },

  // Deliberately NOT a plain URL string for an <audio src="..."> to hit
  // directly — this route sits behind JwtAuthGuard, and a native <audio>/
  // <img> element's browser-issued request carries no Authorization header
  // at all (axiosClient's interceptor is the ONLY thing that attaches the
  // bearer token, and only for requests actually made through axios). Same
  // fix voiceService.speak() already uses for its own protected audio
  // response: fetch via axiosClient with responseType:'blob' (properly
  // authenticated), let the caller turn that into an object URL.
  async getAudioBlob(sessionId: string, fileId: string): Promise<Blob> {
    const { data } = await axiosClient.get(`/call-copilot/sessions/${sessionId}/audio/${fileId}`, { responseType: 'blob' });
    return data as Blob;
  },

  /** The whole call as one recording (a live call's parts joined on the server), its length and where each line starts. */
  async getRecording(sessionId: string): Promise<CallRecordingInfo> {
    const { data } = await axiosClient.get<CallRecordingInfo>(`/call-copilot/sessions/${sessionId}/recording`, { timeout: 120_000 });
    return data;
  },

  /** Uploads a pre-recorded call; responds once the session is created and
   * background processing has started (NOT once processing finishes — that
   * arrives later via watchUploadProgress on the same socket the live path
   * uses). Multipart, matching every other file-upload service in this app. */
  async uploadRecording(file: File, params: UploadRecordingParams): Promise<{ sessionId: string; status: string }> {
    const form = new FormData();
    form.append('audio', file);
    if (params.dealId) form.append('dealId', params.dealId);
    if (params.contactId) form.append('contactId', params.contactId);
    form.append('languageCode', params.languageCode);
    const { data } = await axiosClient.post<{ sessionId: string; status: string }>('/call-copilot/sessions/upload', form, {
      onUploadProgress: (e) => {
        if (params.onProgress && e.total) params.onProgress(Math.min(1, e.loaded / e.total));
      },
    });
    return data;
  },

  /** Subscribes to an upload's background processing progress, for a
   * sessionId already returned by uploadRecording — a known id up front, so
   * (unlike startCall below) there's no call:started race to resolve first. */
  watchUploadProgress(sessionId: string, callbacks: Omit<CallCopilotCallbacks, 'onStarted'>): () => void {
    return subscribeToSession(sessionId, callbacks);
  },

  /** Opens the /call-copilot socket, starts a session, and returns a
   * controller for sending audio segments and ending the call — mirrors
   * chatService.streamReply's shape (a socket wrapped in a small imperative
   * controller) but for a whole call session's lifetime instead of one
   * turn. */
  startCall(params: StartCallParams, callbacks: CallCopilotCallbacks): CallController {
    const socket = getCallCopilotSocket(useAuthStore.getState().accessToken ?? '');
    let unsubscribe: (() => void) | null = null;
    // Before the call exists, every refusal is about starting it.
    const onStartError = (payload: { message: string; sessionId?: string }) => {
      if (!call.id && !payload.sessionId) callbacks.onError(new Error(payload.message));
    };
    const call = new LiveCall(socket as unknown as CallSocket, params, {
      onStarted: (sessionId) => {
        callbacks.onStarted?.(sessionId);
        // Registered synchronously here: socket.io hands over a connection's messages in the order
        // they arrived, so this catches call:contextReady, sent straight after call:started.
        unsubscribe = subscribeToSession(sessionId, {
          ...callbacks,
          onSummary: (result) => {
            call.close();
            callbacks.onSummary(result);
          },
          onError: (err) => {
            // A reconnect refused because the sign-in was being renewed: the call reconnects by itself.
            if (err.message !== 'Unauthorized') callbacks.onError(err);
          },
        });
      },
      onConnection: callbacks.onConnection,
      onTranscript: callbacks.onTranscript,
      onError: callbacks.onError,
    });
    socket.on('call:error', onStartError);

    return {
      async sendAudioSegment(blob: Blob, sequence: number, languageCode: string) {
        call.add(sequence, { audio: await blob.arrayBuffer(), mimeType: blob.type || 'audio/webm', languageCode });
      },
      end() {
        call.end();
      },
      disconnect() {
        call.close();
        socket.off('call:error', onStartError);
        unsubscribe?.();
      },
    };
  },
};
