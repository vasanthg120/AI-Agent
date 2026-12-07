// Pure rules of the application-wide automation: Job board columns from their sources (job-automation.ts) and hand-set
// customer statuses that the connected systems have overtaken (customer-profile.builder overrideSuperseded).
import { buildCustomerProfile, overrideSuperseded, ProfileInput } from '../customer-intelligence/customer-profile.builder';
import { annotateAutomated, jobStatusChips } from '../customer-intelligence/job-statuses';
import type { QuotePaymentSummary, QuotePaymentTransaction } from '../customer-intelligence/quote-payment-status';
import { ColumnFact, decideColumn, hoopsJobFact, paymentFact, progressFact, purchasingFact } from './job-automation';

const NOW = new Date('2026-12-07T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const hoopsDeal = (sourceData: Record<string, unknown>) => ({ sourceProvider: 'hoops', sourceData });
const tx = (o: Partial<QuotePaymentTransaction>): QuotePaymentTransaction => ({
  id: 'sq-1',
  source: 'Square',
  kind: 'gateway',
  amount: 100,
  refunded: 0,
  net: 100,
  currency: 'AUD',
  date: daysAgo(1),
  counted: true,
  ...o,
});
const summary = (transactions: QuotePaymentTransaction[], o: Partial<QuotePaymentSummary> = {}): QuotePaymentSummary =>
  ({
    quoteId: 'q1',
    currency: 'AUD',
    quoteTotal: 1000,
    paidAmount: 0,
    outstandingAmount: 1000,
    status: 'unpaid',
    verifiedPaid: transactions.filter((t) => t.counted).reduce((s, t) => s + t.net, 0),
    reportedPaid: 0,
    basis: 'verified',
    sources: [],
    transactionIds: [],
    transactions,
    refundedAmount: 0,
    crmOutdated: false,
    ...o,
  }) as QuotePaymentSummary;

describe('Hoops job state (the same reading as the python-agent sync)', () => {
  it('reads in production, completed and voided; ignores other CRMs and quotes with no job', () => {
    expect(hoopsJobFact(hoopsDeal({ jobs: [{ number: '2373', completed: false }] }))).toEqual({ state: 'in_production', jobNumbers: ['2373'] });
    expect(hoopsJobFact(hoopsDeal({ jobs: [{ number: '2373', completed: true, completedAt: '2026-12-01T00:00:00Z' }] }))).toMatchObject({
      state: 'completed',
      jobNumbers: ['2373'],
      completedAt: new Date('2026-12-01T00:00:00Z'),
    });
    // A voided job doesn't count; when every job is voided the job was voided.
    expect(hoopsJobFact(hoopsDeal({ jobs: [{ number: '1', voided: true }, { number: '2', completed: true }] }))).toMatchObject({ state: 'completed', jobNumbers: ['2'] });
    expect(hoopsJobFact(hoopsDeal({ jobs: [{ number: '1', voided: true }] }))).toMatchObject({ state: 'voided' });
    // Older records carry just the job number.
    expect(hoopsJobFact(hoopsDeal({ jobNumber: '88', completed: true }))).toMatchObject({ state: 'completed', jobNumbers: ['88'] });
    // A voided QUOTE that never became a job, a quote with no job, another CRM: nothing to say.
    expect(hoopsJobFact(hoopsDeal({ voided: true, status: 'VOIDED' }))).toBeUndefined();
    expect(hoopsJobFact(hoopsDeal({ status: 'SENT' }))).toBeUndefined();
    expect(hoopsJobFact({ sourceProvider: 'prospectconnect', sourceData: { jobs: [{ number: '1', completed: true }] } })).toBeUndefined();
    expect(hoopsJobFact(null)).toBeUndefined();
  });

  it('completed → Done (replaces anything); in production fills only an empty column; voided only notes', () => {
    expect(progressFact(hoopsDeal({ jobs: [{ number: '7', completed: true }] }))).toMatchObject({ key: 'progress', desired: 'done', replaceable: 'any', source: 'Hoops' });
    expect(progressFact(hoopsDeal({ jobs: [{ number: '7' }] }))).toMatchObject({ desired: 'in_progress', replaceable: [] });
    const voided = progressFact(hoopsDeal({ jobs: [{ number: '7', voided: true }] }))!;
    expect(voided.desired).toBeUndefined();
    expect(voided.keptNote).toMatch(/voided — review/);
  });
});

describe('payments a provider confirmed → Overall Status', () => {
  it('only gateway/ledger transactions count; full → Received, part → Partially Paid, refunded → Waiting Payment', () => {
    expect(paymentFact(summary([tx({ net: 1000, amount: 1000 })]))).toMatchObject({ desired: 'received', source: 'Square' });
    expect(paymentFact(summary([tx({ net: 300 }), tx({ id: 'xero-1', source: 'Xero', net: 700 })]))).toMatchObject({ desired: 'received', source: 'Square + Xero' });
    expect(paymentFact(summary([tx({ net: 300 })]))).toMatchObject({ desired: 'partially_paid', replaceable: ['waiting_payment'] });
    expect(paymentFact(summary([tx({ net: 0, refunded: 100 })]))).toMatchObject({ desired: 'waiting_payment' });
  });

  it('never acts on CRM-reported or hand-recorded money, other currencies or uncounted (duplicate/failed) payments', () => {
    expect(paymentFact(undefined)).toBeUndefined();
    expect(paymentFact(summary([tx({ kind: 'recorded', source: 'Remittance', net: 1000 })]))).toBeUndefined();
    expect(paymentFact(summary([tx({ currency: 'USD', net: 1000 })]))).toBeUndefined();
    expect(paymentFact(summary([tx({ counted: false, net: 1000 })]))).toBeUndefined();
    expect(paymentFact(summary([], { reportedPaid: 1000, basis: 'reported', paidAmount: 1000 }))).toBeUndefined();
  });

  it('a part payment by card is not "part paid" when a verified remittance covers the rest', () => {
    expect(paymentFact(summary([tx({ net: 300 }), tx({ id: 'r1', kind: 'recorded', source: 'Remittance', net: 700 })]))).toBeUndefined();
  });
});

describe('purchase orders → Purchasing', () => {
  const po = (status: string) => ({ id: status + Math.random(), vendor: 'V', status });
  it('summarizes the POs; nothing ordered yet only fills an empty column', () => {
    expect(purchasingFact([])).toBeUndefined();
    expect(purchasingFact([po('received'), po('received')])).toMatchObject({ desired: 'received' });
    expect(purchasingFact([po('received'), po('ordered')])).toMatchObject({ desired: 'partially_received' });
    expect(purchasingFact([po('ordered'), po('ordered')])).toMatchObject({ desired: 'ordered' });
    expect(purchasingFact([po('ordered'), po('to_order')])).toMatchObject({ desired: 'partially_ordered' });
    expect(purchasingFact([po('to_order')])).toMatchObject({ desired: 'need_to_order', replaceable: [] });
  });
});

describe('the column decision: edge-triggered, never fighting a person', () => {
  const fact = (o: Partial<ColumnFact> = {}): ColumnFact => ({ key: 'progress', fact: 'hoops:completed:7', desired: 'done', replaceable: [], source: 'Hoops', said: 'x', ...o });
  it('sets an empty column; records a fact already true; never acts on the same fact twice', () => {
    expect(decideColumn(fact(), undefined, undefined)).toEqual({ set: 'done', remember: true });
    expect(decideColumn(fact(), 'done', undefined)).toEqual({ remember: true });
    expect(decideColumn(fact(), undefined, { fact: 'hoops:completed:7', applied: 'done' })).toEqual({ remember: false });
  });
  it('a person changing the column after the automation keeps it until the source says something new', () => {
    // Automation wrote Done for "completed"; a person moved it to Hold. Same fact again: untouched.
    expect(decideColumn(fact(), 'hold', { fact: 'hoops:completed:7', applied: 'done' })).toEqual({ remember: false });
    // A new fact may replace the value the automation itself wrote…
    expect(decideColumn(fact({ fact: 'hoops:in_production:7', desired: 'in_progress' }), 'done', { fact: 'hoops:completed:7', applied: 'done' })).toEqual({ set: 'in_progress', remember: true });
    // …but not a person's value it isn't allowed to replace: it is recorded and, where there is one, noted.
    expect(decideColumn(fact({ fact: 'paid:1000', desired: 'received', replaceable: ['waiting_payment'], keptNote: 'kept' }), 'ready_for_pickup', undefined)).toEqual({ remember: true, note: 'kept' });
    // 'any' replaces whatever is there (Hoops completing the job ends it, whatever the board said).
    expect(decideColumn(fact({ replaceable: 'any' }), 'hold', undefined)).toEqual({ set: 'done', remember: true });
  });
  it('a fact with no value to set is recorded once, with its note', () => {
    expect(decideColumn(fact({ desired: undefined, keptNote: 'review' }), 'active', undefined)).toEqual({ remember: true, note: 'review' });
  });
});

describe('chips say when a value was set automatically', () => {
  it('only while the column still holds what the automation wrote', () => {
    const at = new Date('2026-12-07T00:00:00Z');
    const chips = annotateAutomated(jobStatusChips({ progress: 'done', payment: 'complete' }), { progress: { fact: 'f', applied: 'done', source: 'Hoops', at }, payment: { fact: 'g', applied: 'received', source: 'Square', at } });
    expect(chips.find((c) => c.key === 'progress')!.sourceNote).toBe('Set automatically from Hoops on 2026-12-07');
    expect(chips.find((c) => c.key === 'payment')!.sourceNote).toBeUndefined();
    expect(annotateAutomated(jobStatusChips({}), undefined).every((c) => !c.sourceNote)).toBe(true);
  });
});

describe('a hand-set customer status is set aside when the connected systems change', () => {
  it('only material changes count; time passing does not; unknown history keeps the old behaviour', () => {
    expect(overrideSuperseded('payment', 'partially_paid', 'partially_paid')).toBe(false);
    expect(overrideSuperseded('payment', 'partially_paid', 'paid')).toBe(true);
    expect(overrideSuperseded('payment', 'paid', 'partially_paid')).toBe(true); // a refund
    expect(overrideSuperseded('payment', 'unpaid', 'overdue')).toBe(false);
    expect(overrideSuperseded('payment', 'partially_paid', 'overdue')).toBe(false);
    expect(overrideSuperseded('quote', 'sent', 'expired')).toBe(false);
    expect(overrideSuperseded('quote', 'sent', 'accepted')).toBe(true);
    expect(overrideSuperseded('email', 'not_replied', 'follow_up')).toBe(false);
    expect(overrideSuperseded('email', 'not_replied', 'reply_needed')).toBe(true); // the customer wrote
    expect(overrideSuperseded('inquiry', 'new', 'open')).toBe(false);
    expect(overrideSuperseded('payment', undefined, 'paid')).toBe(false);
    expect(overrideSuperseded('followUp', 'none', 'overdue')).toBe(false);
  });

  const base = (over: Partial<ProfileInput>): ProfileInput => ({
    now: NOW,
    currency: 'AUD',
    paymentsTracked: true,
    enquiries: [],
    deals: [],
    quotations: [{ id: 'q1', number: 'Q-1', date: daysAgo(40), amount: 1000, paidAmount: 0, state: 'accepted' }],
    invoices: [{ id: 'i1', number: 'INV-1', date: daysAgo(39), value: 1000, status: 'invoiced', quotationId: 'q1', dueDate: daysAgo(-10) }],
    payments: [{ quotationId: 'q1', amount: 300, date: daysAgo(30) }],
    email: { hasAddress: true, received: 0, sent: 0, unanswered: 0 },
    ...over,
  });
  const paid = { payment: { status: 'paid', by: 'Sanjay', at: daysAgo(5), systemsSaid: 'partially_paid' } };

  it('stands while the systems still say what they said; set aside, and explained, once a refund changes them', () => {
    const standing = buildCustomerProfile(base({ overrides: paid })).stages.find((s) => s.key === 'payment')!;
    expect(standing).toMatchObject({ status: 'paid', manual: { label: 'Paid', automatic: 'Part paid', automaticStatus: 'partially_paid' } });

    // The customer's $300 was refunded in the provider: they now owe everything.
    const refunded = buildCustomerProfile(base({ overrides: paid, payments: [] }));
    const stage = refunded.stages.find((s) => s.key === 'payment')!;
    expect(stage.status).toBe('unpaid');
    expect(stage.manual).toBeUndefined();
    expect(stage.superseded).toMatchObject({ label: 'Paid', by: 'Sanjay', systemsSaid: 'partially_paid' });
    expect(refunded.gaps).toEqual(expect.arrayContaining([expect.stringMatching(/Payment: your team’s “Paid” was set aside/)]));
    expect(refunded.flags).toContain('payment_pending');
  });

  it('a status set before this was recorded (no systemsSaid) keeps standing as before', () => {
    const legacy = buildCustomerProfile(base({ overrides: { payment: { status: 'paid', by: 'Sanjay', at: daysAgo(5) } }, payments: [] }));
    expect(legacy.stages.find((s) => s.key === 'payment')).toMatchObject({ status: 'paid', manual: { label: 'Paid' } });
  });
});
