import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { createConnection, Connection, Model, Types } from 'mongoose';
import { of, throwError } from 'rxjs';
import { balanceOf, effectiveStatus, findDuplicates } from './finance-calculations';
import { FinanceDashboardService } from './finance-dashboard.service';
import { FinanceDocumentsService } from './finance-documents.service';
import { FinanceExchangeRatesService } from './finance-exchange-rates.service';
import { FinanceExportService } from './finance-export.service';
import { withDocumentAmounts } from './finance-summary.service';
import { FinanceDocument, FinanceDocumentDocument, FinanceDocumentSchema } from './schemas/finance-document.schema';
import { FinanceExchangeRate, FinanceExchangeRateDocument, FinanceExchangeRateSchema } from './schemas/finance-exchange-rate.schema';

// Finance totals, overdue and payments against a real Mongo: what is added up,
// in which currency, what is owed, and that one payment is one payment.

const PREFIX = `jest-finance-totals-${Date.now()}`;
const NOW = new Date('2026-12-17T20:00:00.000Z'); // 18 December in Kolkata and Sydney, still the 17th in London.

describe('Finance totals (real Mongo)', () => {
  let connection: Connection;
  let docs: Model<FinanceDocumentDocument>;
  let dashboard: FinanceDashboardService;
  let rates: FinanceExchangeRatesService;
  let service: FinanceDocumentsService;
  let extraction: jest.Mock;
  let metered: jest.Mock;
  const audit = { log: jest.fn(async () => undefined) };
  const organizations: Types.ObjectId[] = [];
  let n = 0;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    connection = await createConnection(uri).asPromise();
    docs = connection.model(FinanceDocument.name, FinanceDocumentSchema) as unknown as Model<FinanceDocumentDocument>;
    const rateModel = connection.model(FinanceExchangeRate.name, FinanceExchangeRateSchema) as unknown as Model<FinanceExchangeRateDocument>;
    rates = new FinanceExchangeRatesService(rateModel);
    dashboard = new FinanceDashboardService(docs, rates);
  });

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setTimeout', 'setImmediate', 'setInterval', 'nextTick', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] });
    extraction = jest.fn(() => of({ data: {} }));
    metered = jest.fn(async (_org: string, _user: string, _label: string, op: (id: string) => Promise<unknown>) => op('req-1'));
    service = new FinanceDocumentsService(
      docs,
      { upload: async () => 'grid-1', openDownloadStream: () => (async function* () { yield Buffer.from('%PDF-1.7'); })() } as never,
      { post: extraction } as never,
      { sign: () => 'token' } as never,
      { get: () => undefined } as never,
      { findAll: async () => [] } as never,
      { create: async () => undefined } as never,
      { getOne: jest.fn() } as never,
      { metered } as never,
      audit as never,
    );
  });
  afterEach(() => jest.useRealTimers());

  afterAll(async () => {
    const ids = organizations.map((o) => o.toString());
    await docs?.deleteMany({ $or: [{ organizationId: { $regex: `^${PREFIX}` } }, { organizationId: { $in: ids } }] });
    await connection?.collection('finance_exchange_rates').deleteMany({ $or: [{ organizationId: { $regex: `^${PREFIX}` } }, { organizationId: { $in: ids } }] });
    await connection?.collection('organizations').deleteMany({ _id: { $in: organizations } });
    await connection?.close();
  });

  /** An organization with its own time zone and reporting currency. */
  async function organization(fields: { timezone?: string; currency?: string }): Promise<string> {
    const _id = new Types.ObjectId();
    organizations.push(_id);
    await connection.collection('organizations').insertOne({ _id, name: PREFIX, slug: `${PREFIX}-${_id.toString()}`, ...fields });
    return _id.toString();
  }

  function add(organizationId: string, fields: Partial<FinanceDocument>) {
    n += 1;
    return docs.create({
      organizationId,
      uploadedBy: 'u',
      originalFilename: `doc-${n}.pdf`,
      mimeType: 'application/pdf',
      fileSizeBytes: 1,
      gridFsFileId: `g-${n}`,
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      vendorName: `Vendor ${n}`,
      invoiceNumber: `INV-${n}`,
      invoiceDate: '2026-12-01',
      ...fields,
    });
  }

  it('never adds two currencies together', async () => {
    const org = `${PREFIX}-currencies`;
    await add(org, { paymentAmount: 1000, currency: 'INR', vendorName: 'Both' });
    await add(org, { paymentAmount: 500, currency: 'inr ' });
    await add(org, { paymentAmount: 200, currency: 'USD', vendorName: 'Both' });

    const o = await dashboard.getOverview(org, {});
    expect(o.currencies).toEqual(['INR', 'USD']);
    expect(o.summary.totalVendorPayments).toEqual({
      count: 3,
      value: 1500,
      currency: 'INR',
      byCurrency: [
        { currency: 'INR', count: 2, value: 1500 },
        { currency: 'USD', count: 1, value: 200 },
      ],
    });
    expect(o.summary.pendingPayments.byCurrency.map((c) => [c.currency, c.value])).toEqual([['INR', 1500], ['USD', 200]]);
    expect(o.vendorSpending.breakdown.filter((b) => b.key === 'Both').map((b) => [b.currency, b.value])).toEqual([['INR', 1000], ['USD', 200]]);
    expect(o.monthlyExpenseTrend.at(-1)).toMatchObject({ period: '2026-12', amount: 1500, currency: 'INR' });
    // No rate entered: nothing is converted, and nothing pretends to be.
    expect(o.converted).toBeNull();
  });

  it('converts only at rates the organization entered, for the day of the invoice, and says which', async () => {
    const org = await organization({ currency: 'INR' });
    await add(org, { paymentAmount: 1000, currency: 'INR' });
    await add(org, { paymentAmount: 100, currency: 'USD', invoiceDate: '2026-11-10' });
    await add(org, { paymentAmount: 100, currency: 'USD', invoiceDate: '2026-12-10', amountPaid: 40, paymentStatus: 'partially_paid' });
    await add(org, { paymentAmount: 70, currency: 'EUR' });
    const rate = (asOf: string, value: number) => rates.upsert(org, 'u', { fromCurrency: 'USD', toCurrency: 'INR', asOf, rate: value, source: 'RBI reference rate' });
    await rate('2026-11-01', 80);
    await rate('2026-12-05', 90);

    const { converted, summary } = await dashboard.getOverview(org, {});
    expect(converted).toMatchObject({ currency: 'INR', totalVendorPayments: 1000 + 8000 + 9000, totalExpenses: 3600, pendingPayments: 1000 + 8000 + 5400, missingRates: ['EUR'] });
    expect(converted!.rates.map((r) => [r.asOf, r.rate, r.source])).toEqual(expect.arrayContaining([['2026-11-01', 80, 'RBI reference rate'], ['2026-12-05', 90, 'RBI reference rate']]));
    // The originals are still there, unconverted.
    expect(summary.totalVendorPayments.byCurrency.find((c) => c.currency === 'USD')!.value).toBe(200);
    await expect(rates.upsert(org, 'u', { fromCurrency: 'INR', toCurrency: 'INR', asOf: '2026-12-01', rate: 1, source: 'x' })).rejects.toThrow(BadRequestException);
  });

  it('leaves cancelled, repeated and unread documents out of the totals, and says how many', async () => {
    const org = `${PREFIX}-excluded`;
    await add(org, { paymentAmount: 1000, vendorName: 'Acme', invoiceNumber: 'A-1', invoiceDate: '2026-10-01' });
    const copy = await add(org, { paymentAmount: 1000, vendorName: 'ACME', invoiceNumber: 'a1' });
    await add(org, { paymentAmount: 9999, paymentStatus: 'cancelled' });
    await add(org, { paymentAmount: 9999, extractionStatus: 'processing' });
    await add(org, { paymentAmount: 9999, extractionStatus: 'failed' });
    // The AI couldn't read it, a person typed it in: it counts.
    await add(org, { paymentAmount: 50, extractionStatus: 'failed', reviewStatus: 'reviewed' });

    const o = await dashboard.getOverview(org, {});
    expect(o.summary.totalVendorPayments).toMatchObject({ count: 2, value: 1050 });
    expect(o.excluded).toEqual({ cancelled: 1, duplicate: 1, processing: 1, extractionFailed: 1 });

    // Still a repeat when the filter hides the original.
    const december = await dashboard.getOverview(org, { dateFrom: '2026-12-01' });
    expect(december.summary.totalVendorPayments.value).toBe(50);

    await service.update(copy._id.toString(), org, 'u', { duplicateDismissed: true });
    expect((await dashboard.getOverview(org, {})).summary.totalVendorPayments.value).toBe(2050);
  });

  it('counts what was actually paid as spent, and only what is still owed as pending', async () => {
    const org = `${PREFIX}-part`;
    await add(org, { paymentAmount: 1000, amountPaid: 400, paymentStatus: 'partially_paid', dueDate: '2026-12-01' });
    await add(org, { paymentAmount: 300, paymentStatus: 'paid', dueDate: '2026-11-01' });
    await add(org, { paymentAmount: 200, paymentStatus: 'partially_paid' }); // nobody recorded how much
    await add(org, { paymentAmount: 120, documentKind: 'credit_note' });

    const o = await dashboard.getOverview(org, {});
    expect(o.summary.totalVendorPayments.value).toBe(1500 - 120);
    expect(o.summary.totalExpenses.value).toBe(700);
    expect(o.summary.paymentsMade).toMatchObject({ count: 1, value: 300 });
    expect(o.summary.pendingPayments).toMatchObject({ count: 2, value: 800 });
    expect(o.summary.overduePayments).toMatchObject({ count: 1, value: 600 });
    expect(o.partPaymentsWithoutAmount).toBe(1);
  });

  describe('overdue', () => {
    const TODAY = '2026-12-18';
    const cases: [string, Partial<FinanceDocument>, string][] = [
      ['due today is not overdue', { paymentAmount: 10, dueDate: TODAY, paymentStatus: 'pending' }, 'pending'],
      ['due yesterday is', { paymentAmount: 10, dueDate: '2026-12-17', paymentStatus: 'pending' }, 'overdue'],
      ['marked overdue but not yet due is not', { paymentAmount: 10, dueDate: '2027-01-01', paymentStatus: 'overdue' }, 'pending'],
      ['overdue as written, with no due date to check', { paymentAmount: 10, paymentStatus: 'overdue' }, 'overdue'],
      ['partly paid and late is overdue', { paymentAmount: 10, amountPaid: 4, dueDate: '2026-12-01', paymentStatus: 'partially_paid' }, 'overdue'],
      ['partly paid and not late', { paymentAmount: 10, amountPaid: 4, dueDate: '2027-01-01', paymentStatus: 'pending' }, 'partially_paid'],
      ['fully paid, whatever the status says', { paymentAmount: 10, amountPaid: 10, dueDate: '2026-12-01', paymentStatus: 'pending' }, 'paid'],
      ['paid', { paymentAmount: 10, dueDate: '2026-12-01', paymentStatus: 'paid' }, 'paid'],
      ['settled by a credit', { paymentAmount: 10, amountCredited: 10, dueDate: '2026-12-01', paymentStatus: 'pending' }, 'paid'],
      ['cancelled is never overdue', { paymentAmount: 10, dueDate: '2026-12-01', paymentStatus: 'cancelled' }, 'cancelled'],
      ['an amount nobody could read is not overdue money', { paymentAmount: 0, dueDate: '2026-12-01', paymentStatus: 'pending' }, 'pending'],
      ['a due date that is no date', { paymentAmount: 10, dueDate: '01/12/2026', paymentStatus: 'pending' }, 'pending'],
      ['a credit note is not owed', { paymentAmount: 10, dueDate: '2026-12-01', paymentStatus: 'pending', documentKind: 'credit_note' }, 'paid'],
      ['cents that only look unpaid', { paymentAmount: 0.3, amountPaid: 0.1 + 0.2, dueDate: '2026-12-01', paymentStatus: 'pending' }, 'paid'],
    ];

    it.each(cases)('%s', (_name, fields, expected) => {
      expect(effectiveStatus(fields, TODAY)).toBe(expected);
    });

    it('means the same in the filter, the list, the dashboard and the export', async () => {
      const org = `${PREFIX}-overdue`;
      for (const [, fields] of cases) await add(org, fields);
      for (const status of ['pending', 'overdue', 'partially_paid', 'paid', 'cancelled'] as const) {
        const list = await service.listFiltered(org, { paymentStatus: [status], pageSize: 100 });
        expect({ status, count: list.total }).toEqual({ status, count: cases.filter(([, , s]) => s === status).length });
        expect(list.items.every((d) => d.effectiveStatus === status)).toBe(true);
      }
      const overdue = await service.listFiltered(org, { paymentStatus: ['overdue'], pageSize: 100 });
      const owed = overdue.items.reduce((sum, d) => sum + d.outstandingAmount, 0);
      const o = await dashboard.getOverview(org, {});
      expect(o.asOf).toBe(TODAY);
      expect(o.summary.overduePayments).toMatchObject({ count: overdue.total, value: owed });

      const { items, today, duplicates } = await service.listForExport(org, {}, 100);
      const rows = new FinanceExportService().buildRows(items, today, duplicates);
      expect(rows.filter((r) => r.paymentStatus === 'overdue').reduce((sum, r) => sum + r.outstandingAmount, 0)).toBe(owed);
    });

    it('turns on the organization’s own midnight', async () => {
      const [kolkata, london] = [await organization({ timezone: 'Asia/Kolkata' }), await organization({ timezone: 'Europe/London' })];
      for (const org of [kolkata, london]) await add(org, { paymentAmount: 10, dueDate: '2026-12-17' });
      expect((await dashboard.getOverview(kolkata, {})).summary.overduePayments.count).toBe(1);
      const there = await dashboard.getOverview(london, {});
      expect(there.summary.overduePayments.count).toBe(0);
      expect(there.summary.upcomingDuePayments.count).toBe(1);
    });
  });

  describe('recording payments', () => {
    it('adds up part payments, updates what is owed, and closes the invoice', async () => {
      const org = `${PREFIX}-pay`;
      const id = (await add(org, { paymentAmount: 1000, dueDate: '2026-12-01' }))._id.toString();
      const first = await service.recordPayment(id, org, 'u', { kind: 'payment', amount: 400, reference: 'UTR-1', paidOn: '2026-12-05' });
      expect(first).toMatchObject({ amountPaid: 400, outstandingAmount: 600, effectiveStatus: 'overdue', paymentStatus: 'partially_paid' });
      await service.recordPayment(id, org, 'u', { kind: 'credit', amount: 100 });
      const last = await service.recordPayment(id, org, 'u', { kind: 'payment', amount: 500 });
      expect(last).toMatchObject({ amountPaid: 900, amountCredited: 100, outstandingAmount: 0, effectiveStatus: 'paid' });
      await expect(service.recordPayment(id, org, 'u', { kind: 'payment', amount: 1 })).rejects.toThrow(ConflictException);

      const reversed = await service.recordPayment(id, org, 'u', { kind: 'reversal', reversesPaymentId: first.payments[0]._id.toString() });
      expect(reversed).toMatchObject({ amountPaid: 500, outstandingAmount: 400, effectiveStatus: 'overdue' });
      expect(reversed.payments).toHaveLength(4);
      await expect(service.recordPayment(id, org, 'u', { kind: 'reversal', reversesPaymentId: first.payments[0]._id.toString() })).rejects.toThrow(ConflictException);
    });

    it('records one payment once: double click, same reference, too much, or a repeated bill', async () => {
      const org = `${PREFIX}-once`;
      const doc = await add(org, { paymentAmount: 1000, vendorName: 'Same', invoiceNumber: 'S1' });
      const id = doc._id.toString();
      const pay = (extra: object) => service.recordPayment(id, org, 'u', { kind: 'payment', amount: 600, ...extra });

      const results = await Promise.all([1, 2, 3].map(() => pay({ idempotencyKey: 'click-1' })));
      expect(results.map((r) => r.amountPaid)).toEqual([600, 600, 600]);
      // Two different payments at once that together are more than is owed: one gets in.
      const id2 = (await add(org, { paymentAmount: 1000 }))._id.toString();
      const both = await Promise.allSettled(['a', 'b'].map((k) => service.recordPayment(id2, org, 'u', { kind: 'payment', amount: 600, idempotencyKey: k })));
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);

      await expect(pay({ amount: 500 })).rejects.toThrow(BadRequestException);
      await pay({ amount: 100, reference: 'UTR-9' });
      await expect(pay({ amount: 100, reference: 'utr-9' })).rejects.toThrow(ConflictException);
      await expect(pay({ amount: 10, paidOn: '2026-12-19' })).rejects.toThrow(BadRequestException);

      const copy = await add(org, { paymentAmount: 1000, vendorName: 'Same', invoiceNumber: 'S1' });
      await expect(service.recordPayment(copy._id.toString(), org, 'u', { kind: 'payment', amount: 1000 })).rejects.toThrow(ConflictException);
      // Another business can't see it, let alone pay it.
      await expect(service.recordPayment(id, `${PREFIX}-stranger`, 'u', { kind: 'payment', amount: 1 })).rejects.toThrow(NotFoundException);
      expect((await docs.findById(id))!.amountPaid).toBe(700);
    });

    it('an edit keeps the status and the amount paid in step, and can’t undo recorded payments', async () => {
      const org = `${PREFIX}-edit`;
      const id = (await add(org, { paymentAmount: 1000 }))._id.toString();
      expect(await service.update(id, org, 'u', { paymentStatus: 'paid' })).toMatchObject({ amountPaid: 1000, paymentStatus: 'paid' });
      const back = await service.update(id, org, 'u', { paymentStatus: 'partially_paid' });
      expect(balanceOf(back)).toMatchObject({ outstanding: 1000, paidAmountUnknown: true });
      expect(await service.update(id, org, 'u', { amountPaid: 250 })).toMatchObject({ paymentStatus: 'partially_paid', amountPaid: 250 });
      await expect(service.update(id, org, 'u', { amountPaid: 1001 })).rejects.toThrow(BadRequestException);

      const paid = await service.recordPayment(id, org, 'u', { kind: 'payment', amount: 50 });
      // What was already paid became the first entry: the history adds up.
      expect(paid.payments.map((p) => p.amount)).toEqual([250, 50]);
      expect(paid.amountPaid).toBe(300);
      await expect(service.update(id, org, 'u', { paymentStatus: 'paid' })).rejects.toThrow(BadRequestException);
      await expect(service.update(id, org, 'u', { paymentAmount: 200 })).rejects.toThrow(BadRequestException);
      // The form sends every field; the ones it didn't change don't count as changes.
      expect(await service.update(id, org, 'u', { paymentStatus: 'partially_paid', paymentAmount: 1000, department: 'IT' })).toMatchObject({ department: 'IT', amountPaid: 300 });
    });
  });

  describe('reading a file', () => {
    const pdf = (name = 'bill.pdf', content = '%PDF-1.7 …') => ({ originalname: name, mimetype: 'text/html', size: 9, buffer: Buffer.from(content) }) as Express.Multer.File;

    it('is charged under its own request id, which reaches the AI call', async () => {
      const doc = await service.upload(`${PREFIX}-read`, 'user-7', pdf());
      expect(metered).toHaveBeenCalledWith(`${PREFIX}-read`, 'user-7', `finance-extract:${doc._id.toString()}`, expect.any(Function));
      const form = (extraction.mock.calls[0] as unknown[])[1] as { getBuffer(): Buffer };
      expect(form.getBuffer().toString()).toMatch(/name="request_id"\r\n\r\nreq-1/);
    });

    it('with no credits nothing is read, and the file is kept with the reason', async () => {
      metered.mockRejectedValueOnce(new HttpException({ code: 'INSUFFICIENT_BALANCE', message: 'You have no credits left.' }, 402));
      const doc = await service.upload(`${PREFIX}-broke`, 'u', pdf());
      expect(extraction).not.toHaveBeenCalled();
      expect(doc).toMatchObject({ extractionStatus: 'failed', extractionError: 'You have no credits left.' });
    });

    it('never shows an internal address when it fails', async () => {
      extraction.mockReturnValueOnce(throwError(() => new Error('connect ECONNREFUSED http://python-agent.internal:8000')));
      const doc = await service.upload(`${PREFIX}-down`, 'u', pdf());
      expect(doc.extractionStatus).toBe('failed');
      expect(doc.extractionError).not.toMatch(/internal|8000|ECONN/);
    });

    it('reading it again keeps what a person corrected, and a failure keeps what was read', async () => {
      const org = `${PREFIX}-again`;
      extraction.mockReturnValueOnce(of({ data: { vendorName: 'Acmee', paymentAmount: 100, currency: 'usd', summary: 'An invoice.', dueDate: null } }));
      const doc = await service.upload(org, 'u', pdf());
      expect(doc).toMatchObject({ currency: 'USD', aiSummary: 'An invoice.', mimeType: 'application/pdf' });
      const id = doc._id.toString();
      await service.update(id, org, 'u', { vendorName: 'Acme', paymentAmount: 100 });

      extraction.mockReturnValueOnce(of({ data: { vendorName: 'Acmee', paymentAmount: 120, invoiceNumber: 'N1' } }));
      expect(await service.retryExtraction(id, org, 'u')).toMatchObject({ vendorName: 'Acme', paymentAmount: 120, invoiceNumber: 'N1' });

      extraction.mockReturnValueOnce(throwError(() => new Error('timeout')));
      expect(await service.retryExtraction(id, org, 'u')).toMatchObject({ extractionStatus: 'completed', paymentAmount: 120 });
    });

    it('a negative total is a credit note', async () => {
      extraction.mockReturnValueOnce(of({ data: { paymentAmount: -75, currency: 'INR' } }));
      expect(await service.upload(`${PREFIX}-credit`, 'u', pdf())).toMatchObject({ documentKind: 'credit_note', paymentAmount: 75 });
    });

    it.each([
      ['an HTML page named .pdf', 'invoice.pdf', '<html><script>alert(1)</script></html>'],
      ['an SVG named .png', 'logo.png', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
      ['HTML named .csv', 'rows.csv', '\ufeff  <!DOCTYPE html><html></html>'],
      ['a program named .xlsx', 'book.xlsx', 'MZ\u0090\u0000'],
      ['an .svg', 'x.svg', '<svg/>'],
      ['a double extension', 'invoice.pdf.html', '%PDF-1.7'],
      ['an empty file', 'empty.pdf', ''],
    ])('refuses %s before storing or charging', async (_name, filename, content) => {
      await expect(service.upload(`${PREFIX}-bad`, 'u', pdf(filename, content))).rejects.toThrow(BadRequestException);
      expect(metered).not.toHaveBeenCalled();
      expect(await docs.countDocuments({ organizationId: `${PREFIX}-bad` })).toBe(0);
    });
  });

  it('the AI summary’s amounts come from the documents, never from the AI', () => {
    const payments = [{ documentId: 'a', amount: 60, currency: 'AUD' }];
    const ai = { aiSummary: 's', prioritizedPayments: [{ documentId: 'a', amount: 6000, rationale: 'late' }, { documentId: 'made-up', amount: 5, rationale: 'x' }] };
    expect(withDocumentAmounts(ai, payments)).toEqual({
      aiSummary: 's',
      prioritizedPayments: [{ documentId: 'a', amount: 60, currency: 'AUD', rationale: 'late' }, { documentId: 'made-up', rationale: 'x' }],
    });
  });

  it('a repeat is the same vendor and number; unnamed vendors must match the amount too', () => {
    const doc = (id: string, f: object) => ({ id, originalFilename: `${id}.pdf`, paymentAmount: 10, ...f });
    const pairs = (...d: ReturnType<typeof doc>[]) => [...findDuplicates(d).entries()];
    expect(pairs(doc('a', { vendorName: 'X', invoiceNumber: '001' }), doc('b', { vendorName: 'x', invoiceNumber: '0-01' }))).toEqual([['b', 'a']]);
    expect(pairs(doc('a', { vendorName: 'X', invoiceNumber: '1' }), doc('b', { vendorName: 'Y', invoiceNumber: '1' }))).toEqual([]);
    expect(pairs(doc('a', { invoiceNumber: '1' }), doc('b', { invoiceNumber: '1', paymentAmount: 11 }))).toEqual([]);
    expect(pairs(doc('a', { vendorName: 'X', invoiceNumber: '1' }), doc('b', { vendorName: 'X', invoiceNumber: '1', documentKind: 'credit_note' }))).toEqual([]);
    // Names in other scripts are names, not blanks.
    expect(pairs(doc('a', { vendorName: '株式会社', invoiceNumber: '1' }), doc('b', { vendorName: 'शर्मा', invoiceNumber: '1' }))).toEqual([]);
  });
});
