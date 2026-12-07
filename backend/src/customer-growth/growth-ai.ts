// Customer Growth — what the AI may add (Phases 6 and 7), and the checks its
// answers pass before anyone sees them. Pure.
//
// The AI never produces a figure HaiVE didn't give it: recommendations are
// the deterministic candidates (recommendations.ts) — the AI may only rank them
// and explain why; anything naming a product that is not a candidate is
// dropped. Answers to a salesperson's question must cite the numbered records
// they rest on; citations to records that were not given are dropped, and an
// answer left with no citation is marked as such.

type Doc = Record<string, unknown>;
const text = (v: unknown, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface RecommendationInsight {
  summary: string;
  items: { key: string; rank: number; reason: string; talkingPoint: string }[];
  cautions: string[];
}

export function validateRecommendationInsight(raw: unknown, candidateKeys: string[]): RecommendationInsight {
  const r = (raw ?? {}) as Doc;
  const known = new Set(candidateKeys);
  const seen = new Set<string>();
  const items = list(r.items)
    .map((x) => x as Doc)
    .filter((x) => {
      const key = text(x.key, 300);
      if (!known.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((x, i) => ({
      key: text(x.key, 300),
      rank: Number.isFinite(Number(x.rank)) ? Math.max(1, Math.round(Number(x.rank))) : i + 1,
      reason: text(x.reason, 600),
      talkingPoint: text(x.talkingPoint, 400),
    }))
    .sort((a, b) => a.rank - b.rank);
  return {
    summary: text(r.summary, 1200),
    items,
    cautions: list(r.cautions).map((c) => text(c, 400)).filter(Boolean).slice(0, 6),
  };
}

export interface AssistantAnswer {
  answer: string;
  citations: string[];
  unavailable: string[];
  grounded: boolean;
}

export function validateAnswer(raw: unknown, evidenceIds: string[]): AssistantAnswer {
  const r = (raw ?? {}) as Doc;
  const known = new Set(evidenceIds);
  const citations = [...new Set(list(r.citations).map((c) => text(c, 20)).filter((c) => known.has(c)))];
  const answer = text(r.answer, 4000);
  return {
    answer: answer || 'No answer could be given from the records.',
    citations,
    unavailable: list(r.unavailable).map((u) => text(u, 300)).filter(Boolean).slice(0, 8),
    grounded: citations.length > 0,
  };
}
