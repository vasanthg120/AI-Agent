import { createHash } from 'crypto';

// The AI Coach's spoken summary of a call — short and sweet (the user, 2026-12-01: business owners
// won't sit through the whole report): the score once, then what you missed, what to change and
// what to do next. About half a minute, never the skill-by-skill report (that
// stays on screen). Built in code from the report saved on this call — never a template and never
// another call. English is spoken as built here; any other language is this English rewritten
// natively by python-agent (/call-copilot/voice-script), line for line.

/** Bumped whenever what the narration says changes, so cached translations of the old wording retire. */
export const NARRATION_VERSION = 5;

/** Under /voice/speak's 2,500-character limit, and short enough for the first words to come quickly. */
export const MAX_SPOKEN_PART = 900;

export type NarrationSectionId = 'overview' | 'strengths' | 'improvements' | 'skills' | 'concerns' | 'coaching' | 'next_steps';

export interface NarrationSection {
  id: NarrationSectionId;
  title: string;
  text: string;
}

/** One request to the voice: a section, or a sentence-safe piece of a long one. */
export interface NarrationPart {
  sectionId: NarrationSectionId;
  title: string;
  text: string;
}

const TITLES: Record<NarrationSectionId, string> = {
  overview: 'Your score',
  strengths: 'What worked',
  improvements: 'Fix first',
  skills: 'Skills',
  concerns: 'What you missed',
  coaching: 'What to change',
  next_steps: 'What to do next',
};

// ---- the report as saved on the call (loosely typed: older reports miss parts) ----

interface Evidence {
  quote?: string;
  at?: number | null;
  speaker?: string;
}

interface Evaluation {
  version?: number;
  assessable?: boolean;
  notAssessableReason?: string | null;
  score?: number | null;
  bandLabel?: string;
  coverage?: number;
  lowCoverage?: boolean;
  categories?: { key?: string; label?: string; score?: number | null; rationale?: string; notAssessableReason?: string }[];
  understanding?: { speakers?: { label?: string; role?: string }[] } | null;
  analysis?: {
    customerQuestions?: { question?: string; answered?: string; at?: number | null }[];
    objections?: { objection?: string; handling?: string; how?: string; at?: number | null }[];
    commitments?: { by?: string; text?: string; realistic?: boolean; at?: number | null }[];
    customerEngagement?: { level?: string; basis?: string };
    customerSentiment?: { start?: string; end?: string; basis?: string };
  } | null;
  challenge?: {
    missedOpportunities?: { kind?: string; text?: string; betterApproach?: string; evidence?: Evidence | null; at?: number | null }[];
    seriousConcerns?: { text?: string; evidence?: Evidence | null }[];
    expertWouldHaveDone?: string[];
  } | null;
  conclusion?: {
    outcome?: { result?: string; explanation?: string; performanceVsOutcome?: string } | null;
    verdict?: string;
    summaryForAgent?: string;
    strengths?: { text?: string; evidence?: Evidence | null }[];
    weaknesses?: { text?: string; severity?: string; impact?: string; evidence?: Evidence | null }[];
    coaching?: { change?: string; how?: string; example?: string }[];
    nextActions?: { text?: string; owner?: string; priority?: string; basis?: string }[];
  } | null;
  qa?: { adjustments?: { category?: string | null; to?: number | null; reason?: string }[] } | null;
}

export interface CoachReportSource {
  overallScore?: number | null;
  categoryScores?: { category?: string; score?: number; rationale?: string }[];
  whatWentWell?: string[];
  whatToImprove?: string[];
  whatWouldHaveDoneDifferently?: string[];
  nextCallFocus?: string[];
  keyMoments?: { momentType?: string; text?: string; recommendation?: string; occurredAt?: Date | string | null }[];
  coachingSummary?: string | null;
  evaluation?: Record<string, unknown> | null;
  createdAt?: Date | string | null;
}

// ---- small speech helpers ----

/** One line of plain speech: no markdown or list marks, ends like a sentence. */
export function sentence(text: string | null | undefined): string {
  const clean = (text ?? '')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return /[.!?।॥…"”’)]$/.test(clean) ? clean : `${clean}.`;
}

/** "1 minute 42 seconds" — a time into the call as it is said, not "01:42". */
export function spokenTime(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  const sec = `${s} second${s === 1 ? '' : 's'}`;
  if (m === 0) return sec;
  const min = `${m} minute${m === 1 ? '' : 's'}`;
  return s === 0 ? min : `${min} ${sec}`;
}

/** A review's 0–100 as the app shows it everywhere: out of 10, one decimal at most ("3.4", "7"). */
export function outOf10(score100: number): string {
  return String(Math.round(score100) / 10);
}

function nonEmpty<T>(items: T[] | null | undefined): T[] {
  return Array.isArray(items) ? items.filter(Boolean) : [];
}

function strings(items: string[] | null | undefined): string[] {
  return nonEmpty(items)
    .map((s) => sentence(s))
    .filter(Boolean);
}

function paragraph(parts: (string | null | undefined | false)[]): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---- short and sweet: four lines, about half a minute ----

/** The first sentence of a text, at most `max` words: said, not read out. */
export function briefly(text: string | null | undefined, max = 20): string {
  const s = sentence(text);
  if (!s) return '';
  // The first sentence ("7.5" is not a sentence end).
  const first = s.match(/^[^]*?[.!?।॥]["'”’)]*(?=\s|$)/)?.[0] ?? s;
  const words = first.split(/\s+/);
  if (words.length <= max) return first;
  return `${words.slice(0, max).join(' ').replace(/[,;:—–-]+$/, '')}.`;
}

const lowerFirst = (text: string) => (text ? text[0].toLowerCase() + text.slice(1) : text);

/** “try saying …” — ends as a sentence without a full stop after a question. */
function trySaying(example: string): string {
  const words = example.trim().replace(/[.]$/, '');
  return `try saying “${words}”${/[?!]$/.test(words) ? '' : '.'}`;
}

function evaluationSections(e: Evaluation): NarrationSection[] {
  const conclusion = e.conclusion ?? {};
  const challenge = e.challenge ?? {};
  const analysis = e.analysis ?? null;
  const sections: NarrationSection[] = [];
  const add = (id: NarrationSectionId, text: string) => {
    if (text.trim()) sections.push({ id, title: TITLES[id], text: text.trim() });
  };
  const at = (seconds: number | null | undefined) => {
    const time = spokenTime(seconds);
    return time ? `at ${time}, ` : '';
  };

  // The score, once, and the verdict in a sentence.
  if (!e.assessable || e.score === null || e.score === undefined) {
    add('overview', paragraph(['This call could not be scored.', briefly(e.notAssessableReason) || 'There was not enough sales conversation to judge fairly.']));
    return sections;
  }
  add('overview', paragraph([`You scored ${outOf10(e.score)} out of 10.`, briefly(conclusion.verdict, 22)]));

  // 1. What you missed: a missed opportunity first, then an objection left unhandled, a question left
  //    unanswered, a buying signal not acted on, and only then a weakness.
  const missedOpportunity = nonEmpty(challenge.missedOpportunities).find((m) => m.text);
  const objection = nonEmpty(analysis?.objections).find((o) => o.objection && o.handling === 'not_handled');
  const question = nonEmpty(analysis?.customerQuestions).find((q) => q.question && q.answered === 'no');
  const signal = nonEmpty((analysis as { buyingSignals?: { signal?: string; actedOn?: boolean; at?: number | null }[] } | null)?.buyingSignals).find(
    (b) => b.signal && !b.actedOn,
  );
  const weaknesses = nonEmpty(conclusion.weaknesses).filter((w) => w.text);
  const weakness = weaknesses.find((w) => w.severity === 'critical') ?? weaknesses.find((w) => w.severity === 'major') ?? weaknesses[0];
  const missed = missedOpportunity
    ? `${at(missedOpportunity.at)}${lowerFirst(briefly(missedOpportunity.text, 20))}`
    : objection
      ? `${at(objection.at)}when the customer said “${objection.objection!.trim()}”, it was not handled.`
      : question
        ? `${at(question.at)}the customer asked “${question.question!.trim().replace(/[?.]$/, '')}?” and it was not answered.`
        : signal
          ? `${at(signal.at)}a buying signal — ${lowerFirst(briefly(signal.signal, 16))}`
          : weakness
            ? lowerFirst(briefly(weakness.text, 20))
            : '';
  if (missed) add('concerns', `What you missed: ${missed}`);

  // 2. What to change: the better approach the review gives, else its coaching (with words to say).
  const coaching = nonEmpty(conclusion.coaching).find((c) => c.change || c.example);
  const fromCoaching = coaching
    ? paragraph([
        coaching.change && briefly(coaching.change, 16).replace(/[.]$/, coaching.example ? ' —' : '.'),
        coaching.example && trySaying(coaching.example),
      ])
    : '';
  const change = missedOpportunity?.betterApproach
    ? briefly(missedOpportunity.betterApproach, 22)
    : fromCoaching || strings(challenge.expertWouldHaveDone)[0] || '';
  if (change) add('coaching', `What to change: ${lowerFirst(change)}`);

  // 3. What to do next: your next step with this customer.
  const action = nonEmpty(conclusion.nextActions).find((a) => a.text && a.owner !== 'customer') ?? nonEmpty(conclusion.nextActions).find((a) => a.text);
  if (action) add('next_steps', `What to do next: ${lowerFirst(briefly(action.text, 18))}`);
  return sections;
}

// ---- the earlier AI Coach report (before Call Intelligence) ----

function legacySections(r: CoachReportSource): NarrationSection[] {
  const sections: NarrationSection[] = [];
  const add = (id: NarrationSectionId, text: string) => {
    if (text.trim()) sections.push({ id, title: TITLES[id], text: text.trim() });
  };
  const scores = nonEmpty(r.categoryScores);
  const overall = typeof r.overallScore === 'number' ? r.overallScore : 0;
  if (scores.length > 0 && scores.every((c) => !c.score)) {
    add('overview', 'There was no sales conversation to score in this call.');
    return sections;
  }
  add('overview', paragraph([`You scored ${overall} out of 10.`, briefly(r.coachingSummary, 22)]));
  const moment = nonEmpty(r.keyMoments).find((m) => m.momentType === 'missed_opportunity' && m.text);
  const missed = moment?.text || strings(r.whatToImprove)[0];
  if (missed) add('concerns', `What you missed: ${lowerFirst(briefly(missed, 20))}`);
  const change = strings(r.whatWouldHaveDoneDifferently)[0] || moment?.recommendation || strings(r.whatToImprove)[moment ? 0 : 1];
  if (change) add('coaching', `What to change: ${lowerFirst(briefly(change, 20))}`);
  const next = strings(r.nextCallFocus)[0];
  if (next) add('next_steps', `What to do next: ${lowerFirst(briefly(next, 18))}`);
  return sections;
}

/** The spoken summary of the report saved on this call: the score once, what you missed, what to change, what to do next. */
export function buildCoachNarration(report: CoachReportSource): NarrationSection[] {
  const evaluation = report.evaluation as Evaluation | null | undefined;
  if (evaluation && typeof evaluation === 'object' && (evaluation.version ?? 0) >= 2) return evaluationSections(evaluation);
  return legacySections(report);
}

/** Identifies one narration's wording: a different report, or a new narration version, gets a new key. */
export function narrationKey(sections: NarrationSection[]): string {
  return createHash('sha256')
    .update(JSON.stringify([NARRATION_VERSION, sections.map((s) => [s.id, s.text])]))
    .digest('hex')
    .slice(0, 24);
}

/**
 * A section split for the voice without ever cutting a sentence: pieces end at a
 * full stop, question or exclamation mark, or a danda — a decimal point ("7.5")
 * is not a sentence end. Only a single sentence longer than the limit is split,
 * at a comma or space.
 */
export function splitForSpeech(text: string, max = MAX_SPOKEN_PART): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const sentences = clean.match(/[^]*?(?:[.!?।॥]+["'”’)\]]*(?=\s|$)|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [clean];
  const parts: string[] = [];
  let current = '';
  const push = (piece: string) => {
    if (!current) current = piece;
    else if (current.length + 1 + piece.length <= max) current = `${current} ${piece}`;
    else {
      parts.push(current);
      current = piece;
    }
  };
  for (const s of sentences) {
    if (s.length <= max) {
      push(s);
      continue;
    }
    // One very long sentence: break at the last comma (else space) before the limit.
    let rest = s;
    while (rest.length > max) {
      const window = rest.slice(0, max);
      const comma = Math.max(window.lastIndexOf(', '), window.lastIndexOf('، '));
      const cut = comma > max / 2 ? comma + 1 : window.lastIndexOf(' ') > 0 ? window.lastIndexOf(' ') : max;
      push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) push(rest);
  }
  if (current) parts.push(current);
  return parts;
}

/** The sections as the requests the voice is sent, in order. */
export function narrationParts(sections: NarrationSection[], max = MAX_SPOKEN_PART): NarrationPart[] {
  return sections.flatMap((s) => splitForSpeech(s.text, max).map((text) => ({ sectionId: s.id, title: s.title, text })));
}
