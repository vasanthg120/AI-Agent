// Customer Growth — Phase 6: what to offer this customer next.
//
// Pure and deterministic. Every number comes from a record, and says which:
//   - quantity: what this customer usually orders of it (median), else what
//     other customers of the business usually order of it;
//   - price: the last price THIS customer paid, else the catalog's current price;
//   - cost: only a cost a person recorded — the latest recorded unit cost of an
//     order that held that product alone. HaiVE has no supplier price list and
//     no stock count: when no cost is recorded, cost, profit and margin are left
//     empty and the recommendation says so. Availability is what the catalog
//     says (active or not); stock is not tracked.
// The AI (customer-growth.service.ts) may only explain and rank these
// candidates; it never changes a figure, a price or sends anything.

import type { CatalogProduct, PurchaseIntelligence } from './purchase-intelligence';
import { round2 } from './purchase-intelligence';
import type { ReorderPrediction } from './reorder-prediction';

const median = (values: number[]) => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** What the business's orders say about one product, across every customer — for cross-sell. */
export interface ProductAffinity {
  name: string;
  productId?: string;
  orders: number;
  quantities: number[];
  /** Other products bought in the same order, and how often. */
  boughtWith: Map<string, number>;
}

/** Products bought together, across every customer of the business (their own orders only — no other business). */
export function buildProductAffinity(all: PurchaseIntelligence[]): Map<string, ProductAffinity> {
  const map = new Map<string, ProductAffinity>();
  for (const customer of all) {
    for (const order of customer.orders) {
      const keys = [...new Set(order.lines.map((l) => l.productKey).filter((k): k is string => !!k))];
      for (const line of order.lines) {
        if (!line.productKey) continue;
        const a: ProductAffinity = map.get(line.productKey) ?? { name: line.product, productId: line.productId, orders: 0, quantities: [], boughtWith: new Map() };
        if (line.quantity) a.quantities.push(line.quantity);
        map.set(line.productKey, a);
      }
      for (const key of keys) {
        const a = map.get(key)!;
        a.orders += 1;
        for (const other of keys) if (other !== key) a.boughtWith.set(other, (a.boughtWith.get(other) ?? 0) + 1);
      }
    }
  }
  return map;
}

export interface Recommendation {
  key: string;
  productId?: string;
  name: string;
  kind: 'repeat' | 'cross_sell';
  suggestedQuantity: number | null;
  quantityBasis: string;
  suggestedUnitPrice: number | null;
  priceBasis: string;
  catalogUnitPrice: number | null;
  estimatedSales: number | null;
  estimatedCost: number | null;
  costBasis: string;
  expectedGrossProfit: number | null;
  expectedMarginPct: number | null;
  /** What the catalog says today. Stock is not tracked in HaiVE. */
  availability: 'active' | 'inactive' | 'not_in_catalog';
  belowMinimumMarkup: boolean | null;
  openQuotation?: string;
  reasons: string[];
  missing: string[];
}

export interface RecommendationSet {
  currency: string;
  eligible: boolean;
  items: Recommendation[];
  totals: { estimatedSales: number | null; estimatedCost: number | null; expectedGrossProfit: number | null; expectedMarginPct: number | null; pricedItems: number; costedItems: number };
  /** The margin to aim for, and what it rests on — never invented. */
  targetMargin: { pct: number; basis: string } | null;
  policy: { minimumMarkupPct: number | null; salesDiscountPct: number | null };
  notes: string[];
}

export interface RecommendationInput {
  currency: string;
  purchases: PurchaseIntelligence;
  reorder: ReorderPrediction;
  catalog: Map<string, CatalogProduct>;
  affinity: Map<string, ProductAffinity>;
  /** Their quotations still awaiting an answer, with the product keys on them. */
  openQuotes: { number: string; productKeys: string[] }[];
  minimumMarkupPct?: number;
  salesDiscountPct?: number;
  maxRepeat?: number;
  maxCrossSell?: number;
}

const catalogIdOf = (key: string) => (key.startsWith('id:') ? key.slice(3) : undefined);
const shortDate = (d?: Date) => (d ? d.toISOString().slice(0, 10) : 'an undated order');

export function recommendProducts(input: RecommendationInput): RecommendationSet {
  const { purchases, reorder, catalog, affinity, currency } = input;
  const minimumMarkupPct = typeof input.minimumMarkupPct === 'number' ? input.minimumMarkupPct : null;
  const salesDiscountPct = typeof input.salesDiscountPct === 'number' ? input.salesDiscountPct : null;
  const notes: string[] = ['Stock levels are not tracked in HaiVE: availability is only whether the product is active in the Catalog.'];

  // Latest recorded unit cost per product: only from an order that held that product alone (its cost is that line's).
  const unitCost = new Map<string, { unitCost: number; date?: Date; order: string }>();
  for (const order of [...purchases.orders].reverse()) {
    if (order.lines.length !== 1) continue;
    const line = order.lines[0];
    if (!line.productKey || line.cost === null || !line.quantity) continue;
    unitCost.set(line.productKey, { unitCost: round2(line.cost / line.quantity), date: order.date, order: order.number });
  }
  const productDue = new Map(reorder.products.map((p) => [p.key, p]));
  const quotedIn = (key: string) => input.openQuotes.find((q) => q.productKeys.includes(key))?.number;

  const build = (key: string, name: string, kind: Recommendation['kind'], quantity: number | null, quantityBasis: string, price: number | null, priceBasis: string, reasons: string[]): Recommendation => {
    const productId = catalogIdOf(key);
    const listed = productId ? catalog.get(productId) : undefined;
    const missing: string[] = [];
    const cost = unitCost.get(key);
    const sales = quantity !== null && price !== null ? round2(quantity * price) : null;
    const estimatedCost = cost && quantity !== null ? round2(cost.unitCost * quantity) : null;
    const gp = sales !== null && estimatedCost !== null ? round2(sales - estimatedCost) : null;
    if (price === null) missing.push('No selling price: they never paid one for it and the Catalog has none.');
    if (quantity === null) missing.push('No quantity history to suggest a quantity from.');
    if (!cost) missing.push('No recorded cost for this product (HaiVE holds no supplier cost), so profit and margin are not estimated.');
    if (!listed) missing.push(productId ? 'Not found in the Catalog any more.' : 'Not a Catalog product (free-text line), so its availability is unknown.');
    const belowMinimumMarkup =
      minimumMarkupPct !== null && cost && price !== null ? price < cost.unitCost * (1 + minimumMarkupPct / 100) : null;
    if (belowMinimumMarkup) reasons.push(`At this price the markup is below the customer’s minimum of ${minimumMarkupPct}% on the last recorded cost — review before quoting.`);
    const openQuotation = quotedIn(key);
    if (openQuotation) reasons.push(`Already on open quotation ${openQuotation}.`);
    return {
      key,
      productId,
      name: listed?.name ?? name,
      kind,
      suggestedQuantity: quantity,
      quantityBasis,
      suggestedUnitPrice: price,
      priceBasis,
      catalogUnitPrice: listed ? listed.unitPrice : null,
      estimatedSales: sales,
      estimatedCost,
      costBasis: cost ? `Last recorded unit cost ${cost.unitCost} (order ${cost.order}, ${shortDate(cost.date)}) — historical, not a current supplier price.` : 'Cost unavailable',
      expectedGrossProfit: gp,
      expectedMarginPct: gp !== null && sales! > 0 ? Math.round((gp / sales!) * 1000) / 10 : null,
      availability: listed ? (listed.isActive ? 'active' : 'inactive') : 'not_in_catalog',
      belowMinimumMarkup,
      ...(openQuotation ? { openQuotation } : {}),
      reasons,
      missing,
    };
  };

  // ---- repeat: what they already buy
  const repeat = purchases.products
    .map((p) => {
      const due = productDue.get(p.key);
      const listed = p.productId ? catalog.get(p.productId) : undefined;
      const score = p.orders * 2 + (due && due.expectedOn <= (reorder.expectedOn ?? due.expectedOn) ? 3 : 0) + (listed && !listed.isActive ? -5 : 0);
      return { p, due, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, input.maxRepeat ?? 5)
    .map(({ p, due }) => {
      const quantity = due?.typicalQuantity ?? (p.quantity > 0 && p.orders > 0 ? Math.round(p.quantity / p.orders) : null);
      const reasons = [`Bought in ${p.orders} order${p.orders === 1 ? '' : 's'}${p.lastPurchasedAt ? `, last on ${shortDate(p.lastPurchasedAt)}` : ''}.`];
      if (due) reasons.push(`They reorder it about every ${due.medianIntervalDays} days; next expected ${due.expectedOn}.`);
      const lastPrice = p.priceHistory[p.priceHistory.length - 1];
      const listed = p.productId ? catalog.get(p.productId) : undefined;
      if (lastPrice && listed && listed.unitPrice > 0 && listed.unitPrice !== lastPrice.unitPrice)
        reasons.push(`Catalog price today is ${listed.unitPrice}; they last paid ${lastPrice.unitPrice}.`);
      return build(
        p.key,
        p.name,
        'repeat',
        quantity,
        due?.typicalQuantity ? `Their usual quantity of it (median of ${due.purchases} purchases).` : quantity !== null ? `Their average quantity per order (${p.quantity} over ${p.orders}).` : 'No quantity recorded.',
        lastPrice ? lastPrice.unitPrice : listed && listed.unitPrice > 0 ? listed.unitPrice : null,
        lastPrice ? `The price they last paid (${lastPrice.orderNumber}, ${shortDate(lastPrice.date)}).` : listed ? 'The Catalog’s current price.' : 'No price on record.',
        reasons,
      );
    });

  // ---- cross-sell: bought together with what they buy, by the business's other customers
  const theirs = new Set(purchases.products.map((p) => p.key));
  const together = new Map<string, number>();
  for (const key of theirs) for (const [other, count] of affinity.get(key)?.boughtWith ?? []) if (!theirs.has(other)) together.set(other, (together.get(other) ?? 0) + count);
  const cross = [...together.entries()]
    .filter(([key, count]) => {
      if (count < 2) return false;
      const id = catalogIdOf(key);
      return !id || catalog.get(id)?.isActive !== false;
    })
    .sort((a, b) => b[1] - a[1])
    .slice(0, input.maxCrossSell ?? 3)
    .map(([key, count]) => {
      const a = affinity.get(key)!;
      const listed = a.productId ? catalog.get(a.productId) : undefined;
      const qty = a.quantities.length ? Math.round(median(a.quantities)) : null;
      return build(
        key,
        a.name,
        'cross_sell',
        qty,
        qty !== null ? `What other customers usually order of it (median of ${a.quantities.length}).` : 'No quantity recorded.',
        listed && listed.unitPrice > 0 ? listed.unitPrice : null,
        listed ? 'The Catalog’s current price.' : 'No catalog price — price it before offering.',
        [`Bought ${count} time${count === 1 ? '' : 's'} in the same order as products this customer buys.`],
      );
    });

  const items = [...repeat, ...cross];
  const priced = items.filter((i) => i.estimatedSales !== null);
  const costed = priced.filter((i) => i.estimatedCost !== null);
  const totalSales = priced.length ? round2(priced.reduce((s, i) => s + i.estimatedSales!, 0)) : null;
  const allCosted = priced.length > 0 && costed.length === priced.length;
  const totalCost = allCosted ? round2(costed.reduce((s, i) => s + i.estimatedCost!, 0)) : null;
  const totalGp = totalSales !== null && totalCost !== null ? round2(totalSales - totalCost) : null;
  if (priced.length > 0 && !allCosted)
    notes.push(`Total cost and profit are left empty: ${priced.length - costed.length} of ${priced.length} priced item${priced.length === 1 ? ' has' : 's have'} no recorded cost.`);

  let targetMargin: RecommendationSet['targetMargin'] = null;
  if (minimumMarkupPct !== null && minimumMarkupPct > 0)
    targetMargin = { pct: Math.round((minimumMarkupPct / (100 + minimumMarkupPct)) * 1000) / 10, basis: `The customer’s minimum markup of ${minimumMarkupPct}% (set on the customer).` };
  else if (purchases.margin.averageMarginPct !== null)
    targetMargin = { pct: purchases.margin.averageMarginPct, basis: `Their historical average margin across ${purchases.margin.coverage.ordersWithCost} order(s) with a recorded cost.` };
  if (!targetMargin) notes.push('No margin target: neither a minimum markup nor a recorded cost exists for this customer.');

  return {
    currency,
    eligible: purchases.summary.totalOrders > 0,
    items,
    totals: {
      estimatedSales: totalSales,
      estimatedCost: totalCost,
      expectedGrossProfit: totalGp,
      expectedMarginPct: totalGp !== null && totalSales! > 0 ? Math.round((totalGp / totalSales!) * 1000) / 10 : null,
      pricedItems: priced.length,
      costedItems: costed.length,
    },
    targetMargin,
    policy: { minimumMarkupPct, salesDiscountPct },
    notes: purchases.summary.totalOrders === 0 ? ['No order yet — recommendations start with their first order.', ...notes] : notes,
  };
}
