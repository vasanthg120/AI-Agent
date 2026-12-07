import { Types } from 'mongoose';
import { CRM_SYNC_AUTHOR, datedForGrowth } from './customer-directory.service';
import type { OrderRecord } from './customer-profile.builder';

// Phase 15: an invoice the CRM sync drafted is dated when it was drafted (the import), not when the
// customer bought — Customer Growth dates such an order by its quotation instead.
describe('datedForGrowth', () => {
  const quoteId = new Types.ObjectId();
  const invoiceId = new Types.ObjectId();
  const raised = new Date('2026-03-10T09:00:00Z');
  const imported = new Date('2026-11-19T11:21:39Z');
  const order = (over: Partial<OrderRecord> = {}): OrderRecord =>
    ({ id: quoteId.toString(), label: 'Invoice INV-0001', date: imported, value: 100, cost: null, paid: 0, quotationId: quoteId.toString(), invoiceId: invoiceId.toString(), fromWonDeal: false, billable: true, ...over }) as OrderRecord;
  const quote = { kind: 'quote' as const, date: raised, doc: { _id: quoteId } };
  const invoice = (createdBy: string) => ({ kind: 'invoice' as const, date: imported, doc: { _id: invoiceId, createdBy } });

  it('dates an order on a sync-drafted invoice by its quotation', () => {
    expect(datedForGrowth([order()], [quote, invoice(CRM_SYNC_AUTHOR)])[0].date).toEqual(raised);
  });

  it('keeps the date of an invoice made in HaiVE', () => {
    expect(datedForGrowth([order()], [quote, invoice(new Types.ObjectId().toString())])[0].date).toEqual(imported);
  });

  it('keeps the invoice date when the quotation has none', () => {
    expect(datedForGrowth([order()], [{ ...quote, date: undefined }, invoice(CRM_SYNC_AUTHOR)])[0].date).toEqual(imported);
  });

  it('leaves orders without an invoice (won deals, plain quotations) alone', () => {
    const won = order({ id: 'deal-1', invoiceId: undefined, quotationId: undefined });
    expect(datedForGrowth([won], [quote, invoice(CRM_SYNC_AUTHOR)])[0]).toBe(won);
  });

  it('never changes the orders it was given', () => {
    const orders = [order()];
    datedForGrowth(orders, [quote, invoice(CRM_SYNC_AUTHOR)]);
    expect(orders[0].date).toEqual(imported);
  });
});
