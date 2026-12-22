// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceDashboardOverview } from '@/services/financeDashboardService';
import { financeDocumentsService, type FinanceDocument } from '@/services/financeDocumentsService';
import { formatAmountIn, formatAmounts } from '@/utils/currency';
import { responseBadge } from '../email-intelligence/emailResponseLabels';
import { FinanceDocumentReviewModal } from './components/FinanceDocumentReviewModal';
import { FinancePaymentsSection } from './components/FinancePaymentsSection';
import { FinanceTotalsNotes } from './components/FinanceTotalsNotes';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('amounts in several currencies', () => {
  it('stand side by side and are never added together', () => {
    expect(formatAmounts([{ currency: 'INR', value: 120000 }, { currency: 'AUD', value: 300.5 }], 'INR')).toBe('₹1,20,000 · A$300.50');
    expect(formatAmounts([], 'AUD')).toBe('A$0');
  });
  it('a missing currency is said, not guessed', () => {
    expect(formatAmountIn(50, 'UNKNOWN')).toBe('50 (no currency)');
  });
});

describe('FinanceTotalsNotes', () => {
  const overview = (over: Partial<FinanceDashboardOverview>) =>
    ({
      excluded: { cancelled: 0, duplicate: 0, processing: 0, extractionFailed: 0 },
      currencies: ['INR'],
      reportingCurrency: 'INR',
      partPaymentsWithoutAmount: 0,
      converted: null,
      ...over,
    }) as FinanceDashboardOverview;

  it('names what is left out, and labels converted figures with their rate, date and source', () => {
    const { container } = render(
      <FinanceTotalsNotes
        onExchangeRates={() => undefined}
        overview={overview({
          excluded: { cancelled: 0, duplicate: 2, processing: 1, extractionFailed: 0 },
          currencies: ['INR', 'USD', 'EUR'],
          converted: {
            currency: 'INR',
            totalVendorPayments: 8300,
            totalExpenses: 0,
            pendingPayments: 8300,
            overduePayments: 0,
            rates: [{ fromCurrency: 'USD', toCurrency: 'INR', rate: 83, asOf: '2026-12-01', source: 'RBI' }],
            missingRates: ['EUR'],
          },
        })}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Not in any total: 2 documents uploaded twice, 1 document still being read.');
    expect(text).toContain('Converted to INR: billed ₹8,300');
    expect(text).toContain('1 USD = 83 INR (RBI, 2026-12-01)');
    expect(text).toContain('Without EUR');
  });

  it('says nothing when there is nothing to say', () => {
    const { container } = render(<FinanceTotalsNotes onExchangeRates={() => undefined} overview={overview({})} />);
    expect(container.textContent).toBe('');
  });
});

describe('FinancePaymentsSection', () => {
  const bill = (over: Partial<FinanceDocument> = {}) =>
    ({ _id: 'd1', currency: 'AUD', paymentAmount: 100, paymentStatus: 'partially_paid', effectiveStatus: 'overdue', paidAmount: 40, outstandingAmount: 60, payments: [], ...over }) as unknown as FinanceDocument;
  let record: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    record = vi.spyOn(financeDocumentsService, 'recordPayment') as never;
  });

  it('shows what is owed, and sends the same key again when a save has to be retried', async () => {
    record.mockRejectedValueOnce(new Error('timeout') as never).mockResolvedValueOnce(bill({ outstandingAmount: 0 }) as never);
    const onSaved = vi.fn();
    render(<FinancePaymentsSection document={bill()} onSaved={onSaved} />);
    expect(screen.getByText('A$60')).toBeTruthy();
    expect(screen.getByText('Overdue')).toBeTruthy();

    fireEvent.click(screen.getByText('Record a payment'));
    fireEvent.click(screen.getByText('Save payment'));
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByText('Save payment').closest('button') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Save payment'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const [first, second] = record.mock.calls.map((c) => c[1] as { amount: number; idempotencyKey: string });
    expect(first.amount).toBe(60);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
  });

  it.each([
    ['a bill that is settled', { outstandingAmount: 0 }],
    ['a bill uploaded twice', { possibleDuplicate: true }],
    ['a credit note', { documentKind: 'credit_note' as const }],
  ])('offers no payment on %s', (_name, over) => {
    render(<FinancePaymentsSection document={bill(over)} onSaved={() => undefined} />);
    expect(screen.queryByText('Record a payment')).toBeNull();
  });
});

describe('suggested customer quotations', () => {
  const bill = {
    _id: 'd9',
    originalFilename: 'bill.pdf',
    extractionStatus: 'completed',
    reviewStatus: 'needs_review',
    currency: 'INR',
    paymentAmount: 500,
    paymentStatus: 'pending',
    effectiveStatus: 'pending',
    outstandingAmount: 500,
    paidAmount: 0,
    payments: [],
    missingFields: [],
    inconsistencyNotes: [],
    correctedFields: [],
  } as unknown as FinanceDocument;

  it('lists them with the reason, and links only after the person confirms one', async () => {
    vi.spyOn(financeDocumentsService, 'suggestQuotes').mockResolvedValue([
      { quoteId: 'q1', quoteNumber: 'QS-100', customerName: 'Acme', quoteAmount: 1000, currency: 'USD', clientApprovalStatus: 'approved', reason: 'po_number', detail: 'The bill’s PO number QS-100 is this quotation’s number.', currencyMatches: false },
    ]);
    const link = vi.spyOn(financeDocumentsService, 'linkCustomerQuote').mockResolvedValue({ document: bill, linkedQuote: { quoteId: 'q1', quoteNumber: 'QS-100', quoteAmount: 1000, currency: 'USD', clientApprovalStatus: 'approved' } });
    render(<FinanceDocumentReviewModal open document={bill} onClose={() => undefined} onSaved={() => undefined} onDeleted={() => undefined} />);

    await waitFor(() => expect(screen.getByText('Suggested from this bill — check before linking:')).toBeTruthy());
    expect(screen.getByText(/The bill’s PO number QS-100/).textContent).toContain('In another currency than this bill');
    expect(link).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('QS-100'));
    fireEvent.click(screen.getByText('Confirm & Link'));
    await waitFor(() => expect(link).toHaveBeenCalledWith('d9', 'q1'));
  });
});

describe('email badge', () => {
  it('an escalated email says so even when the AI has a draft ready', () => {
    expect(responseBadge({ responseStatus: 'needs_response', actionStatus: 'ESCALATED', status: 'pending', aiStatus: 'draft_ready' }).label).toBe('Escalated · needs you');
    expect(responseBadge({ responseStatus: 'needs_response', actionStatus: 'DRAFT_AVAILABLE', status: 'pending', aiStatus: 'draft_ready' }).label).toBe('Draft ready');
  });
});
