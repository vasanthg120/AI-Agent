import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CustomerIntelligence, FollowUp, GrowthDashboard } from '@/services/customerGrowthService';
import type { CustomerDetail } from '@/services/customersService';
import { renderWithProviders } from '@/test/renderWithProviders';
.
vi.mock('@/services/customerGrowthService', async (orig) => {
  const actual = await orig<typeof import('@/services/customerGrowthService')>();
  return {
    ...actual,
    customerGrowthService: {
      dashboard: vi.fn(),
      listFollowUps: vi.fn(),
      updateFollowUp: vi.fn(),
      sync: vi.fn(),
      customer: vi.fn(),
      setExpectedReorder: vi.fn(),
      insight: vi.fn(),
      ask: vi.fn(),
    },
  };
});
vi.mock('@/services/quotesService', () => ({ quotesService: { create: vi.fn() } }));
vi.mock('@/services/customersService', () => ({ customersService: { listReps: vi.fn(async () => [{ id: 'u1', name: 'Asha' }]) } }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { customerGrowthService as api } from '@/services/customerGrowthService';
import { quotesService } from '@/services/quotesService';
import { resolveNotificationTarget } from '@/utils/notificationTarget';
import { FollowUpsTab } from '../tabs/FollowUpsTab';
import { IntelligenceTab } from '../panel/IntelligenceTab';

const followUp: FollowUp = {
  id: 'f1',
  customerId: 'cust1234567890',
  cycleKey: 'order:q1',
  status: 'not_contacted',
  customerName: 'ABC Technologies',
  currency: 'INR',
  lastPurchaseOn: '2025-12-03',
  lastOrderValue: 200000,
  lastOrderMarginPct: null,
  expectedReorderOn: '2026-03-04',
  method: 'predicted',
  assignedName: 'Asha',
  recommendedProducts: [{ key: 'id:pA', name: 'Product A', quantity: 100 }],
  estimatedValue: 430000,
  estimatedGrossProfit: null,
  notes: [],
  history: [],
  createdAt: '2026-02-20T00:00:00Z',
  updatedAt: '2026-02-20T00:00:00Z',
  dueOn: '2026-03-04',
  dueState: 'overdue',
};
const dashboard: GrowthDashboard = {
  today: '2026-03-05',
  timeZone: 'Asia/Kolkata',
  currency: 'INR',
  totalCustomers: 42,
  upcomingReorders: 3,
  followUpsDueToday: 1,
  overdueFollowUps: 2,
  openOpportunities: 6,
  potentialPipeline: 430000,
  potentialGrossProfit: null,
  grossProfitCoverage: { withMargin: 0, open: 6 },
  note: 'Pipeline note.',
};

const intelligence: CustomerIntelligence = {
  customer: { id: 'cust1', name: 'ABC Technologies', currency: 'INR', archived: false },
  today: '2026-03-05',
  timeZone: 'Asia/Kolkata',
  summary: {
    currency: 'INR',
    totalOrders: 1,
    totalSales: 11800,
    totalTax: 1800,
    totalNetSales: 10000,
    totalCost: null,
    grossProfit: null,
    averageMarginPct: null,
    ordersWithCost: 0,
    ordersWithoutCost: 1,
    ordersWithoutTax: 0,
    firstPurchaseAt: '2025-12-03T00:00:00Z',
    lastPurchaseAt: '2025-12-03T00:00:00Z',
    averageDaysBetweenPurchases: null,
    payment: { status: 'unpaid', label: 'Unpaid', billed: 11800, paid: 0, outstanding: 11800, overdueAmount: 0 },
    notes: ['No cost is recorded on any of their orders, so profit and margin are not calculated.'],
  },
  orders: {
    page: 1,
    pageSize: 20,
    total: 1,
    items: [
      {
        id: 'q1',
        number: 'Q Q-0001',
        date: '2025-12-03T00:00:00Z',
        value: 11800,
        tax: 1800,
        taxRecorded: true,
        netSales: 10000,
        cost: null,
        grossProfit: null,
        marginPct: null,
        paid: 0,
        outstanding: 11800,
        fromWonDeal: false,
        itemised: true,
        lines: [
          {
            orderId: 'q1',
            orderNumber: 'Q Q-0001',
            product: 'Product A',
            productKey: 'id:pA',
            quantity: 100,
            unitPrice: 100,
            salesValue: 10000,
            cost: null,
            grossProfit: null,
            marginPct: null,
            costLabel: 'Cost unavailable',
            marginLabel: 'Not calculated',
          },
        ],
      },
    ],
  },
  products: [],
  margin: {
    revenue: 10000,
    costOfGoodsSold: null,
    grossProfit: null,
    averageMarginPct: null,
    coverage: { ordersWithCost: 0, orders: 1, netSalesWithCost: 0 },
    highestMarginOrder: null,
    lowestMarginOrder: null,
    mostProfitableProducts: [],
    leastProfitableProducts: [],
    sellingPriceTrends: [],
    marginTrend: [],
    notes: ['No order carries a recorded cost: cost, profit and margin are not calculated.'],
  },
  reorder: {
    status: 'overdue',
    method: 'estimated',
    expectedOn: '2026-03-03',
    calculatedOn: '2026-03-03',
    intervalDays: 90,
    confidence: null,
    daysUntil: -2,
    lastPurchaseOn: '2025-12-03',
    daysSinceLastPurchase: 92,
    purchaseDays: 1,
    flags: { notPurchasedRecently: false, decliningFrequency: false, repeatOpportunity: true },
    seasonalMonths: [],
    products: [],
    estimatedOrderValue: 10000,
    reasons: ['Estimated, not predicted: only 1 order on record (a prediction needs 3), so the default 90-day interval is used.'],
  },
  recommendations: {
    currency: 'INR',
    eligible: true,
    items: [
      {
        key: 'id:pA',
        productId: 'pA',
        name: 'Product A',
        kind: 'repeat',
        suggestedQuantity: 100,
        quantityBasis: 'q',
        suggestedUnitPrice: 100,
        priceBasis: 'p',
        catalogUnitPrice: 110,
        estimatedSales: 10000,
        estimatedCost: null,
        costBasis: 'Cost unavailable',
        expectedGrossProfit: null,
        expectedMarginPct: null,
        availability: 'active',
        belowMinimumMarkup: null,
        reasons: ['Bought in 1 order.'],
        missing: ['No recorded cost for this product (HaiVE holds no supplier cost), so profit and margin are not estimated.'],
      },
    ],
    totals: { estimatedSales: 10000, estimatedCost: null, expectedGrossProfit: null, expectedMarginPct: null, pricedItems: 1, costedItems: 0 },
    targetMargin: null,
    policy: { minimumMarkupPct: null, salesDiscountPct: null },
    notes: [],
  },
  aiInsight: null,
  opportunity: followUp,
  canEdit: true,
  canAdjustReorder: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.dashboard).mockResolvedValue(dashboard);
  vi.mocked(api.listFollowUps).mockResolvedValue({ view: 'all', page: 1, pageSize: 25, total: 1, today: '2026-03-05', items: [followUp] });
  vi.mocked(api.updateFollowUp).mockResolvedValue({ ...followUp, status: 'lost' });
  vi.mocked(api.customer).mockResolvedValue(intelligence);
});

describe('Follow-ups board', () => {
  it('shows the dashboard metrics and the follow-ups', async () => {
    renderWithProviders(<FollowUpsTab tabs={null} offstage={false} onOpenCustomer={vi.fn()} />);
    expect((await screen.findAllByText('ABC Technologies'))[0]).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getAllByText('Not calculated')[0]).toBeInTheDocument(); // potential gross profit with no recorded margin
    expect(screen.getAllByText('Not contacted')[0]).toBeInTheDocument();
  });

  it('switches views through the server', async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpsTab tabs={null} offstage={false} onOpenCustomer={vi.fn()} />);
    await screen.findAllByText('ABC Technologies');
    await user.click(screen.getByRole('tab', { name: 'Lost opportunities' }));
    await waitFor(() => expect(api.listFollowUps).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'lost', page: 1 })));
  });

  it('opens the customer from a row', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    renderWithProviders(<FollowUpsTab tabs={null} offstage={false} onOpenCustomer={onOpen} />);
    await user.click((await screen.findAllByText('ABC Technologies'))[0]);
    expect(onOpen).toHaveBeenCalledWith('cust1234567890');
  });

  it('marking as lost needs a reason', async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpsTab tabs={null} offstage={false} onOpenCustomer={vi.fn()} />);
    await screen.findAllByText('ABC Technologies');
    await user.click(screen.getAllByRole('button', { name: 'Actions for ABC Technologies' })[0]);
    await user.click(await screen.findByText('Mark as lost…'));
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByPlaceholderText('e.g. Moved to another supplier'), 'Went elsewhere');
    await user.click(save);
    await waitFor(() => expect(api.updateFollowUp).toHaveBeenCalledWith('f1', expect.objectContaining({ action: 'mark_lost', lostReason: 'Went elsewhere' })));
  });
});

describe('Customer Intelligence tab', () => {
  const detail = { id: 'cust1', name: 'ABC Technologies', company: 'ABC', email: 'buyer@abc.test' } as unknown as CustomerDetail;

  it('never shows an invented cost or margin', async () => {
    renderWithProviders(<IntelligenceTab customerId="cust1" detail={detail} />);
    expect(await screen.findByText('Purchase history')).toBeInTheDocument();
    expect(screen.getAllByText('Cost unavailable').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not calculated').length).toBeGreaterThan(0);
    expect(screen.getByText('Estimated')).toBeInTheDocument(); // an estimate, not a prediction
  });

  it('creates a DRAFT quotation from the recommendations and links it to the follow-up', async () => {
    const user = userEvent.setup();
    vi.mocked(quotesService.create).mockResolvedValue({ _id: 'newq', quoteNumber: 'Q-0099' } as never);
    renderWithProviders(<IntelligenceTab customerId="cust1" detail={detail} />);
    await user.click(await screen.findByRole('button', { name: 'Create quotation' }));
    await user.click(await screen.findByRole('button', { name: 'Create draft' }));
    await waitFor(() =>
      expect(quotesService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          clientDetails: expect.objectContaining({ email: 'buyer@abc.test' }),
          items: [{ productId: 'pA', description: 'Product A', quantity: 100, unitPrice: 100 }],
        }),
      ),
    );
    expect(api.updateFollowUp).toHaveBeenCalledWith('f1', { action: 'quotation_created', quotationId: 'newq' });
  });

  it('answers a question with what it rests on', async () => {
    const user = userEvent.setup();
    vi.mocked(api.ask).mockResolvedValue({ answer: 'They have spent ₹11,800.', citations: ['E1'], unavailable: [], grounded: true, evidence: [{ id: 'E1', kind: 'purchase_summary', label: 'purchase summary' }] });
    renderWithProviders(<IntelligenceTab customerId="cust1" detail={detail} />);
    await user.type(await screen.findByPlaceholderText('e.g. What selling price should I propose?'), 'How much business have we done?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText(/They have spent/)).toBeInTheDocument();
    expect(screen.getByText('Based on: purchase summary')).toBeInTheDocument();
  });
});

describe('notifications', () => {
  it('a customer notification opens that customer on the Customers page', () => {
    expect(
      resolveNotificationTarget({ id: 'n', kind: 'system', title: 't', description: 'd', timestamp: '', read: false, entityType: 'customer', entityId: 'cust1' }),
    ).toBe('/customers?openCustomerId=cust1');
  });
});
