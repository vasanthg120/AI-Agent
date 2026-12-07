import {
  dropLedgerDuplicates,
  ledgerDate,
  myobContactEmails,
  normalizeMyobPayments,
  normalizeXeroInvoices,
  normalizeXeroPayments,
  normalizeZohoBooksInvoices,
  normalizeZohoBooksPayments,
  xeroContactEmails,
} from '../customer-intelligence/accounting-payments';
import { crmInvoiceStatedPaid } from '../customer-intelligence/customer-directory.service';
import { addressesIn, answeredAt, gmailMessageRecord } from '../customer-intelligence/customer-mail-messages';
import type { PlannedFollowUp } from '../customer-intelligence/customer-lifecycle';
import { summarizeQuotePayment } from '../customer-intelligence/quote-payment-status';
import { cleanSettings, cycleKeyOf, decide, DEFAULT_AUTOMATION_SETTINGS, nextWorkingTime } from './follow-up-automation';
import { canTransition, providerConfirmation, saysRemittanceReceived, statusAfterDetails, verificationGaps } from './remittance';

const ORG = 'org-1';
const DAY = 86_400_000;

describe('accounting ledgers → normalized payments', () => {
  it('reads Xero dates in both JSON and ISO forms', () => {
    expect(ledgerDate('/Date(1455667200000+0000)/')?.toISOString()).toBe('2016-02-17T00:00:00.000Z');
    expect(ledgerDate('2026-12-01')?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(ledgerDate('nonsense')).toBeUndefined();
  });

  it('Xero: receivable payments only, minor units, deleted = cancelled, contact email attached', () => {
    const emails = xeroContactEmails([{ ContactID: 'c1', EmailAddress: 'John.Deo@Example.com' }]);
    const out = normalizeXeroPayments(
      ORG,
      [
        { PaymentID: 'p1', Date: '/Date(1764547200000+0000)/', Amount: 300, Reference: 'DEP-1', PaymentType: 'ACCRECPAYMENT', Status: 'AUTHORISED', IsReconciled: true, Invoice: { InvoiceID: 'i1', InvoiceNumber: 'INV-1025', CurrencyCode: 'AUD', Contact: { ContactID: 'c1', Name: 'John Deo' } } },
        { PaymentID: 'p2', Date: '2026-12-02', Amount: 50, PaymentType: 'ACCPAYPAYMENT', Status: 'AUTHORISED', Invoice: { InvoiceNumber: 'BILL-9', CurrencyCode: 'AUD' } },
        { PaymentID: 'p3', Date: '2026-12-03', Amount: 200, PaymentType: 'ACCRECPAYMENT', Status: 'DELETED', Invoice: { InvoiceNumber: 'INV-1025', CurrencyCode: 'AUD', Contact: { ContactID: 'c1' } } },
      ],
      emails,
    );
    expect(out.map((p) => [p.providerPaymentId, p.amount, p.paymentStatus, p.invoiceNumber, p.matchedEmailKey, p.bankReconciled])).toEqual([
      ['p1', 30000, 'completed', 'INV-1025', 'john.deo@example.com', true],
      ['p3', 20000, 'cancelled', 'INV-1025', 'john.deo@example.com', false],
    ]);
  });

  it('Xero invoices: receivables with paid / due', () => {
    const [i] = normalizeXeroInvoices(ORG, [{ Type: 'ACCREC', InvoiceID: 'i1', InvoiceNumber: 'INV-1025', Total: 1000, AmountPaid: 300, AmountDue: 700, CurrencyCode: 'aud', Status: 'AUTHORISED' }, { Type: 'ACCPAY', InvoiceID: 'b' }]);
    expect(i).toMatchObject({ invoiceNumber: 'INV-1025', total: 1000, amountPaid: 300, amountDue: 700, currency: 'AUD' });
  });

  it('Zoho Books: splits a payment applied to several invoices by its detail; base currency when none is given', () => {
    const details = new Map([['zp1', { invoices: [{ invoice_id: 'a', invoice_number: 'INV-1', amount_applied: 100 }, { invoice_id: 'b', invoice_number: 'INV-2', amount_applied: 50 }] }]]);
    const out = normalizeZohoBooksPayments(
      ORG,
      [
        { payment_id: 'zp1', date: '2026-12-01', amount: 150, bcy_amount: 150, invoice_numbers: 'INV-1, INV-2', reference_number: 'R1', customer_id: 'cu1' },
        { payment_id: 'zp2', date: '2026-12-02', amount: 80, bcy_amount: 80, invoice_numbers: 'INV-3', customer_id: 'cu1', email: 'a@b.co' },
        { payment_id: 'zp3', date: '2026-12-02', amount: 90, bcy_amount: 90, invoice_numbers: 'INV-4, INV-5' },
      ],
      { baseCurrency: 'aud', details },
    );
    expect(out.map((p) => [p.providerPaymentId, p.invoiceNumber, p.amount, p.currency])).toEqual([
      ['zp1:a', 'INV-1', 10000, 'AUD'],
      ['zp1:b', 'INV-2', 5000, 'AUD'],
      ['zp2', 'INV-3', 8000, 'AUD'],
      // Several invoices and no detail: kept whole with NO invoice number (never credited to the wrong one).
      ['zp3', undefined, 9000, 'AUD'],
    ]);
    const [inv] = normalizeZohoBooksInvoices(ORG, [{ invoice_id: 'x', invoice_number: 'INV-1', total: 1000, balance: 250, status: 'partially_paid' }], 'AUD');
    expect(inv).toMatchObject({ amountPaid: 750, amountDue: 250, currency: 'AUD' });
  });

  it('MYOB: one record per invoice allocation; no currency anywhere → stored without one (never counted)', () => {
    const emails = myobContactEmails([{ UID: 'u1', Addresses: [{ Email: '' }, { Email: 'jd@example.com' }] }]);
    const out = normalizeMyobPayments(ORG, [{ UID: 'm1', Date: '2026-12-01T00:00:00', AmountReceived: 500, ReceiptNumber: 'CR0001', Customer: { UID: 'u1', Name: 'John Deo' }, Invoices: [{ UID: 'iv1', Number: '00001025', AmountApplied: 500 }] }], { emails });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ providerPaymentId: 'm1:iv1', invoiceNumber: '00001025', amount: 50000, currency: '', matchedEmailKey: 'jd@example.com' });
  });

  it('drops a ledger copy of a gateway payment (shared reference, or same amount within 2 days) — never a gateway payment', () => {
    const sq = { id: 'sqpay1', provider: 'square', amount: 30000, refundedAmount: 0, currency: 'AUD', status: 'completed', date: new Date('2026-12-01T03:00:00Z') };
    const xeroSame = { id: 'xero:p1', provider: 'xero', amount: 30000, refundedAmount: 0, currency: 'AUD', status: 'completed', date: new Date('2026-12-02T00:00:00Z') };
    const xeroOther = { id: 'xero:p2', provider: 'xero', amount: 20000, refundedAmount: 0, currency: 'AUD', status: 'completed', date: new Date('2026-12-05T00:00:00Z') };
    const { kept, duplicates } = dropLedgerDuplicates([sq, xeroSame, xeroOther]);
    expect(kept.map((p) => p.id)).toEqual(['sqpay1', 'xero:p2']);
    expect(duplicates[0]).toMatchObject({ payment: { id: 'xero:p1' }, duplicateOf: { id: 'sqpay1' } });
    const byRef = dropLedgerDuplicates([sq, { ...xeroOther, transactionReference: 'SQPAY1' }]);
    expect(byRef.kept.map((p) => p.id)).toEqual(['sqpay1']);
    // The ledger said which invoice the money paid; the gateway copy that survives keeps that link.
    const adopt = dropLedgerDuplicates([sq, { ...xeroSame, transactionReference: 'INV-3001' }]);
    expect(adopt.kept).toEqual([{ ...sq, transactionReference: 'INV-3001' }]);
    // …but never overwrites a reference the gateway payment already has.
    expect(dropLedgerDuplicates([{ ...sq, transactionReference: 'HOOPS-1' }, { ...xeroSame, transactionReference: 'INV-3001' }]).kept[0].transactionReference).toBe('HOOPS-1');
    // Two ledger payments are never compared with each other.
    expect(dropLedgerDuplicates([xeroSame, { ...xeroSame, id: 'xero:p9' }]).kept).toHaveLength(2);
  });
});

describe('Hoops invoice balance (CRM-reported)', () => {
  it('reads paid = total − balance, only when Hoops gives both', () => {
    expect(crmInvoiceStatedPaid({ sourceData: { invoice: { totalAmount: 1000, balance: 700 } } })).toBe(300);
    expect(crmInvoiceStatedPaid({ sourceData: { invoice: { totalAmount: 1000, balance: 0 } } })).toBe(1000);
    expect(crmInvoiceStatedPaid({ sourceData: { invoice: { totalAmount: 1000 } } })).toBeUndefined();
    expect(crmInvoiceStatedPaid({ sourceData: {} })).toBeUndefined();
  });

  const at = new Date('2026-12-01T00:00:00Z');
  const square = (id: string, cents: number) => ({ id, provider: 'square', amount: cents, currency: 'AUD', status: 'completed', date: at, refundedAmount: 0, links: { quote: { id: 'q1' } } });

  it('is shown as reported, never proof, and never lowers or doubles verified money', () => {
    const reportedOnly = summarizeQuotePayment({ quoteId: 'q1', quoteTotal: 1000, currency: 'AUD', gatewayPayments: [], crmStatedPaid: 300, crmSource: 'Hoops' });
    expect(reportedOnly).toMatchObject({ paidAmount: 300, verifiedPaid: 0, reportedPaid: 300, basis: 'reported', status: 'partially_paid', crmUnverified: true, crmReported: { statedPaid: 300, source: 'Hoops' } });
    // Square already shows the same $300: counted once.
    const same = summarizeQuotePayment({ quoteId: 'q1', quoteTotal: 1000, currency: 'AUD', gatewayPayments: [square('s1', 30000)], crmStatedPaid: 300, crmSource: 'Hoops' });
    expect(same).toMatchObject({ paidAmount: 300, verifiedPaid: 300, reportedPaid: 0 });
    // Hoops lags behind Square: verified wins, Hoops flagged outdated.
    const lag = summarizeQuotePayment({ quoteId: 'q1', quoteTotal: 1000, currency: 'AUD', gatewayPayments: [square('s1', 30000), square('s2', 20000)], crmStatedPaid: 300, crmSource: 'Hoops' });
    expect(lag).toMatchObject({ paidAmount: 500, crmOutdated: true });
    // Absent: exactly as before.
    expect(summarizeQuotePayment({ quoteId: 'q1', quoteTotal: 1000, currency: 'AUD', gatewayPayments: [] })).toMatchObject({ paidAmount: 0, basis: 'none', crmOutdated: false, crmUnverified: false });
  });
});

describe('remittance rules', () => {
  const base = { status: 'received' as const, quoteId: 'q1', amount: 1000, paymentDate: new Date('2026-12-01'), reference: 'RA-77', evidence: [{ kind: 'provider_reference' as const, reference: 'hoops://att/1', addedBy: 'u', addedAt: new Date() }] };

  it('recognises a remittance RECEIVED, not one only expected', () => {
    for (const s of ['Remittance Received', 'TBC Remittance Received', 'tbc_remittance_received', 'Remittance']) expect([s, saysRemittanceReceived(s)]).toEqual([s, true]);
    for (const s of ['Waiting for Remittance', 'waiting_remittance', 'Awaiting remittance', 'Paid', '', undefined]) expect([s, saysRemittanceReceived(s)]).toEqual([s, false]);
  });

  it('lists what stops verification, and only complete details + evidence await verification', () => {
    expect(verificationGaps(base, 'AUD')).toEqual([]);
    expect(verificationGaps({ ...base, evidence: [] }).join(' ')).toMatch(/Attach the remittance advice/);
    expect(verificationGaps({ ...base, currency: 'USD' }, 'AUD').join(' ')).toMatch(/never combined/);
    expect(statusAfterDetails(base)).toBe('awaiting_verification');
    expect(statusAfterDetails({ ...base, reference: '' })).toBe('received');
  });

  it('allows only the defined transitions', () => {
    expect(canTransition('received', 'verify')).toBe(true);
    expect(canTransition('rejected', 'verify')).toBe(false);
    expect(canTransition('verified', 'confirm_settlement')).toBe(true);
    expect(canTransition('received', 'confirm_settlement')).toBe(false);
    expect(canTransition('paid', 'reject')).toBe(true);
    expect(canTransition('rejected', 'reopen')).toBe(true);
  });

  it('is confirmed by a provider payment on the same quotation (reference, or amount within 2 days) — never otherwise', () => {
    const summary = (transactions: object[]) => ({ transactions }) as never;
    const t = (id: string, net: number, date: Date, reference?: string) => ({ id, kind: 'gateway', counted: true, source: 'Xero', net, date, reference });
    expect(providerConfirmation(base, summary([t('x1', 1000, new Date('2026-12-02'))]))).toMatchObject({ provider: 'Xero', paymentId: 'x1' });
    expect(providerConfirmation(base, summary([t('x1', 5, new Date('2026-12-20'), 'RA-77')]))).toMatchObject({ paymentId: 'x1' });
    expect(providerConfirmation(base, summary([t('x1', 1000, new Date('2026-12-10'))]))).toBeUndefined();
    // Once verified, only its OWN recorded payment being found to be a provider payment's twin confirms it.
    const verified = { ...base, status: 'verified' as const, quotePaymentId: 'qp1' };
    expect(providerConfirmation(verified, summary([t('x1', 1000, new Date('2026-12-02')), { id: 'qp1', kind: 'recorded', counted: false, duplicateOf: 'x1' }]))).toMatchObject({ paymentId: 'x1' });
    expect(providerConfirmation(verified, summary([{ id: 'qp1', kind: 'recorded', counted: true }]))).toBeUndefined();
  });
});

describe('Gmail metadata → customer mail', () => {
  const customers = new Set(['john@deo.example']);
  const msg = (labelIds: string[], from: string, to: string) => ({ id: 'm1', threadId: 't1', labelIds, internalDate: String(Date.parse('2026-12-01T09:00:00Z')), payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: 'Quote Q-1025' }, { name: 'Message-ID', value: '<a@b>' }] } });

  it('parses addresses, direction, and keeps only mail with a known customer', () => {
    expect(addressesIn('"Deo, John" <John@Deo.example>, sales@us.example')).toEqual(['john@deo.example', 'sales@us.example']);
    const sent = gmailMessageRecord({ organizationId: ORG, userId: 'u', mailboxEmail: 'sales@us.example', customerKeys: customers }, msg(['SENT'], 'Sales <sales@us.example>', 'John <john@deo.example>'));
    expect(sent).toMatchObject({ direction: 'sent', customerAddresses: ['john@deo.example'], subject: 'Quote Q-1025', threadId: 't1' });
    const received = gmailMessageRecord({ organizationId: ORG, userId: 'u', mailboxEmail: 'sales@us.example', customerKeys: customers }, msg(['INBOX'], 'john@deo.example', 'sales@us.example'));
    expect(received?.direction).toBe('received');
    expect(gmailMessageRecord({ organizationId: ORG, userId: 'u', mailboxEmail: 'sales@us.example', customerKeys: customers }, msg(['INBOX'], 'stranger@x.example', 'sales@us.example'))).toBeNull();
    expect(gmailMessageRecord({ organizationId: ORG, userId: 'u', mailboxEmail: 'sales@us.example', customerKeys: customers }, msg(['DRAFT'], 'sales@us.example', 'john@deo.example'))).toBeNull();
  });

  it('a received email is answered by a later message of ours in the same thread', () => {
    const r = { threadId: 't1', at: new Date('2026-12-01T09:00:00Z') };
    expect(answeredAt(r, [{ threadId: 't1', at: new Date('2026-12-01T08:00:00Z') }])).toBeUndefined();
    expect(answeredAt(r, [{ threadId: 't1', at: new Date('2026-12-01T11:00:00Z') }])?.toISOString()).toBe('2026-12-01T11:00:00.000Z');
    expect(answeredAt(r, [{ threadId: 't2', at: new Date('2026-12-02T11:00:00Z') }])).toBeUndefined();
  });
});

describe('follow-up automation rules', () => {
  const settings = { ...DEFAULT_AUTOMATION_SETTINGS, enabled: true, holidays: ['2026-12-25'] };
  const tz = 'Australia/Sydney';

  it('moves a due time into the next working window (hours, weekends, holidays, DST-safe)', () => {
    // Saturday 12 Dec 2026 10:00 Sydney (AEDT, UTC+11) → Monday 14 Dec 09:00 Sydney.
    expect(nextWorkingTime(new Date('2026-12-11T23:00:00Z'), settings, tz).toISOString()).toBe('2026-12-13T22:00:00.000Z');
    // Thursday 24 Dec 18:00 Sydney → Friday 25 is a holiday → Monday 28 Dec 09:00.
    expect(nextWorkingTime(new Date('2026-12-24T07:00:00Z'), settings, tz).toISOString()).toBe('2026-12-27T22:00:00.000Z');
    // Already inside the window: unchanged.
    const inside = new Date('2026-12-14T00:00:00Z'); // Mon 11:00 Sydney
    expect(nextWorkingTime(inside, settings, tz)).toEqual(inside);
  });

  it('cleans settings: off by default, sane hours, valid days only', () => {
    expect(cleanSettings(undefined).enabled).toBe(false);
    expect(cleanSettings({ startHour: 18, endHour: 9 } as never)).toMatchObject({ startHour: 18, endHour: 19 });
    expect(cleanSettings({ workDays: [0, 1, 9, 2], holidays: ['x', '2026-01-26'], suppressedEmails: ['A@B.com', 'nope'] } as never)).toMatchObject({ workDays: [1, 2], holidays: ['2026-01-26'], suppressedEmails: ['a@b.com'] });
  });

  const item = (over: Partial<PlannedFollowUp> = {}): PlannedFollowUp => ({ key: 'quote:q1', kind: 'quotation', refId: 'q1', label: 'Quotation Q-1025', status: 'due', dueAt: new Date('2026-12-10T00:00:00Z'), attempts: 0, maxAttempts: 3, reason: 'No answer', provenance: 'calculated', ...over });
  const now = new Date('2026-12-14T00:00:00Z');

  it('creates one task per due follow-up cycle, never twice', () => {
    const first = decide({ plan: [item()], openTasks: [], existingCycleKeys: new Set(), optedOut: false, suppressed: false, now, settings, timeZone: tz });
    expect(first.create.map((c) => [c.cycleKey, c.title])).toEqual([['quote:q1#1', 'Follow up Quotation Q-1025']]);
    const again = decide({ plan: [item()], openTasks: [{ id: 't1', key: 'quote:q1', cycleKey: 'quote:q1#1' }], existingCycleKeys: new Set(['quote:q1#1']), optedOut: false, suppressed: false, now, settings, timeZone: tz });
    expect(again.create).toEqual([]);
    expect(again.close).toEqual([]);
  });

  it('closes the task when the customer replied, the quote was decided, it was paid, or the follow-up was sent', () => {
    const open = [{ id: 't1', key: 'quote:q1', cycleKey: 'quote:q1#1' }];
    const run = (plan: PlannedFollowUp[], extra: { optedOut?: boolean } = {}) => decide({ plan, openTasks: open, existingCycleKeys: new Set(['quote:q1#1']), optedOut: !!extra.optedOut, suppressed: false, now, settings, timeZone: tz });
    expect(run([item({ status: 'suppressed', reason: 'They replied on 2026-12-12' })]).close[0].reason).toMatch(/They replied/);
    expect(run([]).close[0].reason).toMatch(/nothing is outstanding/);
    // The follow-up was sent: attempts advanced → old task done, the next cycle gets its own task when due.
    const sentOne = run([item({ attempts: 1 })]);
    expect(sentOne.close[0].reason).toMatch(/was sent/);
    expect(sentOne.create.map((c) => c.cycleKey)).toEqual([cycleKeyOf(item({ attempts: 1 }))]);
    expect(run([item({ status: 'limit_reached', reason: '3 follow-ups sent' })]).close[0].reason).toMatch(/Stopped/);
    const opted = run([item()], { optedOut: true });
    expect(opted.close[0].reason).toMatch(/opted out/);
    expect(opted.create).toEqual([]);
  });
});
