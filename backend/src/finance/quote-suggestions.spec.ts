import { candidateQuoteNumbers, rankQuoteSuggestions, SuggestibleQuote } from './quote-suggestions';

// Suggesting the customer quotation a vendor bill belongs to: counted from what
// was read on the bill, strongest reason first, and never the bill's own
// invoice number or the quotation it is already linked to.

const quote = (id: string, quoteNumber: string, currency = 'INR'): SuggestibleQuote => ({
  quoteId: id,
  quoteNumber,
  customerName: `Customer ${id}`,
  quoteAmount: 1000,
  currency,
  clientApprovalStatus: 'approved',
});

describe('candidateQuoteNumbers', () => {
  it('reads numbers from the PO number, summary, other fields and file name, without the bill’s own number', () => {
    const found = candidateQuoteNumbers({
      poNumber: 'qt-1001',
      invoiceNumber: 'INV-77',
      aiSummary: 'Printing for quotation QT-1002, invoice INV-77.',
      otherFinancialInfo: { reference: 'Ref QT/2026/3', nested: { note: 'job 45A' }, amount: 5000 },
      originalFilename: 'QT-1004 bill.pdf',
    });
    expect(found).toEqual(expect.arrayContaining(['QT-1001', 'QT-1002', 'QT/2026/3', '45A', 'QT-1004']));
    expect(found).not.toContain('INV-77');
    expect(found.some((t) => !/\d/.test(t))).toBe(false);
  });

  it('is empty for a bill with nothing to read', () => {
    expect(candidateQuoteNumbers({})).toEqual([]);
  });
});

describe('rankQuoteSuggestions', () => {
  it('puts a PO-number match before a mention before the vendor’s usual quotation, each quotation once', () => {
    const bill = { poNumber: 'QT-1', aiSummary: 'See QT-2', currency: 'INR' };
    const out = rankQuoteSuggestions(bill, [quote('b', 'QT-2'), quote('a', 'qt-1')], [quote('c', 'QT-9'), quote('a', 'QT-1')]);
    expect(out.map((s) => [s.quoteId, s.reason])).toEqual([
      ['a', 'po_number'],
      ['b', 'mentioned'],
      ['c', 'same_vendor'],
    ]);
    expect(out[0].detail).toBe('The bill’s PO number QT-1 is this quotation’s number.');
  });

  it('never suggests the quotation the bill is already linked to', () => {
    expect(rankQuoteSuggestions({ poNumber: 'QT-1', quoteId: 'a' }, [quote('a', 'QT-1')], [quote('a', 'QT-1')])).toEqual([]);
  });

  it('says when a quotation is in another currency (its costing would leave the bill out)', () => {
    const [s] = rankQuoteSuggestions({ poNumber: 'QT-1', currency: 'USD' }, [quote('a', 'QT-1', 'INR')], []);
    expect(s.currencyMatches).toBe(false);
  });

  it('offers at most five', () => {
    const vendor = Array.from({ length: 8 }, (_, i) => quote(`v${i}`, `QT-${i}`));
    expect(rankQuoteSuggestions({}, [], vendor)).toHaveLength(5);
  });
});
