// Customer Growth — Phase 2: when is this customer likely to buy again?
//
// Pure and deterministic: no database, no AI. Worked out from the days the
// customer really ordered on (the profile's own orders), in the organization's
// own calendar (timezone), never a fixed one-year reminder:
//
//   - enough history (settings.minOrdersForPrediction orders on different days):
//     the median gap between their recent orders — robust to one odd order —
//     with a confidence from how regular those gaps are;  method = 'predicted'
//   - less history: the organization's configurable default interval, shown as
//     an estimate, never as a prediction;                 method = 'estimated'
//   - a date a person set by hand wins over both;         method = 'manual'
//
// Every result carries the reasons it rests on.

import type { PurchaseIntelligence } from './purchase-intelligence';
import type { GrowthSettings } from './growth-settings';

const DAY_MS = 86_400_000;
const RECENT_GAPS = 6;

export type ReorderMethod = 'predicted' | 'estimated' | 'manual';
export type ReorderStatus = 'overdue' | 'due_today' | 'upcoming' | 'scheduled' | 'no_purchases';

export interface ProductReorder {
  key: string;
  name: string;
  purchases: number;
  medianIntervalDays: number;
  lastPurchasedOn: string;
  expectedOn: string;
  typicalQuantity: number | null;
}

export interface ReorderPrediction {
  status: ReorderStatus;
  method: ReorderMethod | null;
  /** 'YYYY-MM-DD' in the organization's timezone. */
  expectedOn: string | null;
  /** The date worked out from history (or the default), even when a person overrode it. */
  calculatedOn: string | null;
  intervalDays: number | null;
  confidence: 'high' | 'medium' | 'low' | null;
  /** Negative: overdue by that many days. */
  daysUntil: number | null;
  lastPurchaseOn: string | null;
  daysSinceLastPurchase: number | null;
  purchaseDays: number;
  flags: {
    notPurchasedRecently: boolean;
    decliningFrequency: boolean;
    repeatOpportunity: boolean;
  };
  /** Months (1-12) they ordered in during at least two different years — only with two or more years of history. */
  seasonalMonths: number[];
  products: ProductReorder[];
  /** Median net value of their last (up to five) orders — what a repeat order is likely worth. Null without orders. */
  estimatedOrderValue: number | null;
  reasons: string[];
}

// ---- calendar helpers on "YYYY-MM-DD" -----------------------------------------------------

export const ymdToUtc = (ymd: string) => Date.parse(`${ymd}T00:00:00.000Z`);
export const addDays = (ymd: string, n: number) => new Date(ymdToUtc(ymd) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((ymdToUtc(to) - ymdToUtc(from)) / DAY_MS);

const median = (values: number[]) => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface ReorderInput {
  purchases: PurchaseIntelligence;
  settings: GrowthSettings;
  /** Today in the organization's timezone. */
  today: string;
  /** The organization's day of an instant. */
  dayOf: (instant: Date) => string;
  /** A date a person set by hand for this customer's next reorder. */
  manualExpectedOn?: string | null;
}

export function predictReorder(input: ReorderInput): ReorderPrediction {
  const { purchases, settings, today, dayOf } = input;
  const orders = purchases.orders.filter((o) => o.date);
  const days = [...new Set(orders.map((o) => dayOf(o.date!)))].sort();
  const reasons: string[] = [];
  const recentValues = [...orders]
    .sort((a, b) => b.date!.getTime() - a.date!.getTime())
    .slice(0, 5)
    .map((o) => o.netSales)
    .filter((v) => v > 0);
  const estimatedOrderValue = recentValues.length ? Math.round(median(recentValues) * 100) / 100 : null;

  if (days.length === 0) {
    const manual = input.manualExpectedOn ?? null;
    return {
      status: manual ? statusOf(daysBetween(today, manual), settings) : 'no_purchases',
      method: manual ? 'manual' : null,
      expectedOn: manual,
      calculatedOn: null,
      intervalDays: null,
      confidence: null,
      daysUntil: manual ? daysBetween(today, manual) : null,
      lastPurchaseOn: null,
      daysSinceLastPurchase: null,
      purchaseDays: 0,
      flags: { notPurchasedRecently: false, decliningFrequency: false, repeatOpportunity: false },
      seasonalMonths: [],
      products: [],
      estimatedOrderValue: null,
      reasons: manual ? ['No dated order yet; the date was set by hand.'] : ['No dated order yet — nothing to predict a reorder from.'],
    };
  }

  const last = days[days.length - 1];
  const gaps = days.slice(1).map((d, i) => daysBetween(days[i], d)).filter((g) => g > 0);
  const recent = gaps.slice(-RECENT_GAPS);
  let method: ReorderMethod;
  let interval: number;
  let confidence: ReorderPrediction['confidence'];
  if (days.length >= settings.minOrdersForPrediction && recent.length >= 1) {
    method = 'predicted';
    interval = Math.max(1, Math.round(median(recent)));
    const avg = mean(recent);
    const sd = Math.sqrt(mean(recent.map((g) => (g - avg) ** 2)));
    const cv = avg > 0 ? sd / avg : 1;
    confidence = recent.length >= 3 && cv < 0.35 ? 'high' : recent.length >= 2 && cv < 0.7 ? 'medium' : 'low';
    reasons.push(
      `Predicted from ${plural(days.length, 'order')} on different days: they typically reorder every ${interval} days (median of the last ${plural(recent.length, 'gap')}).`,
    );
  } else {
    method = 'estimated';
    interval = settings.defaultReorderIntervalDays;
    confidence = null;
    reasons.push(
      `Estimated, not predicted: only ${plural(days.length, 'order')} on record (a prediction needs ${settings.minOrdersForPrediction}), so the default ${interval}-day interval is used.`,
    );
    if (gaps.length === 1) reasons.push(`Their one gap between orders so far was ${gaps[0]} days.`);
  }
  const calculatedOn = addDays(last, interval);
  const manual = input.manualExpectedOn ?? null;
  const expectedOn = manual ?? calculatedOn;
  if (manual) {
    reasons.unshift(`Set by hand to ${manual} (the calculation gives ${calculatedOn}).`);
    method = 'manual';
  }
  const daysUntil = daysBetween(today, expectedOn);
  const sinceLast = daysBetween(last, today);

  // Declining: the latest gaps are clearly longer than the ones before — or they have now gone much longer than usual.
  let decliningFrequency = false;
  if (gaps.length >= 3) {
    const lastTwo = mean(gaps.slice(-2));
    const before = mean(gaps.slice(0, -2));
    if (before > 0 && lastTwo >= before * 1.5) {
      decliningFrequency = true;
      reasons.push(`Ordering less often: the last two gaps average ${Math.round(lastTwo)} days against ${Math.round(before)} before.`);
    }
  }
  if (!decliningFrequency && method !== 'estimated' && gaps.length >= 2 && sinceLast > interval * 2) {
    decliningFrequency = true;
    reasons.push(`It has been ${sinceLast} days since their last order — more than twice their usual ${interval}.`);
  }
  const notPurchasedRecently = sinceLast >= settings.notPurchasedRecentlyDays;
  if (notPurchasedRecently) reasons.push(`No purchase for ${sinceLast} days (the threshold is ${settings.notPurchasedRecentlyDays}).`);

  // Seasonal: only with two or more years of history.
  const seasonalMonths: number[] = [];
  if (daysBetween(days[0], last) >= 365) {
    const yearsByMonth = new Map<number, Set<string>>();
    for (const d of days) {
      const month = Number(d.slice(5, 7));
      if (!yearsByMonth.has(month)) yearsByMonth.set(month, new Set());
      yearsByMonth.get(month)!.add(d.slice(0, 4));
    }
    for (const [month, years] of yearsByMonth) if (years.size >= 2) seasonalMonths.push(month);
    seasonalMonths.sort((a, b) => a - b);
    if (seasonalMonths.length) {
      const names = seasonalMonths.map((m) => new Date(Date.UTC(2000, m - 1, 1)).toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }));
      reasons.push(`Seasonal pattern: they ordered in ${names.join(', ')} in more than one year.`);
    }
  }

  // Product by product: products they bought on three or more different days.
  const productDays = new Map<string, { name: string; days: Set<string>; quantities: number[] }>();
  for (const o of orders) {
    for (const line of o.lines) {
      if (!line.productKey) continue;
      const p = productDays.get(line.productKey) ?? { name: line.product, days: new Set<string>(), quantities: [] };
      p.days.add(dayOf(o.date!));
      if (line.quantity) p.quantities.push(line.quantity);
      productDays.set(line.productKey, p);
    }
  }
  const products: ProductReorder[] = [...productDays.entries()]
    .filter(([, p]) => p.days.size >= 3)
    .map(([key, p]) => {
      const pd = [...p.days].sort();
      const pg = pd.slice(1).map((d, i) => daysBetween(pd[i], d)).filter((g) => g > 0);
      const m = Math.max(1, Math.round(median(pg.slice(-RECENT_GAPS))));
      return {
        key,
        name: p.name,
        purchases: pd.length,
        medianIntervalDays: m,
        lastPurchasedOn: pd[pd.length - 1],
        expectedOn: addDays(pd[pd.length - 1], m),
        typicalQuantity: p.quantities.length ? Math.round(median(p.quantities)) : null,
      };
    })
    .sort((a, b) => a.expectedOn.localeCompare(b.expectedOn))
    .slice(0, 10);

  const status = statusOf(daysUntil, settings);
  const repeatOpportunity = (status === 'overdue' || status === 'due_today' || status === 'upcoming') && !(notPurchasedRecently && days.length < 2);
  return {
    status,
    method,
    expectedOn,
    calculatedOn,
    intervalDays: interval,
    confidence,
    daysUntil,
    lastPurchaseOn: last,
    daysSinceLastPurchase: sinceLast,
    purchaseDays: days.length,
    flags: { notPurchasedRecently, decliningFrequency, repeatOpportunity },
    seasonalMonths,
    products,
    estimatedOrderValue,
    reasons,
  };
}

export function statusOf(daysUntil: number, settings: GrowthSettings): ReorderStatus {
  if (daysUntil < 0) return 'overdue';
  if (daysUntil === 0) return 'due_today';
  if (daysUntil <= settings.upcomingWindowDays) return 'upcoming';
  return 'scheduled';
}
