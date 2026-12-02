// The AI Coach's working knowledge of one call: the saved review turned into a
// small, ranked coaching brief, the salesperson's earlier reviewed calls turned
// into facts it may compare with, and what the conversation has already
// covered. All of it is worked out here, in code, from what is stored. The
// model (python-agent app/agent/call_discussion.py) gets this instead of the
// whole report on every question, so it can pick the one or two things that
// matter, not re-read the review aloud.
//
// Nothing here calls AI and nothing is invented: every insight is a finding of
// the saved review, every earlier figure is an average of saved reviews, and a
// comparison is only offered when there are enough earlier calls to make one.

type Doc = Record<string, any>;

export const BRIEF_VERSION = 1;

/** Earlier reviewed calls needed before the coach may talk about a trend. */
export const MIN_EARLIER_CALLS = 2;

export const SKILL_LABEL: Record<string, string> = {
  discovery: 'Requirement understanding and discovery',
  listening: 'Active listening and engagement',
  product_knowledge: 'Product and service knowledge',
  communication: 'Communication and clarity',
  objection_handling: 'Objection handling',
  value_proposition: 'Persuasion and value proposition',
  trust_building: 'Customer relationship and trust',
  opportunity: 'Buying signals and opportunities',
  closure: 'Call closure and next steps',
  // The earlier AI Coach's six.
  opening_rapport: 'Opening and rapport',
  discovery_listening: 'Discovery and listening',
  value_communication: 'Value communication',
  engagement_confidence: 'Engagement and confidence',
  closing_followup: 'Closing and follow-up',
};

/** The skill a missed opportunity belongs to. */
const MISSED_SKILL: Record<string, string> = {
  unanswered_question: 'product_knowledge',
  missed_buying_signal: 'opportunity',
  unhandled_objection: 'objection_handling',
  missing_follow_up: 'closure',
  value_not_explained: 'value_proposition',
  no_meaningful_outcome: 'closure',
};

export const MISSED_LABEL: Record<string, string> = {
  unanswered_question: 'a customer question left unanswered',
  missed_buying_signal: 'a missed buying signal',
  unhandled_objection: 'an objection not handled',
  missing_follow_up: 'no follow-up set',
  value_not_explained: 'the value not explained',
  no_meaningful_outcome: 'no real outcome from the call',
};

// How much each kind of finding matters when choosing what to coach on first.
const MISSED_PRIORITY: Record<string, number> = {
  missed_buying_signal: 75,
  unhandled_objection: 72,
  missing_follow_up: 65,
  no_meaningful_outcome: 62,
  value_not_explained: 60,
  unanswered_question: 58,
};
const SEVERITY_PRIORITY: Record<string, number> = { critical: 85, major: 70, minor: 45 };

export interface CoachingInsight {
  /** Stable within one review: s1 (strength), w1 (weakness), o1 (objection), q1 (question), m1 (missed), c1 (concern), b1 (buying signal), x1 (communication), k:<skill>. */
  id: string;
  tone: 'positive' | 'improve';
  kind: 'strength' | 'weakness' | 'objection' | 'question' | 'missed' | 'concern' | 'signal' | 'communication' | 'skill';
  skill: string | null;
  /** 0–100: how much it matters to coach on. */
  priority: number;
  text: string;
  /** A better way to handle it, where the review gives one. */
  better?: string;
  at: number | null;
  lineId?: string;
  quote?: string;
}

export interface CoachingSkill {
  key: string;
  label: string;
  /** Out of 10; null when the call gave no fair chance to judge it. */
  mark: number | null;
  weight?: number;
  reason?: string;
}

export interface CoachingBrief {
  version: number;
  /** No review saved on the call at all. */
  missing: boolean;
  /** Reviewed before Call Intelligence (the earlier, gentler AI Coach). */
  legacy: boolean;
  assessable: boolean;
  notAssessableReason?: string;
  scoreOutOf10: number | null;
  band?: string;
  coverage?: number;
  lowCoverage?: boolean;
  verdict?: string;
  outcome?: string;
  customer?: { purpose?: string; requirements?: string[]; engagement?: string; sentiment?: string };
  skills: CoachingSkill[];
  /** Most important first. */
  insights: CoachingInsight[];
  tips: { change: string; how?: string; example?: string }[];
  nextActions: string[];
  expertWouldHaveDone: string[];
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const score10 = (n: unknown): number | null => (typeof n === 'number' && n > 0 ? Math.round(n * 10) / 10 : null);
const list = <T = Doc>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

function evidenceOf(item: Doc): Pick<CoachingInsight, 'at' | 'lineId' | 'quote'> {
  const ev: Doc = item.evidence ?? {};
  const quote = text(ev.quote) || undefined;
  return {
    at: num(ev.at) ?? num(item.at),
    lineId: text(ev.lineId) || text(item.lineId) || undefined,
    quote,
  };
}

/** Two findings about the same moment are one thing to coach on: keep the more important, borrow the other's better approach. */
function dedupe(insights: CoachingInsight[]): CoachingInsight[] {
  const kept: CoachingInsight[] = [];
  const sorted = [...insights].sort((a, b) => b.priority - a.priority);
  for (const insight of sorted) {
    const same = kept.find(
      (k) =>
        k.tone === insight.tone &&
        ((k.lineId && insight.lineId && k.lineId === insight.lineId) || (k.at !== null && insight.at !== null && Math.abs(k.at - insight.at) <= 3)) &&
        (k.skill === insight.skill || !k.skill || !insight.skill),
    );
    if (same) {
      if (!same.better && insight.better) same.better = insight.better;
      if (!same.quote && insight.quote) same.quote = insight.quote;
      if (!same.skill && insight.skill) same.skill = insight.skill;
      continue;
    }
    kept.push({ ...insight });
  }
  return kept;
}

function evaluationBrief(session: Doc, e: Doc): CoachingBrief {
  const analysis: Doc = e.analysis ?? {};
  const challenge: Doc = e.challenge ?? {};
  const conclusion: Doc = e.conclusion ?? {};
  const skills: CoachingSkill[] = list(e.categories).map((c) => ({
    key: c.key,
    label: SKILL_LABEL[c.key] || text(c.label) || c.key,
    mark: c.assessable ? num(c.score) : null,
    weight: num(c.weight) ?? undefined,
    reason: text(c.rationale) || text(c.notAssessableReason) || undefined,
  }));
  const markOf = (key: string | null) => skills.find((s) => s.key === key)?.mark ?? null;

  const insights: CoachingInsight[] = [];
  list(challenge.seriousConcerns).forEach((c, i) => {
    if (!text(c.text)) return;
    insights.push({ id: `c${i + 1}`, tone: 'improve', kind: 'concern', skill: null, priority: 95, text: text(c.text), ...evidenceOf(c) });
  });
  list(conclusion.weaknesses).forEach((w, i) => {
    if (!text(w.text)) return;
    const ev = evidenceOf(w);
    insights.push({
      id: `w${i + 1}`,
      tone: 'improve',
      kind: 'weakness',
      skill: null,
      priority: (SEVERITY_PRIORITY[w.severity] ?? 50) + (ev.quote ? 5 : 0),
      text: [text(w.text), text(w.impact) && `Impact: ${text(w.impact)}`].filter(Boolean).join(' '),
      ...ev,
    });
  });
  list(analysis.objections).forEach((o, i) => {
    if (!text(o.objection)) return;
    const well = o.handling === 'well';
    insights.push({
      id: `o${i + 1}`,
      tone: well ? 'positive' : 'improve',
      kind: 'objection',
      skill: 'objection_handling',
      priority: well ? 65 : o.handling === 'partly' ? 60 : 80,
      text: `Customer objected: "${text(o.objection)}" — ${well ? 'handled well' : o.handling === 'partly' ? 'only partly handled' : 'not handled'}.${text(o.how) ? ` ${text(o.how)}` : ''}`,
      at: num(o.at),
      lineId: text(o.lineId) || undefined,
    });
  });
  list(challenge.missedOpportunities).forEach((m, i) => {
    if (!text(m.text)) return;
    insights.push({
      id: `m${i + 1}`,
      tone: 'improve',
      kind: 'missed',
      skill: MISSED_SKILL[m.kind] ?? null,
      priority: (MISSED_PRIORITY[m.kind] ?? 55) + (text(m.betterApproach) ? 5 : 0),
      text: text(m.text),
      better: text(m.betterApproach) || undefined,
      ...evidenceOf(m),
    });
  });
  list(analysis.customerQuestions).forEach((q, i) => {
    if (!text(q.question) || q.answered === 'yes') return;
    insights.push({
      id: `q${i + 1}`,
      tone: 'improve',
      kind: 'question',
      skill: 'product_knowledge',
      priority: q.answered === 'partly' ? 45 : 62,
      text: `Customer asked: "${text(q.question)}" — ${q.answered === 'partly' ? 'only partly answered' : 'not answered'}.`,
      at: num(q.at),
      lineId: text(q.lineId) || undefined,
    });
  });
  list(analysis.buyingSignals).forEach((b, i) => {
    if (!text(b.signal)) return;
    insights.push({
      id: `b${i + 1}`,
      tone: b.actedOn ? 'positive' : 'improve',
      kind: 'signal',
      skill: 'opportunity',
      priority: b.actedOn ? 55 : 70,
      text: `Buying signal: ${text(b.signal)} — ${b.actedOn ? 'picked up' : 'not acted on'}.`,
      at: num(b.at),
      lineId: text(b.lineId) || undefined,
    });
  });
  list(analysis.communicationIssues).forEach((x, i) => {
    if (!text(x.text)) return;
    insights.push({
      id: `x${i + 1}`,
      tone: 'improve',
      kind: 'communication',
      skill: x.kind === 'interruption' || x.kind === 'monologue' ? 'listening' : 'communication',
      priority: 45,
      text: text(x.text),
      at: num(x.at),
      lineId: text(x.lineId) || undefined,
    });
  });
  list(conclusion.strengths).forEach((s, i) => {
    if (!text(s.text)) return;
    const ev = evidenceOf(s);
    insights.push({ id: `s${i + 1}`, tone: 'positive', kind: 'strength', skill: null, priority: 60 + (ev.quote ? 5 : 0), text: text(s.text), ...ev });
  });

  // A weak or strong skill the specific findings don't already speak for.
  for (const s of skills) {
    if (s.mark === null) continue;
    const covered = insights.some((x) => x.skill === s.key && x.tone === (s.mark! >= 8 ? 'positive' : 'improve'));
    if (covered) continue;
    if (s.mark <= 5) {
      insights.push({
        id: `k:${s.key}`,
        tone: 'improve',
        kind: 'skill',
        skill: s.key,
        priority: Math.min(85, Math.round(((10 - s.mark) * (s.weight ?? 10)) / 1.5)),
        text: `${s.label}: ${s.mark}/10.${s.reason ? ` ${s.reason}` : ''}`,
        at: null,
      });
    } else if (s.mark >= 8) {
      insights.push({ id: `k:${s.key}`, tone: 'positive', kind: 'skill', skill: s.key, priority: 50 + s.mark, text: `${s.label}: ${s.mark}/10.${s.reason ? ` ${s.reason}` : ''}`, at: null });
    }
  }
  // A finding in a skill that scored well matters less to fix; one in a skill that scored badly, more.
  for (const x of insights) {
    const mark = markOf(x.skill);
    if (mark !== null && x.tone === 'improve' && x.kind !== 'skill') x.priority += mark <= 4 ? 5 : mark >= 8 ? -10 : 0;
  }

  const outcome: Doc | null = conclusion.outcome ?? null;
  const engagement: Doc | undefined = analysis.customerEngagement;
  const sentiment: Doc | undefined = analysis.customerSentiment;
  return {
    version: BRIEF_VERSION,
    missing: false,
    legacy: false,
    assessable: e.assessable !== false && num(e.score) !== null,
    notAssessableReason: e.assessable === false ? text(e.notAssessableReason) || undefined : undefined,
    scoreOutOf10: score10(session.overallScore) ?? (num(e.score) !== null ? Math.round(e.score) / 10 : null),
    band: text(e.bandLabel) || text(e.band) || undefined,
    coverage: num(e.coverage) ?? undefined,
    lowCoverage: !!e.lowCoverage,
    verdict: text(conclusion.verdict) || undefined,
    outcome: outcome ? [text(outcome.result).replace(/_/g, ' '), text(outcome.explanation)].filter(Boolean).join(' — ') || undefined : undefined,
    customer: {
      purpose: text(e.understanding?.callPurpose) || undefined,
      requirements: list<string>(e.understanding?.customerRequirements).map(text).filter(Boolean).slice(0, 6),
      engagement: engagement?.level && engagement.level !== 'unclear' ? `${engagement.level}${text(engagement.basis) ? ` (${text(engagement.basis)})` : ''}` : undefined,
      sentiment: sentiment?.start && sentiment?.end ? `${sentiment.start} → ${sentiment.end}` : undefined,
    },
    skills,
    insights: dedupe(insights),
    tips: list(conclusion.coaching)
      .filter((c) => text(c.change))
      .map((c) => ({ change: text(c.change), how: text(c.how) || undefined, example: text(c.example) || undefined })),
    nextActions: list(conclusion.nextActions).map((a) => text(a.text)).filter(Boolean),
    expertWouldHaveDone: list<string>(challenge.expertWouldHaveDone).map(text).filter(Boolean),
  };
}

const LEGACY_MOMENT: Record<string, { tone: 'positive' | 'improve'; priority: number }> = {
  great_moment: { tone: 'positive', priority: 60 },
  missed_opportunity: { tone: 'improve', priority: 65 },
  buying_signal: { tone: 'positive', priority: 50 },
  risk_signal: { tone: 'improve', priority: 70 },
};

function legacyBrief(session: Doc): CoachingBrief {
  const insights: CoachingInsight[] = [];
  list<string>(session.whatToImprove).forEach((t, i) => {
    if (text(t)) insights.push({ id: `w${i + 1}`, tone: 'improve', kind: 'weakness', skill: null, priority: 70 - i * 5, text: text(t), at: null });
  });
  list<string>(session.whatWentWell).forEach((t, i) => {
    if (text(t)) insights.push({ id: `s${i + 1}`, tone: 'positive', kind: 'strength', skill: null, priority: 60 - i * 3, text: text(t), at: null });
  });
  list(session.keyMoments).forEach((m, i) => {
    const meta = LEGACY_MOMENT[m.momentType];
    if (!meta || !text(m.text)) return;
    insights.push({ id: `m${i + 1}`, tone: meta.tone, kind: meta.tone === 'positive' ? 'strength' : 'missed', skill: null, priority: meta.priority, text: text(m.text), better: text(m.recommendation) || undefined, at: null });
  });
  const skills = list(session.categoryScores).map((c) => ({ key: c.category, label: SKILL_LABEL[c.category] ?? c.category, mark: num(c.score), reason: text(c.rationale) || undefined }));
  const score = score10(session.overallScore);
  return {
    version: BRIEF_VERSION,
    missing: false,
    legacy: true,
    assessable: score !== null,
    scoreOutOf10: score,
    verdict: text(session.coachingSummary) || undefined,
    skills,
    insights: [...insights].sort((a, b) => b.priority - a.priority),
    tips: [...list<string>(session.whatWouldHaveDoneDifferently), ...list<string>(session.nextCallFocus)].filter((t) => text(t)).map((t) => ({ change: text(t) })),
    nextActions: [],
    expertWouldHaveDone: [],
  };
}

/** The saved review of a call as the coach works from it (see the top of this file). */
export function coachingBrief(session: Doc): CoachingBrief {
  const e: Doc | undefined = session.evaluation;
  if (e && typeof e.version === 'number' && e.version >= 2) return evaluationBrief(session, e);
  if (score10(session.overallScore) !== null || list(session.whatToImprove).length || list(session.categoryScores).length) return legacyBrief(session);
  return {
    version: BRIEF_VERSION,
    missing: true,
    legacy: false,
    assessable: false,
    notAssessableReason: 'This call has not been reviewed yet.',
    scoreOutOf10: null,
    skills: [],
    insights: [],
    tips: [],
    nextActions: [],
    expertWouldHaveDone: [],
  };
}

// ---- earlier calls -----------------------------------------------------------------

export interface EarlierCall {
  createdAt?: Date | string;
  overallScore?: number;
  headline?: string;
  evaluation?: { version?: number; categories?: { key?: string; score?: number; assessable?: boolean }[]; challenge?: { missedOpportunities?: { kind?: string }[] } };
}

export interface CoachingHistory {
  /** Enough earlier reviewed calls to talk about a trend at all. */
  reliable: boolean;
  earlierCalls: number;
  earlierScores: { date: string; score: number }[];
  earlierAverage: number | null;
  /** Skills with at least MIN_EARLIER_CALLS earlier marks: their earlier average against this call's mark. */
  skills: { key: string; label: string; earlierAverage: number; earlierCalls: number; now: number | null }[];
  /** The same kind of miss on this call and on at least MIN_EARLIER_CALLS earlier calls. */
  recurring: { kind: string; label: string; earlierCalls: number }[];
  /** What the asker's own earlier coaching conversations on this person's calls were about. */
  earlierCoaching: { skill: string; label: string; calls: number }[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * What the coach may say about this salesperson over time, worked out from saved
 * reviews only. With fewer than MIN_EARLIER_CALLS earlier reviewed calls nothing
 * is averaged and `reliable` is false: the coach then coaches on this call alone.
 */
export function coachingHistory(current: Doc, earlier: EarlierCall[], earlierThreadSkills: string[][] = []): CoachingHistory {
  const scored = earlier.filter((c) => score10(c.overallScore) !== null);
  const reliable = scored.length >= MIN_EARLIER_CALLS;
  const marks = new Map<string, number[]>();
  const missedOn = new Map<string, number>();
  for (const c of scored) {
    if ((c.evaluation?.version ?? 0) < 2) continue;
    for (const cat of c.evaluation?.categories ?? []) {
      if (!cat.key || !cat.assessable || typeof cat.score !== 'number') continue;
      marks.set(cat.key, [...(marks.get(cat.key) ?? []), cat.score]);
    }
    for (const kind of new Set((c.evaluation?.challenge?.missedOpportunities ?? []).map((m) => m.kind).filter(Boolean) as string[])) {
      missedOn.set(kind, (missedOn.get(kind) ?? 0) + 1);
    }
  }
  const nowMark = (key: string): number | null => {
    const cat = list(current.evaluation?.categories).find((c) => c.key === key);
    return cat && cat.assessable ? num(cat.score) : null;
  };
  const currentMissed = new Set(list(current.evaluation?.challenge?.missedOpportunities).map((m) => m.kind));

  const coaching = new Map<string, number>();
  for (const skills of earlierThreadSkills) for (const s of new Set(skills)) if (SKILL_LABEL[s]) coaching.set(s, (coaching.get(s) ?? 0) + 1);

  return {
    reliable,
    earlierCalls: scored.length,
    earlierScores: scored.slice(0, 5).map((c) => ({ date: c.createdAt ? new Date(c.createdAt).toISOString().slice(0, 10) : '', score: score10(c.overallScore)! })),
    earlierAverage: reliable ? round1(scored.reduce((sum, c) => sum + score10(c.overallScore)!, 0) / scored.length) : null,
    skills: [...marks.entries()]
      .filter(([, m]) => m.length >= MIN_EARLIER_CALLS)
      .map(([key, m]) => ({ key, label: SKILL_LABEL[key] ?? key, earlierAverage: round1(m.reduce((a, b) => a + b, 0) / m.length), earlierCalls: m.length, now: nowMark(key) })),
    recurring: [...missedOn.entries()]
      .filter(([kind, n]) => n >= MIN_EARLIER_CALLS && currentMissed.has(kind))
      .map(([kind, n]) => ({ kind, label: MISSED_LABEL[kind] ?? kind, earlierCalls: n })),
    earlierCoaching: [...coaching.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([skill, calls]) => ({ skill, label: SKILL_LABEL[skill], calls })),
  };
}

// ---- the conversation so far -------------------------------------------------------

export interface CoachMessageLike {
  role: 'user' | 'assistant';
  intent?: string;
  insightIds?: string[];
  mentionsScore?: boolean;
  roleplay?: 'none' | 'start' | 'continue' | 'end';
}

export interface CoachState {
  /** Insights already talked about in this conversation (not to be repeated unasked). */
  covered: string[];
  /** The overall score has already been said. */
  scoreSaid: boolean;
  /** A role-play is going on: the coach is playing the customer. */
  roleplayActive: boolean;
  /** The opening coaching has been given. */
  hasOpening: boolean;
  /** The insights the last reply was about (what a challenge is most likely about). */
  lastInsights: string[];
}

/** Worked out from the stored messages, so starting over resets all of it. */
export function coachState(messages: CoachMessageLike[]): CoachState {
  const covered = new Set<string>();
  let scoreSaid = false;
  let roleplayActive = false;
  let hasOpening = false;
  let lastInsights: string[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const id of m.insightIds ?? []) covered.add(id);
    if (m.mentionsScore) scoreSaid = true;
    if (m.intent === 'opening') hasOpening = true;
    if (m.roleplay === 'start' || m.roleplay === 'continue') roleplayActive = true;
    else if (m.roleplay === 'end' || (m.roleplay === 'none' && m.intent !== 'roleplay')) roleplayActive = false;
    if (m.insightIds?.length) lastInsights = m.insightIds;
  }
  return { covered: [...covered], scoreSaid, roleplayActive, hasOpening, lastInsights };
}
