import {
  amountsByCurrency,
  BusinessRef,
  detectCallReviews,
  detectCallTrends,
  detectCustomers,
  detectDealRisks,
  detectInbox,
  detectLowMargins,
  detectOverdueBills,
  detectOverdueFollowUps,
  detectRevenuePace,
  detectSync,
  OverdueBill,
  percentile,
  QuoteMargin,
  PendingQuote,
  ReviewedCall,
} from './detectors';

// The detectors decide when Haive speaks up on its own. Every rule is counted
// from records: these tests pin the thresholds, the wording's facts, and that
// nothing is raised when the evidence isn't there.

const business: BusinessRef = { id: 'org1', name: 'T.Nagar', timeZone: 'Asia/Kolkata', currency: 'INR' };
const NOW = new Date('2026-11-28T06:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

describe('detectRevenuePace', () => {
  const base = { today: '2026-11-28', lastFrom: '2026-10-01', lastTo: '2026-10-28' };

  it('flags a fall of 15% or more on the same days last month, with both figures as evidence', () => {
    const [insight] = detectRevenuePace(business, { ...base, thisSpan: { value: 82_000, count: 6 }, lastSpan: { value: 100_000, count: 7 } });
    expect(insight.kind).toBe('revenue_pace');
    expect(insight.tone).toBe('risk');
    expect(insight.priority).toBe('medium');
    expect(insight.title).toBe('Sales are down 18% on the same days last month');
    expect(insight.evidence.map((e) => e.value)).toEqual(['₹82,000 from 6 deals', '₹1,00,000 from 7 deals']);
    expect(insight.confidence).toBe(0.9);
  });

  it('is high priority from a 40% fall, and less sure on small samples', () => {
    const [insight] = detectRevenuePace(business, { ...base, thisSpan: { value: 50_000, count: 2 }, lastSpan: { value: 100_000, count: 3 } });
    expect(insight.priority).toBe('high');
    expect(insight.confidence).toBe(0.7);
  });

  it('says nothing for small moves, early in the month, or with nothing to compare with', () => {
    expect(detectRevenuePace(business, { ...base, thisSpan: { value: 90_000, count: 5 }, lastSpan: { value: 100_000, count: 5 } })).toEqual([]);
    expect(detectRevenuePace(business, { ...base, today: '2026-11-03', thisSpan: { value: 0, count: 0 }, lastSpan: { value: 100_000, count: 5 } })).toEqual([]);
    expect(detectRevenuePace(business, { ...base, thisSpan: { value: 50_000, count: 3 }, lastSpan: { value: 0, count: 0 } })).toEqual([]);
  });

  it('reports a clear rise as good news, never as a risk', () => {
    const [insight] = detectRevenuePace(business, { ...base, thisSpan: { value: 140_000, count: 6 }, lastSpan: { value: 100_000, count: 6 } });
    expect(insight.tone).toBe('positive');
    expect(insight.priority).toBe('low');
    expect(insight.title).toContain('up 40%');
  });

  it('keeps one insight per month (the key) and only changes its fingerprint in 10% steps', () => {
    const a = detectRevenuePace(business, { ...base, thisSpan: { value: 81_000, count: 6 }, lastSpan: { value: 100_000, count: 6 } })[0];
    const b = detectRevenuePace(business, { ...base, thisSpan: { value: 79_000, count: 6 }, lastSpan: { value: 100_000, count: 6 } })[0];
    expect(a.key).toBe('revenue_pace:2026-11');
    expect(a.fingerprint).toBe(b.fingerprint);
  });
});

describe('detectDealRisks', () => {
  const deal = (id: string, value: number, quietDays: number, closing?: string) => ({ id, name: `Deal ${id}`, value, lastTouch: daysAgo(quietDays), expectedClosingDate: closing });

  it('flags top-quarter deals with no change for 14+ days, biggest first, with follow-up tasks prepared', () => {
    const deals = [deal('a', 900_000, 20), deal('b', 800_000, 30), deal('c', 50_000, 40), deal('d', 40_000, 2), deal('e', 30_000, 1), deal('f', 700_000, 3)];
    const [stalled] = detectDealRisks(business, deals, '2026-11-28', NOW);
    expect(stalled.kind).toBe('stalled_deals');
    expect(stalled.evidence.map((e) => e.ref)).toEqual(['a', 'b']);
    expect(stalled.title).toBe('2 high-value deals worth ₹17,00,000 have had no update for 14+ days');
    expect(stalled.suggestedActions[0]).toEqual({ kind: 'deal_follow_up_task', label: 'Follow-up task: Deal a', params: { dealId: 'a', title: 'Follow up on Deal a', dueDate: '2026-11-29' } });
    // Small deals that went quiet are not "high value".
    expect(stalled.evidence.some((e) => e.ref === 'c')).toBe(false);
  });

  it('flags open deals past their closing date separately', () => {
    const out = detectDealRisks(business, [deal('a', 100_000, 1, '2026-11-10'), deal('b', 50_000, 1, '2026-12-10')], '2026-11-28', NOW);
    const pastDue = out.find((i) => i.kind === 'past_due_deals')!;
    expect(pastDue.title).toBe('1 open deal worth ₹1,00,000 passed its closing date');
    expect(pastDue.evidence[0].value).toContain('was due 10 Nov (18 days ago)');
  });

  it('raises nothing for a pipeline that is being worked', () => {
    expect(detectDealRisks(business, [deal('a', 100_000, 1, '2026-12-10'), deal('b', 200_000, 3)], '2026-11-28', NOW)).toEqual([]);
  });
});

describe('detectCustomers', () => {
  const quote = (id: string, identity: string, value: number, age: number, extra: Partial<PendingQuote> = {}): PendingQuote => ({
    id,
    label: `Q-${id}`,
    customer: identity.toUpperCase(),
    identity,
    email: `${identity}@example.com`,
    value,
    createdAt: daysAgo(age),
    dealId: `deal-${id}`,
    ...extra,
  });

  it('flags a repeat buyer who stopped buying and has a quotation with no answer', () => {
    const history = new Map([['abc', { acceptedCount: 4, lastAcceptedAt: daysAgo(52), typicalGapDays: 20 }]]);
    const out = detectCustomers(business, [quote('1', 'abc', 120_000, 12)], history, new Map(), NOW);
    const risk = out.find((i) => i.kind === 'customer_at_risk')!;
    expect(risk.title).toBe('ABC may need attention');
    expect(risk.whyItMatters).toContain('no decision for 12 days');
    expect(risk.whyItMatters).toContain('4 accepted quotations in the last year, the last one 52 days ago (usually every 20 days)');
    expect(risk.suggestedActions[0].params).toMatchObject({ dealId: 'deal-1' });
  });

  it('flags a customer whose email is waiting for our reply, and is most sure when both are true', () => {
    const waiting = new Map([['abc@example.com', { count: 1, oldest: daysAgo(2), subject: 'Delivery date?' }]]);
    const history = new Map([['abc', { acceptedCount: 3, lastAcceptedAt: daysAgo(60) }]]);
    const [risk] = detectCustomers(business, [quote('1', 'abc', 10_000, 9)], history, waiting, NOW);
    expect(risk.whyItMatters).toContain('“Delivery date?” has been waiting for our reply');
    expect(risk.priority).toBe('high');
    expect(risk.confidence).toBe(0.8);
  });

  it('does not call a customer at risk for an unanswered quotation alone, but counts it in the waiting quotations', () => {
    const out = detectCustomers(business, [quote('1', 'new', 10_000, 10), quote('2', 'old', 5_000, 90), quote('3', 'fresh', 5_000, 2)], new Map(), new Map(), NOW);
    expect(out.map((i) => i.kind)).toEqual(['quotes_waiting']);
    // Only quotations between 7 and 60 days old are "waiting".
    expect(out[0].metrics).toEqual({ count: 1, value: 10_000 });
  });

  it('does not treat a one-time buyer as dormant', () => {
    const history = new Map([['abc', { acceptedCount: 1, lastAcceptedAt: daysAgo(200) }]]);
    expect(detectCustomers(business, [quote('1', 'abc', 10_000, 10)], history, new Map(), NOW).some((i) => i.kind === 'customer_at_risk')).toBe(false);
  });
});

describe('detectInbox and detectSync', () => {
  it('raises waiting enquiries as critical after a day, overdue emails by count', () => {
    const rows = [{ id: 'e1', subject: 'Quote for 200 shirts', from: 'a@x.com', receivedAt: daysAgo(2) }];
    const out = detectInbox(business, { count: 1, oldest: daysAgo(2) }, { waiting: 4, overdue: 2 }, rows, NOW);
    expect(out.map((i) => [i.kind, i.priority])).toEqual([
      ['enquiries_waiting', 'critical'],
      ['emails_overdue', 'medium'],
    ]);
    expect(out[0].evidence[0].label).toBe('Quote for 200 shirts');
  });

  it('turns broken connections into critical insights and late ones into medium', () => {
    const out = detectSync(business, [
      { kind: 'mailbox', label: 'sales@x.com', status: 'failing', since: daysAgo(1), reason: 'Token expired' },
      { kind: 'crm', label: 'Hoops', status: 'stale', lastOkAt: daysAgo(3) },
      { kind: 'crm', label: 'Native', status: 'ok' },
    ]);
    expect(out.map((i) => [i.title, i.priority])).toEqual([
      ['Mailbox sales@x.com isn’t being read', 'critical'],
      ['Hoops hasn’t synced lately', 'medium'],
    ]);
    expect(out[0].whyItMatters).toContain('Reason given: Token expired');
  });
});

describe('detectCallReviews and detectCallTrends', () => {
  const call = (id: string, score: number, extra: Partial<ReviewedCall> = {}): ReviewedCall => ({
    id,
    userId: 'u1',
    userName: 'Priya',
    at: daysAgo(1),
    score,
    missed: [],
    unhandledObjections: [],
    missedSignals: [],
    concerns: [],
    strengths: [],
    ...extra,
  });

  it('flags a low call with its unhandled objection and time, for the person and their managers, with a task prepared', () => {
    const [insight] = detectCallReviews(business, [call('c1', 4.5, { unhandledObjections: [{ objection: 'Too expensive', at: 95 }], verdict: 'Lost the price conversation.' })], NOW);
    expect(insight.kind).toBe('call_review');
    expect(insight.title).toBe('Priya’s call on 27 Nov scored 4.5/10: objection not handled: “Too expensive”');
    expect(insight.subjectUserId).toBe('u1');
    expect(insight.link).toBe('/call-copilot?call=c1&tab=ask');
    expect(insight.evidence.find((e) => e.label.startsWith('Objection'))).toMatchObject({ label: 'Objection not handled at 1:35', value: 'Too expensive', at: 95 });
    expect(insight.suggestedActions[0]).toMatchObject({ kind: 'give_task', params: { assigneeId: 'u1' } });
  });

  it('highlights a strong call as a positive example, and ignores old or unscored calls', () => {
    const out = detectCallReviews(business, [call('c1', 8.6, { strengths: ['Asked about the event date early'] }), call('c2', 3, { at: daysAgo(10) }), call('c3', 0)], NOW);
    expect(out.map((i) => [i.kind, i.tone])).toEqual([['call_highlight', 'positive']]);
  });

  it('flags a serious concern as high priority even with a decent score', () => {
    const [insight] = detectCallReviews(business, [call('c1', 6.8, { concerns: [{ kind: 'unrealistic_promise', text: 'Promised delivery in 2 days without checking' }] })], NOW);
    expect(insight.priority).toBe('high');
  });

  it('reports a trend only with 2+ calls in both periods and a change of a full point', () => {
    const out = detectCallTrends(business, [
      { userId: 'u1', userName: 'Priya', recent: [7, 8], previous: [5, 6] },
      { userId: 'u2', userName: 'Ravi', recent: [4], previous: [8, 8] },
      { userId: 'u3', userName: 'Anu', recent: [6, 6], previous: [6.5, 6] },
    ]);
    expect(out.map((i) => i.title)).toEqual(['Priya’s call scores are up from 5.5 to 7.5 out of 10']);
    expect(out[0].tone).toBe('positive');
  });
});

describe('detectOverdueFollowUps', () => {
  it('flags a person with 3+ overdue tasks, oldest first', () => {
    const tasks = [3, 9, 5].map((n, i) => ({ id: `t${i}`, title: `Call back ${i}`, dueDate: daysAgo(n), assigneeId: 'u1', assigneeName: 'Ravi' }));
    const [insight] = detectOverdueFollowUps(business, [...tasks, { id: 'x', title: 'One', dueDate: daysAgo(1), assigneeId: 'u2', assigneeName: 'Anu' }], NOW);
    expect(insight.title).toBe('Ravi has 3 overdue follow-ups');
    expect(insight.evidence.map((e) => e.ref)).toEqual(['t1', 't2', 't0']);
    expect(insight.subjectUserId).toBe('u1');
  });
});

describe('detectLowMargins', () => {
  const quote = (id: string, quoteAmount: number, vendorCost: number, extra: Partial<QuoteMargin> = {}): QuoteMargin => ({
    id,
    label: `Q-${id}`,
    customer: `Customer ${id}`,
    currency: 'INR',
    quoteAmount,
    vendorCost,
    profit: quoteAmount - vendorCost,
    marginPct: Math.round(((quoteAmount - vendorCost) / quoteAmount) * 1000) / 10,
    ...extra,
  });

  it('says nothing when every agreed quotation earns 5% or more', () => {
    expect(detectLowMargins(business, [quote('a', 100_000, 95_000), quote('b', 100_000, 60_000)])).toEqual([]);
  });

  it('flags quotations under 5%, worst first, and a loss as high priority', () => {
    const [insight] = detectLowMargins(business, [quote('ok', 100_000, 50_000), quote('thin', 100_000, 97_000), quote('loss', 50_000, 55_000)]);
    expect(insight.kind).toBe('low_margin_quotes');
    expect(insight.agent).toBe('finance');
    expect(insight.priority).toBe('high');
    expect(insight.title).toBe('2 agreed quotations earn less than 5% after vendor costs (1 at a loss)');
    expect(insight.evidence.map((e) => e.ref)).toEqual(['loss', 'thin']);
    expect(insight.evidence[0].value).toBe('-10.0% margin · quoted ₹50,000, vendor costs ₹55,000');
    expect(insight.metrics).toEqual({ count: 2, lossCount: 1, lowestMarginPct: -10 });
  });

  it('is medium priority when nothing loses money, and shows each quotation in its own currency', () => {
    const [insight] = detectLowMargins(business, [quote('usd', 1_000, 980, { currency: 'USD' })]);
    expect(insight.priority).toBe('medium');
    expect(insight.evidence[0].value).toContain('$1,000');
  });

  it('changes its fingerprint when a quotation starts losing money (a dismissed finding comes back)', () => {
    const [before] = detectLowMargins(business, [quote('a', 100_000, 97_000)]);
    const [after] = detectLowMargins(business, [quote('a', 100_000, 101_000)]);
    expect(before.fingerprint).not.toBe(after.fingerprint);
  });
});

describe('detectOverdueBills', () => {
  const bill = (id: string, outstanding: number, dueDate?: string, extra: Partial<OverdueBill> = {}): OverdueBill => ({
    id,
    vendor: `Vendor ${id}`,
    invoiceNumber: `INV-${id}`,
    currency: 'INR',
    outstanding,
    dueDate,
    paidAmountUnknown: false,
    ...extra,
  });

  it('says nothing when no bill is owed', () => {
    expect(detectOverdueBills(business, [], '2026-11-28')).toEqual([]);
    expect(detectOverdueBills(business, [bill('a', 0, '2026-11-01')], '2026-11-28')).toEqual([]);
  });

  it('adds amounts only within a currency, oldest first, and is high priority past 30 days', () => {
    const [insight] = detectOverdueBills(business, [bill('a', 10_000, '2026-11-20'), bill('b', 300, '2026-10-01', { currency: 'USD' }), bill('c', 5_000, '2026-11-25')], '2026-11-28');
    expect(insight.kind).toBe('overdue_bills');
    expect(insight.title).toBe('3 vendor bills are overdue: ₹15,000 and $300 still to pay');
    expect(insight.priority).toBe('high');
    expect(insight.evidence.map((e) => e.ref)).toEqual(['b', 'a', 'c']);
    expect(insight.evidence[0].value).toBe('$300 owed · due 1 Oct (58 days late)');
    expect(insight.metrics).toEqual({ count: 3, veryLateCount: 1 });
  });

  it('is medium when nothing is 30 days late, and less sure when a part payment has no amount', () => {
    const [insight] = detectOverdueBills(business, [bill('a', 10_000, '2026-11-20', { paidAmountUnknown: true })], '2026-11-28');
    expect(insight.priority).toBe('medium');
    expect(insight.confidence).toBe(0.75);
    expect(insight.whyItMatters).toContain('part-paid with no amount recorded');
  });

  it('lists a bill marked overdue without a due date, and never prices an unknown currency as another', () => {
    const [insight] = detectOverdueBills(business, [bill('a', 700, undefined, { currency: 'UNKNOWN' })], '2026-11-28');
    expect(insight.evidence[0].value).toBe('700 (no currency) owed · marked overdue, no due date');
  });
});

describe('amountsByCurrency', () => {
  it('totals per currency, largest first', () => {
    expect(amountsByCurrency([{ currency: 'USD', value: 5 }, { currency: 'INR', value: 100 }, { currency: 'USD', value: 5 }])).toBe('₹100 and $10');
  });
});

describe('percentile', () => {
  it('reads the value at a share of the sorted list', () => {
    expect(percentile([10, 40, 20, 30], 0.75)).toBe(30);
    expect(percentile([], 0.5)).toBe(0);
  });
});
