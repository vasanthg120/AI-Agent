import { coachingBrief, coachingHistory, coachState } from './coaching-brief';

// The AI Coach's working knowledge, worked out in code: the saved review as a
// ranked coaching brief (most important first, one finding per moment), earlier
// calls as facts that are only compared when there are enough of them, and what
// the conversation has already covered.

const V2 = {
  version: 2,
  assessable: true,
  score: 42,
  band: 'needs_improvement',
  bandLabel: 'Needs improvement',
  coverage: 90,
  categories: [
    { key: 'objection_handling', label: 'Objection Handling', weight: 15, assessable: true, score: 3, rationale: 'Price objection left unanswered.', evidence: [] },
    { key: 'discovery', label: 'Discovery', weight: 15, assessable: true, score: 2, rationale: 'No questions about the event.', evidence: [] },
    { key: 'trust_building', label: 'Trust', weight: 10, assessable: true, score: 9, rationale: 'Warm and patient.', evidence: [] },
    { key: 'closure', label: 'Closure', weight: 10, assessable: false, score: 0, notAssessableReason: 'Call cut short.', evidence: [] },
  ],
  analysis: {
    objections: [{ objection: 'Too expensive', handling: 'not_handled', how: 'Moved on', lineId: 'L4', at: 22 }],
    buyingSignals: [{ signal: 'Event on the 14th', actedOn: false, lineId: 'L2', at: 6 }],
    customerQuestions: [{ question: 'Can you print on both sides?', answered: 'no', lineId: 'L6', at: 40 }],
  },
  challenge: {
    missedOpportunities: [{ kind: 'unhandled_objection', text: 'Price', betterApproach: 'Explain bulk value', evidence: { quote: 'too expensive', lineId: 'L4', at: 22 }, at: 22 }],
    seriousConcerns: [],
    expertWouldHaveDone: ['Asked about the budget'],
  },
  conclusion: {
    verdict: 'Lost the price conversation.',
    outcome: { result: 'no_progress', explanation: 'Customer went elsewhere.' },
    strengths: [{ text: 'Friendly opening', evidence: { quote: 'thanks for calling', lineId: 'L1', at: 0 } }],
    weaknesses: [],
    coaching: [{ change: 'Handle price before moving on', how: 'Acknowledge, ask, reframe', example: 'What did they include?' }],
    nextActions: [{ text: 'Call back with a bulk quote' }],
  },
};

describe('coachingBrief', () => {
  const brief = coachingBrief({ overallScore: 4.2, evaluation: V2 });

  it('carries the score out of 10, the verdict, the outcome and every skill’s mark', () => {
    expect(brief).toMatchObject({ assessable: true, scoreOutOf10: 4.2, band: 'Needs improvement', verdict: 'Lost the price conversation.', outcome: 'no progress — Customer went elsewhere.' });
    expect(brief.skills.find((s) => s.key === 'closure')).toMatchObject({ mark: null, reason: 'Call cut short.' });
  });

  it('ranks what to coach on: the unhandled objection first, with the missed opportunity at the same moment folded into it', () => {
    expect(brief.insights[0]).toMatchObject({ id: 'o1', tone: 'improve', skill: 'objection_handling', at: 22, better: 'Explain bulk value' });
    expect(brief.insights.filter((x) => x.at === 22)).toHaveLength(1);
  });

  it('keeps strengths that have evidence, and speaks for a weak skill no finding covers', () => {
    expect(brief.insights.find((x) => x.id === 's1')).toMatchObject({ tone: 'positive', quote: 'thanks for calling', at: 0 });
    expect(brief.insights.find((x) => x.id === 'k:discovery')).toMatchObject({ tone: 'improve', skill: 'discovery' });
    expect(brief.insights.find((x) => x.id === 'k:trust_building')).toMatchObject({ tone: 'positive' });
    // Objection handling already has its own finding: no second, vaguer one.
    expect(brief.insights.find((x) => x.id === 'k:objection_handling')).toBeUndefined();
  });

  it('works from an earlier AI Coach report, and says plainly when there is no review at all', () => {
    const legacy = coachingBrief({ overallScore: 6.5, whatToImprove: ['Ask for the order'], whatWentWell: ['Good rapport'], categoryScores: [{ category: 'closing_followup', score: 5 }] });
    expect(legacy).toMatchObject({ legacy: true, scoreOutOf10: 6.5 });
    expect(legacy.insights[0]).toMatchObject({ tone: 'improve', text: 'Ask for the order' });
    expect(coachingBrief({})).toMatchObject({ missing: true, assessable: false, insights: [] });
  });

  it('a call that could not be scored stays unscored', () => {
    const b = coachingBrief({ overallScore: 0, evaluation: { ...V2, assessable: false, score: null, notAssessableReason: 'Under 40 words.' } });
    expect(b).toMatchObject({ assessable: false, scoreOutOf10: null, notAssessableReason: 'Under 40 words.' });
  });
});

describe('coachingHistory', () => {
  const earlier = (score: number, date: string, marks: Record<string, number>, missed: string[] = []) => ({
    createdAt: new Date(date),
    overallScore: score,
    evaluation: {
      version: 2,
      categories: Object.entries(marks).map(([key, s]) => ({ key, score: s, assessable: true })),
      challenge: { missedOpportunities: missed.map((kind) => ({ kind })) },
    },
  });
  const current = { evaluation: V2 };

  it('does not compare at all with fewer than two earlier reviewed calls', () => {
    const h = coachingHistory(current, [earlier(6.5, '2026-11-20', { objection_handling: 6 })]);
    expect(h).toMatchObject({ reliable: false, earlierCalls: 1, earlierAverage: null, skills: [], recurring: [] });
    expect(h.earlierScores).toEqual([{ date: '2026-11-20', score: 6.5 }]);
  });

  it('averages skills over earlier calls and finds the miss that keeps coming back', () => {
    const h = coachingHistory(current, [
      earlier(6, '2026-11-20', { objection_handling: 6, discovery: 5 }, ['unhandled_objection']),
      earlier(5, '2026-11-18', { objection_handling: 4 }, ['unhandled_objection', 'missing_follow_up']),
      earlier(7, '2026-11-15', { discovery: 7 }),
    ]);
    expect(h).toMatchObject({ reliable: true, earlierCalls: 3, earlierAverage: 6 });
    expect(h.skills).toEqual(
      expect.arrayContaining([
        { key: 'objection_handling', label: 'Objection handling', earlierAverage: 5, earlierCalls: 2, now: 3 },
        { key: 'discovery', label: 'Requirement understanding and discovery', earlierAverage: 6, earlierCalls: 2, now: 2 },
      ]),
    );
    // missing_follow_up was on one earlier call and isn't on this one: not "recurring".
    expect(h.recurring).toEqual([{ kind: 'unhandled_objection', label: 'an objection not handled', earlierCalls: 2 }]);
  });

  it('remembers what earlier coaching conversations were about', () => {
    const h = coachingHistory(current, [], [['discovery', 'discovery', 'closure'], ['discovery'], ['not_a_skill']]);
    expect(h.earlierCoaching).toEqual([
      { skill: 'discovery', label: 'Requirement understanding and discovery', calls: 2 },
      { skill: 'closure', label: 'Call closure and next steps', calls: 1 },
    ]);
  });
});

describe('coachState', () => {
  it('works out what has been covered, whether the score was said and whether a role-play is on', () => {
    const s = coachState([
      { role: 'assistant', intent: 'opening', insightIds: ['s1', 'o1'] },
      { role: 'user' },
      { role: 'assistant', intent: 'score', insightIds: ['k:discovery'], mentionsScore: true },
      { role: 'user' },
      { role: 'assistant', intent: 'roleplay', roleplay: 'start', insightIds: ['o1'] },
    ]);
    expect(s).toEqual({ covered: ['s1', 'o1', 'k:discovery'], scoreSaid: true, roleplayActive: true, hasOpening: true, lastInsights: ['o1'] });
    expect(coachState([{ role: 'assistant', roleplay: 'start', intent: 'roleplay' }, { role: 'assistant', roleplay: 'end', intent: 'roleplay' }]).roleplayActive).toBe(false);
    expect(coachState([])).toMatchObject({ covered: [], scoreSaid: false, roleplayActive: false, hasOpening: false });
  });
});
