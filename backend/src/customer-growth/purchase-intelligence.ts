// Customer Growth — Phase 1 (purchase history) and Phase 5 (profit & margin).
//
// Pure: no database, no AI. Works from the orders the Customers page already
// counts (customer-profile.builder.ts's orderList — one definition of "an
// order"), the quotations behind them and the invoices they were billed on.
//
// Accounting definitions (the same everywhere in this module):
//   Order value     — what the order was billed at, as the profile counts it
//                     (after discounts; tax included when the source includes it).
//   Tax             — split as on the order's quotation(s), exactly as the
//                     Sales / Gross Margin reports do (won-sales.service.ts's
//                     quotationTax). No tax figure recorded → nothing taken off,
//                     and the order says so.
//   Net sales       — order value − tax.
//   Cost (COGS)     — only the cost a person recorded on the order's invoice
//                     (royalty_invoices.costAmount). Never estimated.
//   Gross profit    — net sales − cost, only where a cost is recorded.
//   Gross margin %  — gross profit ÷ net sales × 100, only where a cost is recorded.
// Rejected quotations and voided invoices are never orders (they are left out
// before this runs); payments, refunds and part-payments come from the
// profile's own payment calculation — revenue, money collected and profit are
// never mixed.

import type { OrderRecord } from '../customer-intelligence/customer-profile.builder';
import type { GrowthCustomerBasis, GrowthQuoteRecord } from '../customer-intelligence/customer-directory.service';
import { quotationTax } from '../reporting/won-sales.service';

const DAY_MS = 86_400_000;
export const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;
const time = (d?: Date) => d?.getTime() ?? 0;

/** What the catalog says about a product today (crm_products) — selling price only; HaiVE records no product cost. */
export interface CatalogProduct {
  id: string;
  name: string;
  sku?: string;
  unitPrice: number;
  isActive: boolean;
  currency?: string;
}

export const COST_UNAVAILABLE = 'Cost unavailable';
export const MARGIN_NOT_CALCULATED = 'Not calculated';

/** One line of the purchase history table. */
export interface PurchaseLine {
  orderId: string;
  orderNumber: string;
  date?: Date;
  product: string;
  /** Stable key for grouping one product across orders (catalog id, else the normalized description). */
  productKey: string | null;
  productId?: string;
  quantity: number | null;
  unitPrice: number | null;
  /** Net of discount and tax. */
  salesValue: number;
  cost: number | null;
  grossProfit: number | null;
  marginPct: number | null;
  costLabel?: string;
  marginLabel?: string;
}

/** One order, with its money worked out by the definitions above. */
export interface PurchaseOrder {
  id: string;
  number: string;
  date?: Date;
  /** As billed. */
  value: number;
  tax: number;
  taxRecorded: boolean;
  netSales: number;
  cost: number | null;
  grossProfit: number | null;
  marginPct: number | null;
  paid: number;
  outstanding: number;
  /** Known only from a deal marked won (nothing invoiced or itemised). */
  fromWonDeal: boolean;
  itemised: boolean;
  lines: PurchaseLine[];
}

export interface ProductStat {
  key: string;
  productId?: string;
  name: string;
  orders: number;
  quantity: number;
  netSales: number;
  lastPurchasedAt?: Date;
  lastUnitPrice: number | null;
  /** Unit prices this customer paid, oldest first. */
  priceHistory: { date?: Date; unitPrice: number; orderNumber: string }[];
  /** Profit attributable to this product — only from orders that held this product alone and carry a cost. */
  attributable: { orders: number; netSales: number; cost: number; grossProfit: number; marginPct: number | null } | null;
}

export interface PurchaseSummary {
  currency: string;
  totalOrders: number;
  /** Sum of order values as billed — the same figure as the Customers page's "Order value". */
  totalSales: number;
  totalTax: number;
  totalNetSales: number;
  /** Null when no order carries a recorded cost. */
  totalCost: number | null;
  grossProfit: number | null;
  /** Gross profit ÷ net sales of the orders with a recorded cost (weighted). */
  averageMarginPct: number | null;
  ordersWithCost: number;
  ordersWithoutCost: number;
  ordersWithoutTax: number;
  firstPurchaseAt?: Date;
  lastPurchaseAt?: Date;
  averageDaysBetweenPurchases: number | null;
  payment: GrowthCustomerBasis['payment'];
  notes: string[];
}

export interface MarginIntelligence {
  revenue: number;
  costOfGoodsSold: number | null;
  grossProfit: number | null;
  averageMarginPct: number | null;
  /** How much of the revenue the figures above rest on (orders with a recorded cost). */
  coverage: { ordersWithCost: number; orders: number; netSalesWithCost: number };
  highestMarginOrder: { id: string; number: string; date?: Date; marginPct: number; grossProfit: number } | null;
  lowestMarginOrder: { id: string; number: string; date?: Date; marginPct: number; grossProfit: number } | null;
  mostProfitableProducts: { key: string; name: string; grossProfit: number; marginPct: number | null; orders: number }[];
  leastProfitableProducts: { key: string; name: string; grossProfit: number; marginPct: number | null; orders: number }[];
  sellingPriceTrends: { key: string; name: string; points: { date?: Date; unitPrice: number }[]; changePct: number | null }[];
  marginTrend: { date?: Date; orderNumber: string; marginPct: number }[];
  notes: string[];
}

export interface PurchaseIntelligence {
  summary: PurchaseSummary;
  orders: PurchaseOrder[];
  products: ProductStat[];
  margin: MarginIntelligence;
}

/** Lower-case, single-spaced: two spellings of the same description group together. */
export const productKeyOf = (productId: string | undefined, description: string): string | null => {
  if (productId) return `id:${productId}`;
  const d = description.toLowerCase().replace(/\s+/g, ' ').trim();
  return d ? `d:${d}` : null;
};

const marginOf = (net: number, cost: number | null) => (cost === null || net <= 0 ? null : round1(((net - cost) / net) * 100));

/** The tax on one order, split as on its quotation (the Sales reports' rule). */
function taxFor(order: OrderRecord, quote: GrowthQuoteRecord | undefined): { tax: number; recorded: boolean } {
  if (!quote) return { tax: 0, recorded: false };
  const split = quotationTax({ quoteAmount: quote.amount, taxes: quote.taxLines.map((amount) => ({ amount })), taxAmount: quote.taxAmount });
  if (!split.recorded || split.amount <= 0) return { tax: 0, recorded: split.recorded };
  return { tax: round2(order.value * Math.min(1, split.tax / split.amount)), recorded: true };
}

export function buildPurchaseIntelligence(basis: GrowthCustomerBasis, catalog: Map<string, CatalogProduct>): PurchaseIntelligence {
  const quoteById = new Map(basis.quotes.map((q) => [q.id, q]));
  const invoiceById = new Map(basis.invoices.map((i) => [i.id, i]));
  const productName = (productId: string | undefined, description: string) => (productId && catalog.get(productId)?.name) || description || 'Unnamed item';

  const orders: PurchaseOrder[] = [...basis.orders]
    .sort((a, b) => time(b.date) - time(a.date))
    .map((o) => {
      const quote = o.quotationId ? quoteById.get(o.quotationId) : undefined;
      const invoice = o.invoiceId ? invoiceById.get(o.invoiceId) : undefined;
      const number = invoice?.number ? `INV ${invoice.number}` : quote?.number ? `Q ${quote.number}` : o.label;
      const { tax, recorded } = taxFor(o, quote);
      const netSales = round2(o.value - tax);
      const cost = o.cost === null ? null : round2(o.cost);
      const grossProfit = cost === null ? null : round2(netSales - cost);
      const items = quote?.items ?? [];
      // Lines carry no cost of their own: HaiVE records cost per order only. A single-line order is the one
      // case where the order's cost is that line's cost.
      const single = items.length === 1;
      const lines: PurchaseLine[] = items.length
        ? items.map((i) => {
            const lineNet = round2(Math.max(0, i.lineSubtotal - i.discount));
            const lineCost = single ? cost : null;
            return {
              orderId: o.id,
              orderNumber: number,
              date: o.date,
              product: productName(i.productId, i.description),
              productKey: productKeyOf(i.productId, i.description),
              productId: i.productId,
              quantity: i.quantity,
              unitPrice: i.unitPrice,
              salesValue: lineNet,
              cost: lineCost,
              grossProfit: lineCost === null ? null : round2(lineNet - lineCost),
              marginPct: marginOf(lineNet, lineCost),
              ...(lineCost === null ? { costLabel: cost === null ? COST_UNAVAILABLE : 'Recorded for the whole order only', marginLabel: MARGIN_NOT_CALCULATED } : {}),
            };
          })
        : [
            {
              orderId: o.id,
              orderNumber: number,
              date: o.date,
              product: o.fromWonDeal ? 'Not itemised (won deal)' : 'Not itemised in the source system',
              productKey: null,
              quantity: null,
              unitPrice: null,
              salesValue: netSales,
              cost,
              grossProfit,
              marginPct: marginOf(netSales, cost),
              ...(cost === null ? { costLabel: COST_UNAVAILABLE, marginLabel: MARGIN_NOT_CALCULATED } : {}),
            },
          ];
      return {
        id: o.id,
        number,
        date: o.date,
        value: round2(o.value),
        tax,
        taxRecorded: recorded,
        netSales,
        cost,
        grossProfit,
        marginPct: marginOf(netSales, cost),
        paid: round2(o.paid),
        outstanding: o.billable ? round2(Math.max(0, o.value - o.paid)) : 0,
        fromWonDeal: o.fromWonDeal,
        itemised: items.length > 0,
        lines,
      };
    });

  // ---- products
  const byProduct = new Map<string, ProductStat & { orderIds: Set<string> }>();
  for (const order of [...orders].reverse()) {
    for (const line of order.lines) {
      if (!line.productKey) continue;
      let stat = byProduct.get(line.productKey);
      if (!stat) {
        stat = { key: line.productKey, productId: line.productId, name: line.product, orders: 0, quantity: 0, netSales: 0, lastUnitPrice: null, priceHistory: [], attributable: null, orderIds: new Set() };
        byProduct.set(line.productKey, stat);
      }
      if (!stat.orderIds.has(order.id)) {
        stat.orderIds.add(order.id);
        stat.orders += 1;
      }
      stat.quantity += line.quantity ?? 0;
      stat.netSales = round2(stat.netSales + line.salesValue);
      stat.lastPurchasedAt = order.date ?? stat.lastPurchasedAt;
      if (line.unitPrice !== null) {
        stat.lastUnitPrice = line.unitPrice;
        stat.priceHistory.push({ date: order.date, unitPrice: line.unitPrice, orderNumber: order.number });
      }
      if (order.lines.length === 1 && line.cost !== null && line.grossProfit !== null) {
        const a = stat.attributable ?? { orders: 0, netSales: 0, cost: 0, grossProfit: 0, marginPct: null };
        a.orders += 1;
        a.netSales = round2(a.netSales + line.salesValue);
        a.cost = round2(a.cost + line.cost);
        a.grossProfit = round2(a.grossProfit + line.grossProfit);
        a.marginPct = marginOf(a.netSales, a.cost);
        stat.attributable = a;
      }
    }
  }
  const products: ProductStat[] = [...byProduct.values()]
    .map(({ orderIds: _ids, ...stat }) => stat)
    .sort((a, b) => b.orders - a.orders || b.quantity - a.quantity || b.netSales - a.netSales);

  // ---- summary
  const costed = orders.filter((o) => o.cost !== null);
  const netWithCost = round2(costed.reduce((s, o) => s + o.netSales, 0));
  const totalCost = costed.length ? round2(costed.reduce((s, o) => s + (o.cost ?? 0), 0)) : null;
  const grossProfit = totalCost === null ? null : round2(netWithCost - totalCost);
  const averageMarginPct = grossProfit === null || netWithCost <= 0 ? null : round1((grossProfit / netWithCost) * 100);
  const dated = orders.filter((o) => o.date).map((o) => o.date!).sort((a, b) => a.getTime() - b.getTime());
  const days = [...new Set(dated.map((d) => Math.floor(d.getTime() / DAY_MS)))];
  const averageDaysBetweenPurchases = days.length >= 2 ? Math.round((days[days.length - 1] - days[0]) / (days.length - 1)) : null;
  const notes: string[] = [];
  if (orders.length === 0) notes.push('No order is recorded for this customer yet.');
  if (orders.length > 0 && costed.length === 0) notes.push('No cost is recorded on any of their orders, so profit and margin are not calculated.');
  else if (costed.length > 0 && costed.length < orders.length)
    notes.push(`Profit and margin rest on the ${costed.length} of ${orders.length} orders that carry a recorded cost; the others are left out rather than guessed.`);
  const withoutTax = orders.filter((o) => !o.taxRecorded && !o.fromWonDeal).length;
  if (withoutTax > 0) notes.push(`${withoutTax} order${withoutTax === 1 ? ' has' : 's have'} no tax recorded on ${withoutTax === 1 ? 'its' : 'their'} quotation, so nothing is taken off for tax.`);
  if (orders.some((o) => !o.itemised)) notes.push('Orders synced from a CRM without line items are shown as one line, “not itemised”.');

  const summary: PurchaseSummary = {
    currency: basis.currency,
    totalOrders: orders.length,
    totalSales: round2(orders.reduce((s, o) => s + o.value, 0)),
    totalTax: round2(orders.reduce((s, o) => s + o.tax, 0)),
    totalNetSales: round2(orders.reduce((s, o) => s + o.netSales, 0)),
    totalCost,
    grossProfit,
    averageMarginPct,
    ordersWithCost: costed.length,
    ordersWithoutCost: orders.length - costed.length,
    ordersWithoutTax: withoutTax,
    firstPurchaseAt: dated[0],
    lastPurchaseAt: dated[dated.length - 1],
    averageDaysBetweenPurchases,
    payment: basis.payment,
    notes,
  };

  // ---- margin intelligence
  const byMargin = costed.filter((o) => o.marginPct !== null).sort((a, b) => b.marginPct! - a.marginPct!);
  const pick = (o: PurchaseOrder | undefined) => (o ? { id: o.id, number: o.number, date: o.date, marginPct: o.marginPct!, grossProfit: o.grossProfit! } : null);
  const profitable = products
    .filter((p) => p.attributable)
    .map((p) => ({ key: p.key, name: p.name, grossProfit: p.attributable!.grossProfit, marginPct: p.attributable!.marginPct, orders: p.attributable!.orders }))
    .sort((a, b) => b.grossProfit - a.grossProfit);
  const marginNotes = [...(costed.length === 0 ? ['No order carries a recorded cost: cost, profit and margin are not calculated.'] : [])];
  if (products.length > 0 && profitable.length === 0)
    marginNotes.push('Product-level profit needs an order that held one product and carries a cost; none does, so no product is ranked by profit.');
  else if (profitable.length > 0) marginNotes.push('Product profit counts only orders that held that product alone — HaiVE records cost per order, not per line.');
  const margin: MarginIntelligence = {
    revenue: summary.totalNetSales,
    costOfGoodsSold: totalCost,
    grossProfit,
    averageMarginPct,
    coverage: { ordersWithCost: costed.length, orders: orders.length, netSalesWithCost: netWithCost },
    highestMarginOrder: pick(byMargin[0]),
    lowestMarginOrder: byMargin.length > 1 ? pick(byMargin[byMargin.length - 1]) : null,
    mostProfitableProducts: profitable.slice(0, 5),
    leastProfitableProducts: profitable.length > 1 ? [...profitable].reverse().slice(0, 5) : [],
    sellingPriceTrends: products
      .filter((p) => p.priceHistory.length >= 2)
      .slice(0, 10)
      .map((p) => {
        const first = p.priceHistory[0].unitPrice;
        const last = p.priceHistory[p.priceHistory.length - 1].unitPrice;
        return { key: p.key, name: p.name, points: p.priceHistory.map(({ date, unitPrice }) => ({ date, unitPrice })), changePct: first > 0 ? round1(((last - first) / first) * 100) : null };
      }),
    marginTrend: [...costed]
      .filter((o) => o.marginPct !== null)
      .sort((a, b) => time(a.date) - time(b.date))
      .map((o) => ({ date: o.date, orderNumber: o.number, marginPct: o.marginPct! })),
    notes: marginNotes,
  };
  return { summary, orders, products, margin };
}
