import type { GrowthCustomerBasis } from '../customer-intelligence/customer-directory.service';
import type { OrderRecord } from '../customer-intelligence/customer-profile.builder';
import { validateAnswer, validateRecommendationInsight } from './growth-ai';
import { DEFAULT_GROWTH_SETTINGS, resolveGrowthSettings } from './growth-settings';
import { automaticTransition, canApply, dueNotifications, viewFilter } from './opportunities';
import { buildPurchaseIntelligence, CatalogProduct, COST_UNAVAILABLE, MARGIN_NOT_CALCULATED } from './purchase-intelligence';
import { buildProductAffinity, recommendProducts } from './recommendations';
import { addDays, predictReorder } from './reorder-prediction';

const d = (ymd: string) => new Date(`${ymd}T06:00:00.000Z`);
const utcDay = (x: Date) => x.toISOString().slice(0, 10);

const order = (id: string, date: string, value: number, extra: Partial<OrderRecord> = {}): OrderRecord => ({
  id,
  label: `Quotation ${id}`,
  date: d(date),
  value,
  cost: null,
  paid: 0,
  quotationId: id,
  fromWonDeal: false,
  billable: true,
  ...extra,
});
const quote = (id: string, date: string, amount: number, items: { productId?: string; description: string; quantity: number; unitPrice: number; discount?: number }[] = [], tax = 0) => ({
  id,
  number: id.toUpperCase(),
  date: d(date),
  amount,
  state: 'accepted' as const,
  taxLines: tax ? [tax] : [],
  taxAmount: 0,
  items: items.map((i) => ({
    productId: i.productId,
    description: i.description,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    discount: i.discount ?? 0,
    taxRate: 0,
    lineSubtotal: i.quantity * i.unitPrice,
    lineTotal: i.quantity * i.unitPrice - (i.discount ?? 0),
  })),
});
const basis = (over: Partial<GrowthCustomerBasis> = {}): GrowthCustomerBasis => ({
  id: 'c1',
  name: 'ABC Technologies',
  keys: ['e:buyer@abc.test'],
  archived: false,
  currency: 'INR',
  orders: [],
  payment: { status: 'nothing_due', label: 'Nothing due', billed: 0, paid: null, outstanding: null, overdueAmount: 0 },
  quotes: [],
  invoices: [],
  ...over,
});
const catalog = new Map<string, CatalogProduct>([
  ['pA', { id: 'pA', name: 'Product A', unitPrice: 2100, isActive: true }],
  ['pB', { id: 'pB', name: 'Product B', unitPrice: 3000, isActive: true }],
  ['pC', { id: 'pC', name: 'Product C', unitPrice: 4000, isActive: false }],
]);

describe('purchase intelligence (Phase 1 & 5)', () => {
  it('splits tax as on the quotation, and never calculates profit without a recorded cost', () => {
    const b = basis({
      orders: [order('q1', '2025-12-03', 11800)],
      quotes: [quote('q1', '2025-12-03', 11800, [{ productId: 'pA', description: 'A', quantity: 5, unitPrice: 2000 }], 1800)],
    });
    const p = buildPurchaseIntelligence(b, catalog);
    expect(p.summary).toMatchObject({ totalOrders: 1, totalSales: 11800, totalTax: 1800, totalNetSales: 10000, totalCost: null, grossProfit: null, averageMarginPct: null });
    expect(p.orders[0].lines[0]).toMatchObject({ product: 'Product A', quantity: 5, salesValue: 10000, cost: null, costLabel: COST_UNAVAILABLE, marginLabel: MARGIN_NOT_CALCULATED });
    expect(p.summary.notes.join(' ')).toMatch(/No cost is recorded/);
  });

  it('gross profit = net sales − recorded cost; margin weighted over costed orders only', () => {
    const b = basis({
      orders: [order('q2', '2026-03-01', 20000, { cost: 15000, invoiceId: 'i2' }), order('q1', '2025-12-03', 10000, { cost: 8000, invoiceId: 'i1' }), order('q3', '2026-06-01', 5000)],
      quotes: [
        quote('q1', '2025-12-03', 10000, [{ productId: 'pA', description: 'A', quantity: 5, unitPrice: 2000 }]),
        quote('q2', '2026-03-01', 20000, [{ productId: 'pA', description: 'A', quantity: 5, unitPrice: 2000 }, { productId: 'pB', description: 'B', quantity: 2, unitPrice: 5000 }]),
        quote('q3', '2026-06-01', 5000, []),
      ],
      invoices: [
        { id: 'i1', number: '101', value: 10000, cost: 8000, quotationId: 'q1' },
        { id: 'i2', number: '102', value: 20000, cost: 15000, quotationId: 'q2' },
      ],
    });
    const p = buildPurchaseIntelligence(b, catalog);
    expect(p.summary).toMatchObject({ totalOrders: 3, totalCost: 23000, grossProfit: 7000, ordersWithCost: 2, ordersWithoutCost: 1 });
    expect(p.summary.averageMarginPct).toBeCloseTo(23.3, 1); // 7000 / 30000
    expect(p.orders.find((o) => o.id === 'q1')!.number).toBe('INV 101');
    // Single-line order: its cost is that line's; multi-line: cost is not split.
    expect(p.orders.find((o) => o.id === 'q1')!.lines[0]).toMatchObject({ cost: 8000, grossProfit: 2000, marginPct: 20 });
    expect(p.orders.find((o) => o.id === 'q2')!.lines[0]).toMatchObject({ cost: null, costLabel: 'Recorded for the whole order only' });
    // Unitemised synced order: one line, said so.
    expect(p.orders.find((o) => o.id === 'q3')!.lines[0]).toMatchObject({ product: 'Not itemised in the source system', productKey: null });
    expect(p.margin.highestMarginOrder).toMatchObject({ id: 'q2', marginPct: 25 });
    expect(p.margin.lowestMarginOrder).toMatchObject({ id: 'q1', marginPct: 20 });
    expect(p.margin.mostProfitableProducts[0]).toMatchObject({ key: 'id:pA', grossProfit: 2000 });
    expect(p.products[0]).toMatchObject({ key: 'id:pA', orders: 2, quantity: 10 });
    expect(p.summary.averageDaysBetweenPurchases).toBe(90); // 3 Dec → 1 Jun = 180 days over 2 gaps
  });

  it('a won deal without paperwork counts as an order but is not itemised', () => {
    const p = buildPurchaseIntelligence(basis({ orders: [order('deal-x', '2026-01-01', 7000, { fromWonDeal: true, billable: false, quotationId: undefined })] }), catalog);
    expect(p.orders[0]).toMatchObject({ fromWonDeal: true, outstanding: 0, itemised: false });
    expect(p.orders[0].lines[0].product).toBe('Not itemised (won deal)');
  });
});

describe('reorder prediction (Phase 2)', () => {
  const settings = DEFAULT_GROWTH_SETTINGS;
  const predict = (dates: string[], today: string, manual?: string) => {
    const b = basis({
      orders: dates.map((x, i) => order(`q${i}`, x, 1000 * (i + 1))),
      quotes: dates.map((x, i) => quote(`q${i}`, x, 1000 * (i + 1), [{ productId: 'pA', description: 'A', quantity: 10, unitPrice: 100 * (i + 1) }])),
    });
    return predictReorder({ purchases: buildPurchaseIntelligence(b, catalog), settings, today, dayOf: utcDay, manualExpectedOn: manual });
  };

  it('predicts from the median gap of their own orders — not a fixed year', () => {
    const r = predict(['2025-06-03', '2025-09-03', '2025-12-03'], '2026-02-20');
    expect(r.method).toBe('predicted');
    // Gaps of 92 and 91 days: median 91.5 → 92.
    expect(r.intervalDays).toBe(92);
    expect(r.expectedOn).toBe('2026-03-05');
    expect(r.status).toBe('upcoming');
    expect(r.daysUntil).toBe(13);
    expect(r.products[0]).toMatchObject({ key: 'id:pA', purchases: 3, typicalQuantity: 10 });
  });

  it('with too little history uses the configurable default and calls it an estimate', () => {
    const r = predict(['2025-12-03'], '2026-01-10');
    expect(r.method).toBe('estimated');
    expect(r.confidence).toBeNull();
    expect(r.expectedOn).toBe(addDays('2025-12-03', settings.defaultReorderIntervalDays));
    expect(r.reasons[0]).toMatch(/Estimated, not predicted/);
  });

  it('due today / overdue are judged on the organization’s own day', () => {
    expect(predict(['2025-06-03', '2025-09-03', '2025-12-03'], '2026-03-05').status).toBe('due_today');
    expect(predict(['2025-06-03', '2025-09-03', '2025-12-03'], '2026-03-10').status).toBe('overdue');
  });

  it('a date set by hand wins, and says so', () => {
    const r = predict(['2025-06-03', '2025-09-03', '2025-12-03'], '2026-01-01', '2026-01-20');
    expect(r).toMatchObject({ method: 'manual', expectedOn: '2026-01-20', calculatedOn: '2026-03-05' });
  });

  it('flags declining frequency and customers who have not purchased recently', () => {
    const r = predict(['2024-01-01', '2024-02-01', '2024-03-01', '2024-04-01', '2024-09-01', '2025-03-01'], '2025-12-01');
    expect(r.flags.decliningFrequency).toBe(true);
    expect(r.flags.notPurchasedRecently).toBe(true);
  });

  it('finds months they order in across years', () => {
    const r = predict(['2024-11-10', '2025-03-01', '2025-11-12'], '2025-12-01');
    expect(r.seasonalMonths).toEqual([11]);
  });

  it('nothing to predict without an order', () => {
    expect(predict([], '2026-01-01')).toMatchObject({ status: 'no_purchases', expectedOn: null });
  });
});

describe('recommendations (Phase 6)', () => {
  const settings = DEFAULT_GROWTH_SETTINGS;
  const me = basis({
    orders: [order('q1', '2025-09-03', 2000), order('q2', '2025-12-03', 2200)],
    quotes: [
      quote('q1', '2025-09-03', 2000, [{ productId: 'pA', description: 'A', quantity: 100, unitPrice: 20 }]),
      quote('q2', '2025-12-03', 2200, [{ productId: 'pA', description: 'A', quantity: 100, unitPrice: 22 }]),
    ],
  });
  const other = basis({
    id: 'c2',
    orders: [order('o1', '2025-10-01', 5000), order('o2', '2025-11-01', 5000)],
    quotes: [
      quote('o1', '2025-10-01', 5000, [{ productId: 'pA', description: 'A', quantity: 10, unitPrice: 20 }, { productId: 'pB', description: 'B', quantity: 50, unitPrice: 30 }]),
      quote('o2', '2025-11-01', 5000, [{ productId: 'pA', description: 'A', quantity: 10, unitPrice: 20 }, { productId: 'pB', description: 'B', quantity: 50, unitPrice: 30 }]),
    ],
  });
  const purchases = buildPurchaseIntelligence(me, catalog);
  const otherPurchases = buildPurchaseIntelligence(other, catalog);
  const reorder = predictReorder({ purchases, settings, today: '2026-02-20', dayOf: utcDay });

  it('offers again at the last price paid, never inventing a cost', () => {
    const r = recommendProducts({ currency: 'INR', purchases, reorder, catalog, affinity: buildProductAffinity([purchases, otherPurchases]), openQuotes: [] });
    const a = r.items.find((i) => i.key === 'id:pA')!;
    expect(a).toMatchObject({ kind: 'repeat', suggestedQuantity: 100, suggestedUnitPrice: 22, estimatedSales: 2200, estimatedCost: null, expectedGrossProfit: null, availability: 'active' });
    expect(a.missing.join(' ')).toMatch(/No recorded cost/);
    expect(r.totals.estimatedCost).toBeNull();
  });

  it('cross-sells what other customers buy with it, at the catalog price', () => {
    const r = recommendProducts({ currency: 'INR', purchases, reorder, catalog, affinity: buildProductAffinity([purchases, otherPurchases]), openQuotes: [] });
    const b = r.items.find((i) => i.key === 'id:pB')!;
    expect(b).toMatchObject({ kind: 'cross_sell', suggestedQuantity: 50, suggestedUnitPrice: 3000, priceBasis: 'The Catalog’s current price.' });
  });

  it('uses a recorded unit cost (single-product order) and checks the minimum markup', () => {
    const costed = basis({
      orders: [order('q1', '2025-12-03', 2000, { cost: 1900, invoiceId: 'i1' })],
      quotes: [quote('q1', '2025-12-03', 2000, [{ productId: 'pA', description: 'A', quantity: 100, unitPrice: 20 }])],
      invoices: [{ id: 'i1', value: 2000, cost: 1900, quotationId: 'q1' }],
      minimumMarkupPct: 10,
    });
    const p = buildPurchaseIntelligence(costed, catalog);
    const r = recommendProducts({ currency: 'INR', purchases: p, reorder: predictReorder({ purchases: p, settings, today: '2026-01-01', dayOf: utcDay }), catalog, affinity: new Map(), openQuotes: [{ number: 'Q9', productKeys: ['id:pA'] }], minimumMarkupPct: 10 });
    expect(r.items[0]).toMatchObject({ estimatedCost: 1900, expectedGrossProfit: 100, expectedMarginPct: 5, belowMinimumMarkup: true, openQuotation: 'Q9' });
    expect(r.targetMargin).toMatchObject({ pct: 9.1 });
  });
});

describe('follow-ups and notifications (Phases 3 & 4)', () => {
  const settings = resolveGrowthSettings({ highValueOpportunityAmount: 100000 });
  const opp = { id: 'o1', status: 'not_contacted' as const, customerName: 'ABC', expectedReorderOn: '2026-03-04', estimatedValue: 430000, currency: 'INR' };

  it('one notification key per situation; overdue repeats only every reminderRepeatDays', () => {
    expect(dueNotifications(opp, '2026-02-25', settings).map((n) => n.event)).toEqual(['reorder_approaching', 'high_value_opportunity']);
    expect(dueNotifications(opp, '2026-03-04', settings).map((n) => n.event)).toEqual(['reorder_due_today', 'high_value_opportunity']);
    // "Not contacted" only once the reorder is notContactedAfterDays (3) past due.
    expect(dueNotifications(opp, '2026-03-07', settings).map((n) => n.event)).toContain('not_contacted');
    const day1 = dueNotifications(opp, '2026-03-05', settings).find((n) => n.event === 'reorder_overdue')!.key;
    const day3 = dueNotifications(opp, '2026-03-07', settings).find((n) => n.event === 'reorder_overdue')!.key;
    const day8 = dueNotifications(opp, '2026-03-12', settings).find((n) => n.event === 'reorder_overdue')!.key;
    expect(day1).toBe(day3);
    expect(day8).not.toBe(day1);
  });

  it('nothing for a closed opportunity; quotation awaiting after the configured days', () => {
    expect(dueNotifications({ ...opp, status: 'lost' as const }, '2026-03-10', settings)).toEqual([]);
    const q = { ...opp, status: 'quotation_sent' as const, quotationId: 'q9', quotationNumber: 'Q-9', quotationOn: '2026-03-01', quotationState: 'sent' };
    expect(dueNotifications(q, '2026-03-05', settings).some((n) => n.event === 'quotation_awaiting')).toBe(false);
    expect(dueNotifications(q, '2026-03-08', settings).some((n) => n.event === 'quotation_awaiting')).toBe(true);
  });

  it('a newer order converts an open opportunity; a new quotation marks it sent', () => {
    const base = { status: 'contacted' as const, cycleKey: 'order:q1', lastOrderId: 'q1', createdAt: d('2026-03-01') };
    expect(automaticTransition(base, { lastOrderId: 'q2', lastOrderOn: '2026-03-03', quotes: [] }, utcDay)).toEqual({ status: 'converted', convertedOrderId: 'q2' });
    expect(automaticTransition(base, { lastOrderId: 'q1', lastOrderOn: '2025-12-03', quotes: [{ id: 'x', number: 'X', on: '2026-03-02', state: 'sent' }] }, utcDay)).toMatchObject({ status: 'quotation_sent', quotationId: 'x' });
    expect(automaticTransition({ ...base, status: 'lost' }, { lastOrderId: 'q2', lastOrderOn: '2026-03-03', quotes: [] }, utcDay)).toBeNull();
  });

  it('actions allowed by status', () => {
    expect(canApply('converted', 'mark_contacted')).toMatch(/no longer open/);
    expect(canApply('lost', 'reopen')).toBeNull();
    expect(canApply('contacted', 'reopen')).toMatch(/Only a lost/);
    expect(canApply('closed', 'add_note')).toBeNull();
  });

  it('views filter open follow-ups by their due day', () => {
    expect(viewFilter('lost', '2026-03-04', settings)).toEqual({ status: 'lost' });
    expect(JSON.stringify(viewFilter('overdue', '2026-03-04', settings))).toContain('"$lt":"2026-03-04"');
    expect(viewFilter('all', '2026-03-04', settings)).toEqual({});
  });
});

describe('AI output checks (Phases 6 & 7)', () => {
  it('drops recommendations for products that were not candidates', () => {
    const r = validateRecommendationInsight({ summary: 'x', items: [{ key: 'id:pA', rank: 2, reason: 'r' }, { key: 'id:INVENTED', rank: 1, reason: 'r' }, { key: 'id:pA', rank: 3 }] }, ['id:pA']);
    expect(r.items.map((i) => i.key)).toEqual(['id:pA']);
  });

  it('keeps only citations to records that were given', () => {
    const a = validateAnswer({ answer: 'Average margin 23%', citations: ['E2', 'E99'] }, ['E1', 'E2']);
    expect(a).toMatchObject({ citations: ['E2'], grounded: true });
    expect(validateAnswer({ answer: 'guess', citations: ['E99'] }, ['E1']).grounded).toBe(false);
  });
});

describe('settings', () => {
  it('clamps every value', () => {
    const s = resolveGrowthSettings({ defaultReorderIntervalDays: 1, reminderRepeatDays: 10_000, dailyRunHour: 99, notificationsEnabled: 'yes' as unknown as boolean });
    expect(s).toMatchObject({ defaultReorderIntervalDays: 7, reminderRepeatDays: 90, dailyRunHour: 23, notificationsEnabled: true });
  });
});
