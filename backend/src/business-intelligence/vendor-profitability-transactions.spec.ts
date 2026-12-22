import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { JwtService } from '@nestjs/jwt';
import { ReservationService } from '../billing/reservation.service';
import { Connection, Model } from 'mongoose';
import { GridFsService } from '../common/gridfs/gridfs.service';
import { Deal, DealDocument, DealSchema } from '../crm/schemas/deal.schema';
import { Decoration, DecorationSchema } from '../crm/schemas/decoration.schema';
import { Product, ProductDocument, ProductSchema } from '../crm/schemas/product.schema';
import { Quote, QuoteDocument, QuoteSchema } from '../crm/schemas/quote.schema';
import { QuoteCounter, QuoteCounterDocument, QuoteCounterSchema } from '../crm/schemas/quote-counter.schema';
import { QuoteGridFsService } from '../crm/quote-gridfs.service';
import { QuotePayment, QuotePaymentDocument, QuotePaymentSchema } from '../crm/schemas/quote-payment.schema';
import { QuotePaymentsService } from '../crm/quote-payments.service';
import { QuotesService } from '../crm/quotes.service';
import { FinanceDocument, FinanceDocumentDocument, FinanceDocumentSchema } from '../finance/schemas/finance-document.schema';
import { Vendor, VendorDocument, VendorSchema } from '../vendors/schemas/vendor.schema';
import { VendorQuote, VendorQuoteDocument, VendorQuoteSchema } from '../vendors/schemas/vendor-quote.schema';
import { VendorsService } from '../vendors/vendors.service';
import { VendorProfitabilityService } from './vendor-profitability.service';

// Real-Mongo integration tests for the per-transaction Vendor Profitability
// view (getTransactions) — the direct regression coverage for "linking a
// vendor invoice to a customer quote with no Deal never showed up on the
// dashboard", since getOverview()/vendor-profitability.spec.ts only ever
// exercises the dealId-keyed path (every fixture there sets a matching
// dealId on both the Quote and the FinanceDocument).

const TEST_PREFIX = `jest-vendor-profitability-tx-${Date.now()}`;

describe('Vendor Profitability — per-transaction view (real Mongo)', () => {
  let connection: Connection;
  let service: VendorProfitabilityService;
  let dealModel: Model<DealDocument>;
  let quoteModel: Model<QuoteDocument>;
  let financeModel: Model<FinanceDocumentDocument>;
  let vendorModel: Model<VendorDocument>;
  let vendorQuoteModel: Model<VendorQuoteDocument>;
  let productModel: Model<ProductDocument>;
  let counterModel: Model<QuoteCounterDocument>;
  let paymentModel: Model<QuotePaymentDocument>;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');

    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: Deal.name, schema: DealSchema },
          { name: Product.name, schema: ProductSchema },
          { name: Decoration.name, schema: DecorationSchema },
          { name: Quote.name, schema: QuoteSchema },
          { name: QuoteCounter.name, schema: QuoteCounterSchema },
          { name: QuotePayment.name, schema: QuotePaymentSchema },
          { name: FinanceDocument.name, schema: FinanceDocumentSchema },
          { name: Vendor.name, schema: VendorSchema },
          { name: VendorQuote.name, schema: VendorQuoteSchema },
        ]),
      ],
      providers: [
        VendorProfitabilityService,
        QuotePaymentsService,
        QuotesService,
        VendorsService,
        GridFsService,
        QuoteGridFsService,
        { provide: ReservationService, useValue: { metered: (_o: string, _u: string, _l: string, op: (id: string) => unknown) => op('req') } },
        { provide: HttpService, useValue: {} },
        { provide: JwtService, useValue: { sign: () => 'fake-token' } },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();

    connection = moduleRef.get(getModelToken(Quote.name)).db;
    service = moduleRef.get(VendorProfitabilityService);
    dealModel = moduleRef.get(getModelToken(Deal.name));
    quoteModel = moduleRef.get(getModelToken(Quote.name));
    financeModel = moduleRef.get(getModelToken(FinanceDocument.name));
    vendorModel = moduleRef.get(getModelToken(Vendor.name));
    vendorQuoteModel = moduleRef.get(getModelToken(VendorQuote.name));
    productModel = moduleRef.get(getModelToken(Product.name));
    counterModel = moduleRef.get(getModelToken(QuoteCounter.name));
    paymentModel = moduleRef.get(getModelToken(QuotePayment.name));
  });

  afterAll(async () => {
    await dealModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await quoteModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await financeModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await vendorModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await vendorQuoteModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await productModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await counterModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await paymentModel.deleteMany({ organizationId: { $regex: `^${TEST_PREFIX}` } });
    await connection.close();
  });

  const start = new Date('2020-01-01');
  const end = new Date('2030-01-01');

  it('shows a quote-linked invoice with NO dealId — the exact reported bug', async () => {
    const organizationId = `${TEST_PREFIX}-nodeal`;
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN001',
      quoteAmount: 100000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'ABC Company' },
    });
    // No dealId anywhere — Quote.dealId is unset, FinanceDocument.dealId is
    // unset. Only quoteId links the two, exactly what linkCustomerQuote does
    // when the matched quote has no Deal.
    const doc = await financeModel.create({
      organizationId,
      uploadedBy: 'user-1',
      originalFilename: 'inv011.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      gridFsFileId: 'fake-file-tx-1',
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      vendorName: 'XYZ Supplier',
      invoiceNumber: 'INV011',
      invoiceDate: '2026-09-01',
      paymentAmount: 70000,
      currency: 'INR',
      paymentStatus: 'pending',
      quoteId: quote._id.toString(),
      customerQuoteNo: quote.quoteNumber,
    });

    const result = await service.getTransactions(organizationId, start, end, {});
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];

    // One row per customer quote: the row is the quote, its invoice is listed inside it.
    expect(row.transactionId).toBe(quote._id.toString());
    expect(row.invoices).toEqual([expect.objectContaining({ documentId: doc._id.toString(), vendorInvoiceAmount: 70000, included: true })]);
    expect(row.dealId).toBeUndefined();
    expect(row.customerName).toBe('ABC Company');
    expect(row.customerQuoteNo).toBe('IN001');
    expect(row.customerQuoteAmount).toBe(100000);
    expect(row.vendorName).toBe('XYZ Supplier');
    expect(row.vendorInvoiceNumber).toBe('INV011');
    expect(row.vendorInvoiceAmount).toBe(70000);
    // The worked example from the request: 100000 - 70000 = 30000, 30%.
    expect(row.profitAmount).toBe(30000);
    expect(row.profitMarginPct).toBe(30);
    expect(row.status).toBe('pending');

    expect(result.totals.customerQuoteAmount).toBe(100000);
    expect(result.totals.vendorInvoiceAmount).toBe(70000);
    expect(result.totals.profitAmount).toBe(30000);
    expect(result.totals.profitMarginPct).toBe(30);
  });

  it('prefers the linked master Vendor name over the raw extracted vendorName', async () => {
    const organizationId = `${TEST_PREFIX}-vendorref`;
    const vendor = await vendorModel.create({ organizationId, name: 'XYZ Supplier Pvt Ltd', status: 'active', createdBy: 'user-1' });
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN002',
      quoteAmount: 5000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Test Co' },
    });
    await financeModel.create({
      organizationId,
      uploadedBy: 'user-1',
      originalFilename: 'inv012.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      gridFsFileId: 'fake-file-tx-2',
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      vendorName: 'xyz supplier (raw ocr text)',
      vendorRef: vendor._id.toString(),
      invoiceNumber: 'INV012',
      paymentAmount: 2000,
      currency: 'INR',
      paymentStatus: 'pending',
      quoteId: quote._id.toString(),
    });

    const result = await service.getTransactions(organizationId, start, end, {});
    expect(result.rows[0].vendorName).toBe('XYZ Supplier Pvt Ltd');
  });

  it('flags a currency mismatch, nulls profit for that row, and excludes it from totals', async () => {
    const organizationId = `${TEST_PREFIX}-mismatch`;
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN003',
      quoteAmount: 1000,
      currency: 'USD',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Currency Co' },
    });
    await financeModel.create({
      organizationId,
      uploadedBy: 'user-1',
      originalFilename: 'inv013.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      gridFsFileId: 'fake-file-tx-3',
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      invoiceNumber: 'INV013',
      paymentAmount: 500,
      currency: 'INR',
      paymentStatus: 'pending',
      quoteId: quote._id.toString(),
    });

    const result = await service.getTransactions(organizationId, start, end, {});
    expect(result.rows[0].currencyMismatch).toBe(true);
    expect(result.rows[0].profitAmount).toBeNull();
    expect(result.rows[0].profitMarginPct).toBeNull();
    expect(result.currencyMismatchCount).toBe(1);
    expect(result.totals.customerQuoteAmount).toBe(0);
    expect(result.totals.vendorInvoiceAmount).toBe(0);
  });

  it('reflects a relink to a different customer quote — the corrected quote wins', async () => {
    const organizationId = `${TEST_PREFIX}-relink`;
    const quote1 = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN004',
      quoteAmount: 8000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'First Co' },
    });
    const quote2 = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN005',
      quoteAmount: 9000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Second Co' },
    });
    const doc = await financeModel.create({
      organizationId,
      uploadedBy: 'user-1',
      originalFilename: 'inv014.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      gridFsFileId: 'fake-file-tx-4',
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      invoiceNumber: 'INV014',
      paymentAmount: 4000,
      currency: 'INR',
      paymentStatus: 'pending',
      quoteId: quote1._id.toString(),
      customerQuoteNo: quote1.quoteNumber,
    });

    const before = await service.getTransactions(organizationId, start, end, {});
    expect(before.rows[0].customerQuoteNo).toBe('IN004');
    expect(before.rows[0].customerQuoteAmount).toBe(8000);

    await financeModel.updateOne({ _id: doc._id }, { $set: { quoteId: quote2._id.toString(), customerQuoteNo: quote2.quoteNumber } });

    const after = await service.getTransactions(organizationId, start, end, {});
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0].customerQuoteNo).toBe('IN005');
    expect(after.rows[0].customerName).toBe('Second Co');
    expect(after.rows[0].customerQuoteAmount).toBe(9000);
    expect(after.rows[0].profitAmount).toBe(5000);
  });

  it('excludes cancelled vendor invoices', async () => {
    const organizationId = `${TEST_PREFIX}-cancelled`;
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: 'IN006',
      quoteAmount: 3000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Cancel Co' },
    });
    await financeModel.create({
      organizationId,
      uploadedBy: 'user-1',
      originalFilename: 'inv015.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      gridFsFileId: 'fake-file-tx-5',
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      invoiceNumber: 'INV015',
      paymentAmount: 1000,
      currency: 'INR',
      paymentStatus: 'cancelled',
      quoteId: quote._id.toString(),
    });

    const result = await service.getTransactions(organizationId, start, end, {});
    expect(result.rows).toHaveLength(0);
  });

  // Mirrors a real quote (no. 118): two vendors' invoices for one customer
  // quote, one of them uploaded twice. Before 2026-11-06 this showed three
  // rows, each "quote − one invoice", and counted the quote three times.
  it('adds up every vendor invoice linked to one quote, counts the quote once, and skips a re-uploaded bill', async () => {
    const organizationId = `${TEST_PREFIX}-multi`;
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: '118',
      quoteAmount: 237707,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Multi Co' },
    });
    const other = await quoteModel.create({
      organizationId,
      quoteNumber: '98',
      quoteAmount: 20000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Other Co' },
    });
    const base = {
      organizationId,
      uploadedBy: 'user-1',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      currency: 'INR',
    };
    const hashtag = await financeModel.create({
      ...base,
      originalFilename: 'hashtag.pdf',
      gridFsFileId: 'fake-file-multi-1',
      vendorName: 'Hashtag Brands',
      invoiceNumber: 'PICHN2627013',
      invoiceDate: '2026-10-01',
      paymentAmount: 45006,
      taxAmount: 5635.8,
      paymentStatus: 'paid',
      quoteId: quote._id.toString(),
    });
    const brandwagon = await financeModel.create({
      ...base,
      originalFilename: 'brandwagon.pdf',
      gridFsFileId: 'fake-file-multi-2',
      vendorName: 'BRANDWAGON',
      invoiceNumber: 'PIBW2627305',
      invoiceDate: '2026-10-05',
      paymentAmount: 34751,
      taxAmount: 5301,
      paymentStatus: 'pending',
      quoteId: quote._id.toString(),
    });
    const reupload = await financeModel.create({
      ...base,
      originalFilename: 'brandwagon (1).pdf',
      gridFsFileId: 'fake-file-multi-3',
      vendorName: 'Brandwagon',
      invoiceNumber: 'PIBW-2627305',
      invoiceDate: '2026-10-05',
      paymentAmount: 34751,
      paymentStatus: 'pending',
      quoteId: quote._id.toString(),
    });
    await financeModel.create({
      ...base,
      originalFilename: 'other.pdf',
      gridFsFileId: 'fake-file-multi-4',
      vendorName: 'Young Creations',
      invoiceNumber: 'YC16127',
      paymentAmount: 11378,
      paymentStatus: 'paid',
      quoteId: other._id.toString(),
    });

    const result = await service.getTransactions(organizationId, start, end, {});
    expect(result.rows).toHaveLength(2);

    const row = result.rows.find((r) => r.transactionId === quote._id.toString())!;
    expect(row.invoices.map((i) => i.documentId)).toEqual([hashtag._id.toString(), brandwagon._id.toString(), reupload._id.toString()]);
    expect(row.invoices.map((i) => i.included)).toEqual([true, true, false]);
    expect(row.invoices[2].excludedReason).toBe('duplicate');
    expect(row.vendorInvoiceAmount).toBe(79757);
    expect(row.profitAmount).toBe(157950);
    expect(row.profitMarginPct).toBe(66.4);
    expect(row.vendorName).toBe('Hashtag Brands, BRANDWAGON');
    expect(row.invoiceDate).toBe('2026-10-05');
    expect(row.status).toBe('mixed');

    // Each quote once: 237,707 + 20,000; costs 79,757 + 11,378.
    expect(result.totals.customerQuoteAmount).toBe(257707);
    expect(result.totals.vendorInvoiceAmount).toBe(91135);
    expect(result.totals.profitAmount).toBe(166572);
    expect(result.totals.profitMarginPct).toBe(64.6);
  });

  it('lists a quote by any of its documents uploaded in the period, with the cost of all of them', async () => {
    const organizationId = `${TEST_PREFIX}-period`;
    const quote = await quoteModel.create({
      organizationId,
      quoteNumber: 'P-1',
      quoteAmount: 10000,
      currency: 'INR',
      quoteStatus: 'sent',
      clientApprovalStatus: 'approved',
      clientDetails: { companyName: 'Period Co' },
    });
    const base = {
      organizationId,
      uploadedBy: 'user-1',
      mimeType: 'application/pdf',
      fileSizeBytes: 100,
      documentFormat: 'pdf',
      extractionStatus: 'completed',
      currency: 'INR',
      paymentStatus: 'paid',
      quoteId: quote._id.toString(),
    };
    const old = await financeModel.create({ ...base, originalFilename: 'old.pdf', gridFsFileId: 'fake-file-period-1', invoiceNumber: 'A1', paymentAmount: 3000 });
    await financeModel.collection.updateOne({ _id: old._id }, { $set: { createdAt: new Date('2025-01-15') } });
    await financeModel.create({ ...base, originalFilename: 'new.pdf', gridFsFileId: 'fake-file-period-2', invoiceNumber: 'A2', paymentAmount: 2000 });

    const thisYear = await service.getTransactions(organizationId, new Date('2026-01-01'), end, {});
    expect(thisYear.rows).toHaveLength(1);
    expect(thisYear.rows[0].vendorInvoiceAmount).toBe(5000);
    expect(thisYear.rows[0].profitAmount).toBe(5000);

    const beforeAnyUpload = await service.getTransactions(organizationId, new Date('2024-01-01'), new Date('2024-12-31'), {});
    expect(beforeAnyUpload.rows).toHaveLength(0);
  });

  describe('which quotes and costs count', () => {
    const quote = (organizationId: string, quoteNumber: string, quoteAmount: number, extra: Partial<Quote> = {}) =>
      quoteModel.create({ organizationId, quoteNumber, quoteAmount, currency: 'INR', quoteStatus: 'sent', clientApprovalStatus: 'approved', clientDetails: { companyName: 'Co' }, ...extra });
    let files = 0;
    const bill = (organizationId: string, links: Partial<FinanceDocument>, paymentAmount: number, extra: Partial<FinanceDocument> = {}) =>
      financeModel.create({
        organizationId,
        uploadedBy: 'u',
        originalFilename: `bill-${(files += 1)}.pdf`,
        mimeType: 'application/pdf',
        fileSizeBytes: 1,
        gridFsFileId: `fake-rules-${files}`,
        documentFormat: 'pdf',
        extractionStatus: 'completed',
        vendorName: `V${files}`,
        invoiceNumber: `N${files}`,
        invoiceDate: '2026-06-10',
        currency: 'INR',
        paymentAmount,
        ...links,
        ...extra,
      });
    const june: [Date, Date] = [new Date('2026-06-01'), new Date('2026-07-01')];

    it('a deal: one agreed quote, its latest revision, the same figures in the table, the overview and the detail', async () => {
      const organizationId = `${TEST_PREFIX}-canonical`;
      const deal = await dealModel.create({ organizationId, name: 'Deal', dealStatus: 'won' });
      const dealId = deal._id.toString();
      const first = await quote(organizationId, 'Q-7', 10000, { dealId });
      const second = await quote(organizationId, 'Q-7 R2', 12000, { dealId });
      const rejected = await quote(organizationId, 'Q-8', 50000, { dealId, clientApprovalStatus: 'rejected' });
      const draft = await quote(organizationId, 'Q-9', 70000, { dealId, quoteStatus: 'draft', clientApprovalStatus: 'pending' });
      await quote(organizationId, 'Q-10', 90000, { dealId, archived: true } as Partial<Quote>);
      // Linked to the revision that was current then.
      await bill(organizationId, { quoteId: first._id.toString(), dealId }, 4000);
      await bill(organizationId, { quoteId: second._id.toString(), dealId }, 2000);

      const table = await service.getTransactions(organizationId, ...june, {});
      expect(table.rows.map((r) => [r.customerQuoteNo, r.customerQuoteAmount, r.vendorInvoiceAmount, r.profitAmount])).toEqual([['Q-7 R2', 12000, 6000, 6000]]);
      const overview = await service.getOverview(organizationId, ...june, {});
      const detail = await service.getDealDetail(organizationId, dealId);
      for (const r of [overview.rows[0], detail]) expect(r).toMatchObject({ customerRevenue: 12000, vendorCost: 6000, grossProfit: 6000, grossMarginPct: 50, quoteCount: 1, customerQuoteNo: 'Q-7 R2' });
      expect(overview.totals.grossProfit).toBe(table.totals.profitAmount);
      const reasons = new Map(detail.quotes.map((q) => [q.id, q.excludedReason]));
      expect([first, second, rejected, draft].map((q) => reasons.get(q._id.toString()))).toEqual(['superseded', undefined, 'rejected', 'not_approved']);
    });

    it('two different agreed quotes on a deal are two orders', async () => {
      const organizationId = `${TEST_PREFIX}-two-orders`;
      const dealId = (await dealModel.create({ organizationId, name: 'Deal', dealStatus: 'won' }))._id.toString();
      await quote(organizationId, '118-1', 1000, { dealId });
      await quote(organizationId, '118-2', 3000, { dealId });
      await bill(organizationId, { dealId }, 1500);
      expect((await service.getOverview(organizationId, ...june, {})).rows[0]).toMatchObject({ customerRevenue: 4000, quoteCount: 2, grossProfit: 2500 });
    });

    it('a quote nobody agreed to is shown without a profit and stays out of the totals', async () => {
      const organizationId = `${TEST_PREFIX}-unapproved`;
      const pending = await quote(organizationId, 'P', 9000, { clientApprovalStatus: 'pending' });
      await bill(organizationId, { quoteId: pending._id.toString() }, 1000);
      const result = await service.getTransactions(organizationId, ...june, {});
      expect(result.rows[0]).toMatchObject({ quoteExcludedReason: 'not_approved', profitAmount: null, profitMarginPct: null, countedInTotals: false });
      expect(result.totals.customerQuoteAmount).toBe(0);
      expect(result.notApprovedCount).toBe(1);
      await expect(service.requestAiComparison({ sub: 'u', organizationId } as never, result.rows)).rejects.toThrow('no approved quote');
    });

    it.each([
      ['still being read', { extractionStatus: 'processing' }],
      ['unreadable', { extractionStatus: 'failed' }],
      ['read, but with no amount found', { paymentAmount: 0 }],
    ] as [string, Partial<FinanceDocument>][])('a cost that is %s is missing, not zero', async (name, extra) => {
      const organizationId = `${TEST_PREFIX}-incomplete-${name.length}`;
      const only = await quote(organizationId, 'ONLY', 1000);
      const some = await quote(organizationId, 'SOME', 1000);
      await bill(organizationId, { quoteId: only._id.toString() }, 500, extra);
      await bill(organizationId, { quoteId: some._id.toString() }, 300);
      await bill(organizationId, { quoteId: some._id.toString() }, 500, extra);
      const { rows, totals, incompleteCount } = await service.getTransactions(organizationId, ...june, {});
      const byNo = new Map(rows.map((r) => [r.customerQuoteNo, r]));
      expect(byNo.get('ONLY')).toMatchObject({ costStatus: 'none', profitAmount: null, profitMarginPct: null });
      expect(byNo.get('SOME')).toMatchObject({ costStatus: 'incomplete', countedInTotals: false });
      expect(totals.customerQuoteAmount).toBe(0);
      expect(incompleteCount).toBe(2);
    });

    it('totals keep currencies apart', async () => {
      const organizationId = `${TEST_PREFIX}-per-currency`;
      const inr = await quote(organizationId, 'I', 1000);
      const usd = await quote(organizationId, 'U', 500, { currency: 'USD' });
      await bill(organizationId, { quoteId: inr._id.toString() }, 400);
      await bill(organizationId, { quoteId: usd._id.toString() }, 100, { currency: 'USD' });
      const { totals, totalsByCurrency } = await service.getTransactions(organizationId, ...june, {});
      expect(totals).toMatchObject({ currency: 'INR', customerQuoteAmount: 1000, profitAmount: 600 });
      expect(totalsByCurrency.map((t) => [t.currency, t.profitAmount])).toEqual([['INR', 600], ['USD', 400]]);
    });

    it('a period is the invoices’ own dates, and unlinked spending shows up as coverage', async () => {
      const organizationId = `${TEST_PREFIX}-dates`;
      const q = await quote(organizationId, 'D', 1000);
      await bill(organizationId, { quoteId: q._id.toString() }, 400, { invoiceDate: '2026-05-31' });
      await bill(organizationId, {}, 100);
      await bill(organizationId, {}, 100, { paymentStatus: 'cancelled' });
      const inJune = await service.getTransactions(organizationId, ...june, {});
      expect(inJune.rows).toHaveLength(0);
      expect(inJune.coverage).toEqual({ invoices: 1, linked: 0, unlinked: 1, undated: 0 });
      const inMay = await service.getTransactions(organizationId, new Date('2026-05-01'), new Date('2026-06-01'), {});
      expect(inMay.rows).toHaveLength(1);
      expect(inMay.coverage).toEqual({ invoices: 1, linked: 1, unlinked: 0, undated: 0 });
    });
  });
});
