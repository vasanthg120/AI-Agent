import { DEFAULT_SETTINGS, resolveSettings, scoreHealth } from './customer-360';
import {
  CommEmail,
  communicationIntelligence,
  explainHealthChange,
  followUpPlan,
  FollowUpPolicy,
  lifecycle,
  paymentIntelligence,
  PaymentIntelligenceInput,
  paymentProgress,
  threadSubject,
} from './customer-lifecycle';
import { QuotePaymentInput, summarizeQuotePayment } from './quote-payment-status';

const DAY = 86_400_000;
const NOW = new Date('2026-12-07T10:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const POLICY: FollowUpPolicy = { followUpAfterDays: 3, maxFollowUps: 3, paymentReminderEveryDays: 7, maxPaymentReminders: 3 };

/** A Square payment against quote q1, in minor units (cents). */
const pay = (id: string, cents: number, over: Partial<QuotePaymentInput> = {}): QuotePaymentInput => ({
  id,
  provider: 'square',
  amount: cents,
  currency: 'USD',
  status: 'completed',
  date: daysAgo(1),
  refundedAmount: 0,
  links: { quote: { id: 'q1' } },
  ...over,
});
const summary = (payments: QuotePaymentInput[], total = 100) =>
  summarizeQuotePayment({ quoteId: 'q1', quoteNumber: '1001', quoteTotal: total, currency: 'USD', gatewayPayments: payments });
const progressOf = (payments: QuotePaymentInput[], total = 100) => {
  const s = summary(payments, total);
  return paymentProgress(s.quoteTotal, s.paidAmount);
};

describe('payment progress — the $100 quotation', () => {
  it('$30 of $100 → 30% paid, $70 / 70% outstanding, Partially Paid', () => {
    expect(progressOf([pay('p1', 3000)])).toEqual({ total: 100, paid: 30, outstanding: 70, overpaidBy: 0, paidPct: 30, outstandingPct: 70, status: 'partially_paid' });
  });
  it('another $20 → 50% paid, $50 outstanding', () => {
    expect(progressOf([pay('p1', 3000), pay('p2', 2000)])).toMatchObject({ paid: 50, outstanding: 50, paidPct: 50, outstandingPct: 50, status: 'partially_paid' });
  });
  it('the remaining $50 → 100% paid, nothing outstanding', () => {
    expect(progressOf([pay('p1', 3000), pay('p2', 2000), pay('p3', 5000)])).toMatchObject({ paid: 100, outstanding: 0, paidPct: 100, outstandingPct: 0, status: 'paid' });
  });
  it('overpayment is shown as such, never as a negative balance', () => {
    expect(progressOf([pay('p1', 12000)])).toMatchObject({ paid: 120, outstanding: 0, overpaidBy: 20, paidPct: 120, outstandingPct: 0, status: 'overpaid' });
  });
  it('a refund comes off what was paid', () => {
    expect(progressOf([pay('p1', 5000, { status: 'partially_refunded', refundedAmount: 2000 })])).toMatchObject({ paid: 30, paidPct: 30, outstanding: 70 });
  });
  it('a fully refunded (reversed) payment counts nothing', () => {
    expect(progressOf([pay('p1', 5000, { status: 'refunded', refundedAmount: 5000 })])).toMatchObject({ paid: 0, status: 'unpaid', outstandingPct: 100 });
  });
  it('failed and cancelled payments are never received', () => {
    expect(progressOf([pay('p1', 5000, { status: 'failed' }), pay('p2', 2000, { status: 'cancelled' }), pay('p3', 1000, { status: 'pending' })])).toMatchObject({ paid: 0, status: 'unpaid' });
  });
  it('a duplicate webhook for the same payment is counted once', () => {
    expect(progressOf([pay('p1', 3000), pay('p1', 3000)])).toMatchObject({ paid: 30, paidPct: 30 });
  });
  it('a payment in another currency is not added to this balance', () => {
    expect(progressOf([pay('p1', 3000), pay('p2', 5000, { currency: 'EUR' })])).toMatchObject({ paid: 30 });
  });
  it('a payment not linked to this quote by an exact reference is left out (unmatched), never guessed', () => {
    expect(progressOf([pay('p1', 3000), pay('p2', 7000, { links: undefined })])).toMatchObject({ paid: 30, outstanding: 70 });
  });
  it('nothing owed → no percentage rather than a division by zero', () => {
    expect(paymentProgress(0, 0)).toMatchObject({ paidPct: null, outstandingPct: null, status: 'nothing_due' });
  });
});

describe('paymentIntelligence — the ledger of one customer', () => {
  const base = (over: Partial<PaymentIntelligenceInput> = {}): PaymentIntelligenceInput => ({
    now: NOW,
    currency: 'USD',
    payment: { status: 'partially_paid', label: 'Partially paid', billed: 300, paid: 150, outstanding: 150, overdueAmount: 100 },
    quotations: [
      { id: 'q1', number: '1001', date: daysAgo(40), amount: 100, state: 'accepted' },
      { id: 'q2', number: '1002', date: daysAgo(5), amount: 500, state: 'sent' },
    ],
    invoices: [
      { id: 'i1', number: 'INV-1', date: daysAgo(30), amount: 100, paid: 30, outstanding: 70, dueDate: daysAgo(10), overdue: true, quotationNumber: '1001' },
      { id: 'i2', number: 'INV-2', date: daysAgo(20), amount: 200, paid: 120, outstanding: 80, dueDate: daysAgo(-5), overdue: false },
    ],
    quotePayments: { q1: summary([pay('p1', 3000)]) },
    ...over,
  });

  it('multiple invoices: each with its own percentage, and the customer totals from the profile', () => {
    const p = paymentIntelligence(base());
    expect(p.totals).toMatchObject({ total: 300, paid: 150, outstanding: 150, paidPct: 50, outstandingPct: 50, overdue: 100 });
    expect(p.invoices.map((i) => [i.number, i.progress.paidPct, i.progress.outstanding, i.overdueDays])).toEqual([
      ['INV-1', 30, 70, 10],
      ['INV-2', 60, 80, null],
    ]);
    expect(p.maxOverdueDays).toBe(10);
  });
  it('an accepted quotation is a receivable, linked to its invoice; an open one with nothing paid is not', () => {
    const p = paymentIntelligence(base());
    expect(p.quotations).toHaveLength(1);
    expect(p.quotations[0]).toMatchObject({ number: '1001', basis: 'verified', overdueDays: 10, related: { kind: 'invoice', number: 'INV-1' } });
    expect(p.quotations[0].transactions[0]).toMatchObject({ id: 'p1', net: 30, counted: true, provenance: 'source' });
  });
  it('payments not recorded at all: nothing is said to be unpaid', () => {
    const p = paymentIntelligence(
      base({
        payment: { status: 'not_recorded', label: 'Not recorded', billed: 300, paid: null, outstanding: null, overdueAmount: 0 },
        invoices: [{ id: 'i1', number: 'INV-1', amount: 100, paid: null, outstanding: null, overdue: false }],
        quotePayments: {},
      }),
    );
    expect(p.tracked).toBe(false);
    expect(p.totals.paidPct).toBeNull();
    expect(p.invoices[0]).toMatchObject({ basis: 'none', overdueDays: null, progress: { paidPct: null } });
    expect(p.maxOverdueDays).toBeNull();
  });
});

const mail = (id: string, direction: 'sent' | 'received', ago: number, subject: string, over: Partial<CommEmail> = {}): CommEmail => ({
  id,
  direction,
  at: daysAgo(ago),
  subject,
  ...over,
});
const comm = (emails: CommEmail[], quotations: { id: string; number?: string }[] = [{ id: 'q1', number: '1001' }]) =>
  communicationIntelligence({ now: NOW, totals: { received: emails.filter((e) => e.direction === 'received').length, sent: emails.filter((e) => e.direction === 'sent').length }, emails, quotations });

describe('communication — follow-ups and replies from real emails', () => {
  it('quotation #1001: initial email, two follow-ups, then the customer replies', () => {
    const c = comm([
      mail('e1', 'sent', 10, 'Quotation 1001', { conversationId: 't1' }),
      mail('e2', 'sent', 7, 'RE: Quotation 1001', { conversationId: 't1' }),
      mail('e3', 'sent', 4, 'RE: Quotation 1001', { conversationId: 't1' }),
      mail('e4', 'received', 3, 'RE: Quotation 1001', { conversationId: 't1' }),
    ]);
    expect(c.quotations[0]).toMatchObject({ number: '1001', initialEmails: 1, followUpsSent: 2, customerReplies: 1, repliedAfterFollowUps: 2, status: 'customer_responded' });
    expect(c.quotations[0].history.map((h) => h.role)).toEqual(['initial', 'follow_up', 'follow_up', 'customer_reply']);
    expect(c).toMatchObject({ followUpsSent: 2, customerReplies: 1, awaitingCustomer: 0, avgCustomerResponseHours: 168, followUpConversionPct: 100, daysSinceLastResponse: 3 });
  });
  it('email sent, no reply yet: awaiting the customer, with unanswered follow-ups counted', () => {
    const c = comm([mail('e1', 'sent', 9, 'Quote 1001'), mail('e2', 'sent', 5, 'Re: Quote 1001')]);
    expect(c.quotations[0]).toMatchObject({ status: 'awaiting_customer', followUpsSent: 1, customerReplies: 0 });
    expect(c).toMatchObject({ awaitingCustomer: 1, unansweredFollowUps: 1, followUpConversionPct: 0 });
  });
  it('threads without a conversation id are grouped by subject (Re:/Fwd: ignored)', () => {
    expect(threadSubject('RE: Fwd: Quotation 1001')).toBe('quotation 1001');
    expect(comm([mail('e1', 'sent', 3, 'Quotation 1001'), mail('e2', 'received', 2, 'Re: Quotation 1001')]).threadList[0]).toMatchObject({ basis: 'subject', sent: 1, received: 1, customerReplies: 1 });
  });
  it('a quotation number is matched as a whole word only — 1001 is not 10011', () => {
    expect(comm([mail('e1', 'sent', 3, 'Order 10011')]).quotations[0].status).toBe('no_linked_email');
  });
  it('an unanswered customer email is a pending reply on our side', () => {
    const c = comm([mail('e1', 'sent', 6, 'Quote 1001'), mail('e2', 'received', 1, 'Re: Quote 1001', { needsReply: true })]);
    expect(c.pendingOurReplies).toBe(1);
    expect(c.quotations[0].status).toBe('awaiting_us');
  });
  it('the same email listed twice is not a second follow-up when it carries one id per thread', () => {
    const c = comm([mail('e1', 'sent', 6, 'Quote 1001', { conversationId: 't' }), mail('e2', 'received', 5, 'Re: Quote 1001', { conversationId: 't' })]);
    expect(c.followUpsSent).toBe(0);
  });
  it('delivery is never claimed: sent means in Sent Items', () => {
    expect(comm([]).delivery.tracked).toBe(false);
  });
});

describe('the follow-up plan — never sends, stops by itself', () => {
  const payments = paymentIntelligence({
    now: NOW,
    currency: 'USD',
    payment: { status: 'overdue', label: 'Overdue', billed: 100, paid: 30, outstanding: 70, overdueAmount: 70 },
    quotations: [],
    invoices: [{ id: 'i1', number: 'INV-1', amount: 100, paid: 30, outstanding: 70, dueDate: daysAgo(10), overdue: true }],
    quotePayments: {},
  });
  const plan = (emails: CommEmail[], quotes: { id: string; number?: string; date?: Date; state: string; amount: number }[], p = payments, policy = POLICY) =>
    followUpPlan({ now: NOW, policy, quotations: quotes, communication: comm(emails, quotes), payments: p, emails });
  const sentQuote = { id: 'q1', number: '1001', date: daysAgo(10), state: 'sent', amount: 100 };

  it('no reply 3 days after our last email → follow-up due', () => {
    const [q] = plan([mail('e1', 'sent', 4, 'Quotation 1001')], [sentQuote]).filter((x) => x.kind === 'quotation');
    expect(q).toMatchObject({ status: 'due', attempts: 0, dueAt: daysAgo(1) });
  });
  it('emailed yesterday → scheduled, not yet due', () => {
    const [q] = plan([mail('e1', 'sent', 1, 'Quotation 1001')], [sentQuote]).filter((x) => x.kind === 'quotation');
    expect(q).toMatchObject({ status: 'scheduled', dueAt: new Date(daysAgo(1).getTime() + 3 * DAY) });
  });
  it('the customer replies before the follow-up → suppressed', () => {
    const [q] = plan([mail('e1', 'sent', 4, 'Quotation 1001'), mail('e2', 'received', 2, 'Re: Quotation 1001')], [sentQuote]).filter((x) => x.kind === 'quotation');
    expect(q.status).toBe('suppressed');
  });
  it('accepted, rejected or expired → suppressed (said only when emails were chasing it)', () => {
    for (const state of ['accepted', 'rejected', 'expired']) {
      const [q] = plan([mail('e1', 'sent', 4, 'Quotation 1001')], [{ ...sentQuote, state }]).filter((x) => x.kind === 'quotation');
      expect(q).toMatchObject({ status: 'suppressed' });
    }
    expect(plan([], [{ ...sentQuote, state: 'accepted' }]).filter((x) => x.kind === 'quotation')).toHaveLength(0);
  });
  it('the policy maximum stops the chasing', () => {
    const emails = [1, 2, 3, 4].map((n) => mail(`e${n}`, 'sent', 20 - n * 4, 'Quotation 1001'));
    const [q] = plan(emails, [sentQuote]).filter((x) => x.kind === 'quotation');
    expect(q).toMatchObject({ status: 'limit_reached', attempts: 3 });
  });
  it('no email found yet: due from the quotation date, marked inferred', () => {
    const [q] = plan([], [sentQuote]).filter((x) => x.kind === 'quotation');
    expect(q).toMatchObject({ status: 'due', provenance: 'inferred' });
  });
  it('overdue partial balance → payment reminder due, with the percentages in the reason', () => {
    const [p] = plan([], []).filter((x) => x.kind === 'payment');
    expect(p).toMatchObject({ status: 'due', attempts: 0 });
    expect(p.reason).toContain('30% paid');
    expect(p.reason).toContain('70%');
  });
  it('a reminder sent 2 days ago → the next is scheduled 7 days after it', () => {
    const [p] = plan([mail('r1', 'sent', 2, 'Reminder: invoice INV-1')], []).filter((x) => x.kind === 'payment');
    expect(p).toMatchObject({ status: 'scheduled', attempts: 1, dueAt: new Date(daysAgo(2).getTime() + 7 * DAY) });
  });
  it('balance reaches zero → reminders stop', () => {
    const paid = paymentIntelligence({
      now: NOW,
      currency: 'USD',
      payment: { status: 'paid', label: 'Paid', billed: 100, paid: 100, outstanding: 0, overdueAmount: 0 },
      quotations: [],
      invoices: [{ id: 'i1', number: 'INV-1', amount: 100, paid: 100, outstanding: 0, dueDate: daysAgo(10), overdue: false }],
      quotePayments: {},
    });
    expect(plan([], [], paid).filter((x) => x.kind === 'payment')).toHaveLength(0);
  });
});

describe('lifecycle — flexible paths', () => {
  const emptyPayments = paymentIntelligence({
    now: NOW,
    currency: 'USD',
    payment: { status: 'nothing_due', label: 'Nothing due', billed: 0, paid: 0, outstanding: 0, overdueAmount: 0 },
    quotations: [],
    invoices: [],
    quotePayments: {},
  });
  const run = (over: Partial<Parameters<typeof lifecycle>[0]> = {}) =>
    lifecycle({
      now: NOW,
      firstSeenAt: daysAgo(30),
      sources: ['Hoops'],
      inquiry: { count: 0, open: false, actioned: false },
      quotations: [],
      communication: comm([]),
      invoices: [],
      payment: emptyPayments,
      orders: { count: 0 },
      repeatMinOrders: 2,
      ...over,
    });
  const state = (l: ReturnType<typeof lifecycle>, key: string) => l.steps.find((s) => s.key === key)?.state;

  it('new customer from the CRM, nothing else: discovered, enquiry skipped (not failed)', () => {
    const l = run();
    expect(l.stage).toBe('Customer discovered');
    expect(state(l, 'enquiry')).toBe('skipped');
    expect(l.steps.find((s) => s.key === 'discovered')?.detail).toContain('Hoops');
  });
  it('quotation created but still a draft is not "sent"', () => {
    const l = run({ quotations: [{ id: 'q1', number: '1001', date: daysAgo(2), state: 'draft' }] });
    expect(state(l, 'quotation_created')).toBe('done');
    expect(state(l, 'quotation_sent')).toBe('waiting');
  });
  it('rejected quotation closes the path without an order', () => {
    const l = run({ quotations: [{ id: 'q1', number: '1001', date: daysAgo(2), state: 'rejected' }] });
    expect(state(l, 'quotation_decided')).toBe('closed');
    expect(l.stage).toBe('Quotation rejected');
  });
  it('expired is calculated from the validity date', () => {
    const l = run({ quotations: [{ id: 'q1', number: '1001', date: daysAgo(40), state: 'expired', expiresAt: daysAgo(10) }] });
    expect(l.steps.find((s) => s.key === 'quotation_decided')).toMatchObject({ state: 'closed', provenance: 'calculated', at: daysAgo(10) });
  });
  it('accepted, invoiced and 30% paid → partially paid is the current step', () => {
    const payment = paymentIntelligence({
      now: NOW,
      currency: 'USD',
      payment: { status: 'partially_paid', label: 'Partially paid', billed: 100, paid: 30, outstanding: 70, overdueAmount: 0 },
      quotations: [],
      invoices: [],
      quotePayments: {},
    });
    const l = run({
      quotations: [{ id: 'q1', number: '1001', date: daysAgo(20), state: 'accepted' }],
      invoices: [{ id: 'i1', date: daysAgo(10) }],
      payment,
      orders: { count: 1, lastOrderAt: daysAgo(10) },
    });
    expect(state(l, 'payment')).toBe('current');
    expect(l.steps.find((s) => s.key === 'payment')?.detail).toContain('30%');
    expect(state(l, 'repeat')).toBe('waiting');
  });
});

describe('health — score history explained', () => {
  const health = (paymentOverdue: number) =>
    scoreHealth({
      now: NOW,
      settings: DEFAULT_SETTINGS,
      lastActivityAt: daysAgo(1),
      orders: { count: 1, totalValue: 100 },
      peerRevenues: [],
      deals: { open: 0, won: 0, lost: 0 },
      quotes: [],
      paymentsTracked: true,
      payment: { billed: 100, paid: 100 - paymentOverdue, outstanding: paymentOverdue, overdueAmount: paymentOverdue, status: 'x' },
      invoices: [],
      email: { received: 0, sent: 0, unanswered: 0, weReplyInHours: null },
      unansweredEmails: [],
      calls: [],
      followUps: [],
      inquiry: { open: false, actioned: true },
      crmLost: false,
    });

  it('an invoice falling overdue lowers payment reliability, and says why', () => {
    const before = health(0);
    const after = health(70);
    const change = explainHealthChange({ day: '2026-12-06', score: before.score, parts: before.parts.map(({ key, score }) => ({ key, score })) }, after);
    expect(change?.changes).toEqual([expect.objectContaining({ key: 'payment', from: 100, to: 30, reason: expect.stringContaining('overdue') })]);
    expect(change!.to!).toBeLessThan(change!.from!);
  });
  it('no earlier snapshot, or nothing moved → nothing to explain', () => {
    const h = health(0);
    expect(explainHealthChange(undefined, h)).toBeNull();
    expect(explainHealthChange({ day: '2026-12-06', score: h.score, parts: h.parts.map(({ key, score }) => ({ key, score })) }, h)).toBeNull();
  });
  it('the follow-up policy lives in the existing settings, with safe limits', () => {
    expect(resolveSettings({})).toMatchObject({ followUpAfterDays: 3, maxFollowUps: 3, paymentReminderEveryDays: 7, maxPaymentReminders: 3 });
    expect(resolveSettings({ followUpAfterDays: 0, maxFollowUps: 99 })).toMatchObject({ followUpAfterDays: 1, maxFollowUps: 10 });
  });
});
