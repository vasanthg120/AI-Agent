import type { BusinessHealthItem } from '../analytics-dashboard/businesses-overview.service';
import { money } from '../common/money';
import { Evidence, InsightDraft, SuggestedAction } from './insight.types';

// The detectors: pure functions from records already read (signals.service.ts)
// to insights. No database, no AI, no clock of their own (`now` is passed in),
// so every rule is visible here and tested in detectors.spec.ts.
//
// The thresholds are deliberately conservative. Haive should speak up when
// something clearly needs a person, not narrate every small movement.

export interface BusinessRef {
  id: string;
  name: string;
  timeZone: string;
  currency: string;
}

const DAY = 24 * 60 * 60 * 1000;
export const THRESHOLDS = {
  // Revenue: too early in the month to compare before this day.
  revenueMinDay: 5,
  revenueDrop: 0.15,
  revenueSharpDrop: 0.4,
  revenueRise: 0.25,
  // A high-value deal is in the top quarter of open deals; quiet = no change in the CRM for this long.
  stalledDays: 14,
  // A quotation is "waiting" between these ages.
  quoteMinDays: 7,
  quoteMaxDays: 60,
  // A repeat buyer: this many accepted quotations in a year, the last one at least this long ago.
  repeatBuyerQuotes: 2,
  dormantDays: 45,
  customerInsightsPerBusiness: 5,
  // Calls: reviewed in the last week; below this /10 is flagged; at or above highlight is a good example.
  callWindowDays: 7,
  callLowScore: 5,
  callHighlightScore: 8,
  callInsightsPerBusiness: 10,
  // Trends: two periods of this many days, at least this many reviewed calls in each, a change of at least this much (/10).
  trendPeriodDays: 14,
  trendMinCalls: 2,
  trendMinChange: 1,
  // Follow-ups: this many overdue tasks for one person.
  overdueTasks: 3,
  evidenceRows: 5,
} as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const daysSince = (at: Date | undefined, now: Date) => (at ? Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / DAY)) : Infinity);
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (share: number) => Math.round(Math.abs(share) * 100);

export function dayLabel(at: Date | string, timeZone: string): string {
  const date = typeof at === 'string' ? new Date(`${at.slice(0, 10)}T12:00:00.000Z`) : at;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: typeof at === 'string' ? 'UTC' : timeZone }).format(date);
}

function monthName(day: string): string {
  return new Intl.DateTimeFormat('en-GB', { month: 'long', timeZone: 'UTC' }).format(new Date(`${day.slice(0, 10)}T12:00:00.000Z`));
}

/** The value at the given share of a sorted list (0.75 = upper quartile). */
export function percentile(values: number[], share: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * (sorted.length - 1)))];
}

function tomorrow(now: Date): string {
  return new Date(now.getTime() + DAY).toISOString().slice(0, 10);
}

// ---- revenue ------------------------------------------------------------------------------

export interface RevenuePaceInput {
  today: string;
  thisSpan: { value: number; count: number };
  lastSpan: { value: number; count: number };
  lastFrom: string;
  lastTo: string;
}

/** Won revenue so far this month against the same days of last month. */
export function detectRevenuePace(business: BusinessRef, input: RevenuePaceInput): InsightDraft[] {
  const day = Number(input.today.slice(8, 10));
  const { thisSpan, lastSpan } = input;
  if (day < THRESHOLDS.revenueMinDay || lastSpan.value <= 0) return [];
  const change = (thisSpan.value - lastSpan.value) / lastSpan.value;
  const down = change <= -THRESHOLDS.revenueDrop;
  const up = change >= THRESHOLDS.revenueRise && thisSpan.count >= 2;
  if (!down && !up) return [];

  const thisLabel = `1–${day} ${monthName(input.today)}`;
  const lastLabel = `${dayLabel(input.lastFrom, 'UTC')}–${dayLabel(input.lastTo, 'UTC')}`;
  const evidence: Evidence[] = [
    { label: `Won ${thisLabel}`, value: `${money(thisSpan.value, business.currency)} from ${plural(thisSpan.count, 'deal')}`, source: 'revenue' },
    { label: `Won ${lastLabel}`, value: `${money(lastSpan.value, business.currency)} from ${plural(lastSpan.count, 'deal')}`, source: 'revenue' },
  ];
  const confidence = Math.min(thisSpan.count, lastSpan.count) >= 5 ? 0.9 : 0.7;
  const direction = down ? 'down' : 'up';
  return [
    {
      kind: 'revenue_pace',
      agent: 'business',
      key: `revenue_pace:${input.today.slice(0, 7)}`,
      priority: down ? (change <= -THRESHOLDS.revenueSharpDrop ? 'high' : 'medium') : 'low',
      tone: down ? 'risk' : 'positive',
      confidence,
      title: `Sales are ${direction} ${pct(change)}% on the same days last month`,
      whyItMatters: down
        ? `${business.name} has won ${money(thisSpan.value, business.currency)} so far this month, against ${money(lastSpan.value, business.currency)} in the same days of last month. If this pace holds, the month will close well below last month.`
        : `${business.name} has won ${money(thisSpan.value, business.currency)} so far this month, against ${money(lastSpan.value, business.currency)} in the same days of last month. Worth knowing what is working, so it can be repeated.`,
      evidence,
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/dashboard',
      discussPrompt: `Sales at ${business.name} are ${direction} ${pct(change)}% compared with the same days last month (${money(thisSpan.value, business.currency)} against ${money(
        lastSpan.value,
        business.currency,
      )}). Investigate why: which deals, customers or salespeople explain the difference, and what should we do next?`,
      suggestedActions: [],
      metrics: { thisValue: thisSpan.value, lastValue: lastSpan.value, change: round1(change * 100) },
      fingerprint: `${direction}:${Math.round(change * 10)}`,
    },
  ];
}

// ---- deals --------------------------------------------------------------------------------

export interface OpenDeal {
  id: string;
  name: string;
  value: number;
  lastTouch?: Date;
  expectedClosingDate?: string;
}

/** High-value open deals that went quiet, and open deals past their closing date. */
export function detectDealRisks(business: BusinessRef, deals: OpenDeal[], today: string, now: Date): InsightDraft[] {
  const out: InsightDraft[] = [];
  const valued = deals.filter((d) => d.value > 0);
  const pipeline = valued.reduce((s, d) => s + d.value, 0);
  const threshold = valued.length >= 4 ? percentile(valued.map((d) => d.value), 0.75) : Math.min(...valued.map((d) => d.value), Infinity);
  const stalled = valued
    .filter((d) => d.value >= threshold && daysSince(d.lastTouch, now) >= THRESHOLDS.stalledDays)
    .sort((a, b) => b.value - a.value);

  if (stalled.length > 0) {
    const total = stalled.reduce((s, d) => s + d.value, 0);
    const top = stalled.slice(0, THRESHOLDS.evidenceRows);
    out.push({
      kind: 'stalled_deals',
      agent: 'sales',
      key: `stalled_deals:${business.id}`,
      priority: stalled.length >= 3 || (pipeline > 0 && total / pipeline >= 0.25) ? 'high' : 'medium',
      tone: 'risk',
      confidence: 0.75,
      title: `${plural(stalled.length, 'high-value deal')} worth ${money(total, business.currency)} ${stalled.length === 1 ? 'has' : 'have'} had no update for ${THRESHOLDS.stalledDays}+ days`,
      whyItMatters: `${stalled.length === 1 ? 'It is' : 'They are'} among the biggest open deals (${money(threshold, business.currency)} or more), and nothing has changed on ${
        stalled.length === 1 ? 'it' : 'them'
      } in the CRM for at least two weeks. A deal this quiet can slip or be lost without anyone deciding it.`,
      evidence: top.map((d) => {
        const quiet = daysSince(d.lastTouch, now);
        return {
          label: d.name,
          value: `${money(d.value, business.currency)} · ${quiet === Infinity ? 'never updated' : `no change for ${quiet} days`}${d.expectedClosingDate ? ` · closes ${dayLabel(d.expectedClosingDate, business.timeZone)}` : ''}`,
          source: 'deals',
          ref: d.id,
        };
      }),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/dashboard',
      discussPrompt: `These high-value deals at ${business.name} have had no update for ${THRESHOLDS.stalledDays}+ days: ${top
        .map((d) => `${d.name} (${money(d.value, business.currency)})`)
        .join(', ')}. What do we know about each, and what follow-up should happen this week?`,
      suggestedActions: top.slice(0, 3).map(
        (d): SuggestedAction => ({ kind: 'deal_follow_up_task', label: `Follow-up task: ${d.name}`, params: { dealId: d.id, title: `Follow up on ${d.name}`, dueDate: tomorrow(now) } }),
      ),
      metrics: { count: stalled.length, value: total, threshold },
      fingerprint: top.map((d) => d.id).sort().join(','),
    });
  }

  const pastDue = valued.filter((d) => !!d.expectedClosingDate && d.expectedClosingDate.slice(0, 10) < today).sort((a, b) => b.value - a.value);
  if (pastDue.length > 0) {
    const total = pastDue.reduce((s, d) => s + d.value, 0);
    const top = pastDue.slice(0, THRESHOLDS.evidenceRows);
    out.push({
      kind: 'past_due_deals',
      agent: 'sales',
      key: `past_due_deals:${business.id}`,
      priority: pastDue.length >= 10 || (pipeline > 0 && total / pipeline >= 0.25) ? 'high' : 'medium',
      tone: 'risk',
      confidence: 0.9,
      title: `${plural(pastDue.length, 'open deal')} worth ${money(total, business.currency)} passed ${pastDue.length === 1 ? 'its' : 'their'} closing date`,
      whyItMatters: `The expected closing date has gone by without the deal being won or lost. Either the customer needs a nudge, or the date is out of date, which also makes the pipeline forecast wrong.`,
      evidence: top.map((d) => ({
        label: d.name,
        value: `${money(d.value, business.currency)} · was due ${dayLabel(d.expectedClosingDate!, business.timeZone)} (${daysSince(new Date(`${d.expectedClosingDate!.slice(0, 10)}T00:00:00.000Z`), now)} days ago)`,
        source: 'deals',
        ref: d.id,
      })),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/dashboard',
      discussPrompt: `${plural(pastDue.length, 'open deal')} at ${business.name} passed the closing date, worth ${money(total, business.currency)}. The biggest: ${top
        .map((d) => d.name)
        .join(', ')}. Which of these are still realistic, and what should we do with the rest?`,
      suggestedActions: top.slice(0, 2).map(
        (d): SuggestedAction => ({
          kind: 'deal_follow_up_task',
          label: `New closing date: ${d.name}`,
          params: { dealId: d.id, title: `Agree a new closing date for ${d.name}, or close it`, dueDate: tomorrow(now) },
        }),
      ),
      metrics: { count: pastDue.length, value: total },
      fingerprint: String(Math.ceil(pastDue.length / 5)),
    });
  }
  return out;
}

// ---- customers ----------------------------------------------------------------------------

export interface PendingQuote {
  id: string;
  dealId?: string;
  label: string;
  customer: string;
  // One customer across quotations: their email, else their company name (lower case).
  identity: string;
  email?: string;
  value: number;
  createdAt: Date;
}

export interface CustomerHistory {
  acceptedCount: number;
  lastAcceptedAt?: Date;
  // Median days between accepted quotations, when there are at least two.
  typicalGapDays?: number;
}

export interface WaitingEmail {
  count: number;
  oldest: Date;
  subject: string;
}

/** Customers who need attention, and the quotations still waiting for a decision. */
export function detectCustomers(
  business: BusinessRef,
  pending: PendingQuote[],
  history: Map<string, CustomerHistory>,
  waitingByEmail: Map<string, WaitingEmail>,
  now: Date,
): InsightDraft[] {
  const out: InsightDraft[] = [];
  const live = pending.filter((q) => {
    const age = daysSince(q.createdAt, now);
    return age >= THRESHOLDS.quoteMinDays && age <= THRESHOLDS.quoteMaxDays;
  });
  if (live.length === 0) return out;

  const byCustomer = new Map<string, PendingQuote[]>();
  for (const q of live) byCustomer.set(q.identity, [...(byCustomer.get(q.identity) ?? []), q]);
  const customerValues = [...byCustomer.values()].map((qs) => qs.reduce((s, q) => s + q.value, 0));
  const bigCustomer = percentile(customerValues, 0.75);

  const candidates = [...byCustomer.entries()]
    .map(([identity, quotes]) => {
      const value = quotes.reduce((s, q) => s + q.value, 0);
      const oldest = quotes.reduce((a, q) => (q.createdAt < a.createdAt ? q : a));
      const email = quotes.find((q) => q.email)?.email;
      const waiting = email ? waitingByEmail.get(email) : undefined;
      const h = history.get(identity);
      const sinceBought = daysSince(h?.lastAcceptedAt, now);
      const dormant =
        !!h && h.acceptedCount >= THRESHOLDS.repeatBuyerQuotes && sinceBought >= THRESHOLDS.dormantDays && (h.typicalGapDays === undefined || sinceBought > h.typicalGapDays * 1.5);
      return { identity, quotes, value, oldest, waiting, history: h, sinceBought, dormant };
    })
    .filter((c) => c.waiting || c.dormant)
    .sort((a, b) => b.value * (1 + Number(!!b.waiting) + Number(b.dormant)) - a.value * (1 + Number(!!a.waiting) + Number(a.dormant)))
    .slice(0, THRESHOLDS.customerInsightsPerBusiness);

  for (const c of candidates) {
    const customer = c.oldest.customer;
    const age = daysSince(c.oldest.createdAt, now);
    const why: string[] = [
      `${c.quotes.length === 1 ? `Quotation ${c.oldest.label}` : `${c.quotes.length} quotations`} (${money(c.value, business.currency)}) ${c.quotes.length === 1 ? 'has' : 'have'} had no decision for ${age} days.`,
    ];
    if (c.dormant && c.history)
      why.push(
        `They bought regularly before: ${plural(c.history.acceptedCount, 'accepted quotation')} in the last year, the last one ${c.sinceBought} days ago${
          c.history.typicalGapDays ? ` (usually every ${c.history.typicalGapDays} days)` : ''
        }.`,
      );
    if (c.waiting) why.push(`Their email “${c.waiting.subject}” has been waiting for our reply since ${dayLabel(c.waiting.oldest, business.timeZone)}.`);
    why.push('A customer who is waiting on us, or drifting away, is easier to win back now than later.');

    const evidence: Evidence[] = c.quotes
      .slice(0, 3)
      .map((q) => ({ label: `Quotation ${q.label}`, value: `${money(q.value, business.currency)} · sent ${dayLabel(q.createdAt, business.timeZone)}, no decision`, source: 'quotes', ref: q.dealId ?? q.id }));
    if (c.dormant && c.history?.lastAcceptedAt)
      evidence.push({ label: 'Last accepted quotation', value: `${dayLabel(c.history.lastAcceptedAt, business.timeZone)} (${c.sinceBought} days ago)`, source: 'quotes' });
    if (c.waiting) evidence.push({ label: 'Email waiting for a reply', value: `“${c.waiting.subject}” since ${dayLabel(c.waiting.oldest, business.timeZone)}`, source: 'emails', link: '/ai-email-inbox' });

    const dealId = c.quotes.find((q) => q.dealId)?.dealId;
    out.push({
      kind: 'customer_at_risk',
      agent: 'customer',
      key: `customer:${c.identity}`,
      priority: (c.waiting && c.dormant) || c.value >= bigCustomer ? 'high' : 'medium',
      tone: 'risk',
      confidence: c.waiting && c.dormant ? 0.8 : 0.7,
      title: `${customer} may need attention`,
      whyItMatters: why.join(' '),
      evidence,
      entity: { type: 'customer', id: c.identity, name: customer },
      link: '/customers',
      discussPrompt: `Review ${customer}: ${why.slice(0, -1).join(' ')} Look at their history and emails, tell me why they may have gone quiet, and prepare a recovery plan with a follow-up email (a draft for me to send, don't send it).`,
      suggestedActions: dealId
        ? [{ kind: 'deal_follow_up_task', label: `Follow-up task: ${customer}`, params: { dealId, title: `Follow up with ${customer} on quotation ${c.oldest.label}`, dueDate: tomorrow(now) } }]
        : [],
      metrics: { value: c.value, quoteAgeDays: age, ...(c.dormant ? { daysSinceLastPurchase: c.sinceBought } : {}) },
      fingerprint: `${Number(!!c.waiting)}${Number(c.dormant)}:${c.quotes.map((q) => q.id).sort().join(',')}`,
    });
  }

  const total = live.reduce((s, q) => s + q.value, 0);
  const oldestFirst = [...live].sort((a, b) => b.value - a.value).slice(0, THRESHOLDS.evidenceRows);
  out.push({
    kind: 'quotes_waiting',
    agent: 'finance',
    key: `quotes_waiting:${business.id}`,
    priority: live.length >= 5 ? 'medium' : 'low',
    tone: 'opportunity',
    confidence: 0.9,
    title: `${plural(live.length, 'quotation')} worth ${money(total, business.currency)} ${live.length === 1 ? 'is' : 'are'} waiting for the customer’s decision`,
    whyItMatters: `Sent between ${THRESHOLDS.quoteMinDays} and ${THRESHOLDS.quoteMaxDays} days ago and not yet accepted or rejected. This is money close to being won; a short follow-up often settles it either way.`,
    evidence: oldestFirst.map((q) => ({
      label: `${q.customer} · ${q.label}`,
      value: `${money(q.value, business.currency)} · sent ${dayLabel(q.createdAt, business.timeZone)}`,
      source: 'quotes',
      ref: q.dealId ?? q.id,
    })),
    entity: { type: 'business', id: business.id, name: business.name },
    link: '/customers',
    discussPrompt: `${plural(live.length, 'quotation')} at ${business.name} worth ${money(total, business.currency)} are waiting for the customer's decision. Which should we chase first, and why?`,
    suggestedActions: [],
    metrics: { count: live.length, value: total },
    fingerprint: String(Math.ceil(live.length / 5)),
  });
  return out;
}

// ---- inbox and connections ----------------------------------------------------------------

export interface WaitingRow {
  id: string;
  subject: string;
  from: string;
  receivedAt: Date;
}

export function detectInbox(
  business: BusinessRef,
  enquiries: { count: number; oldest: Date | null },
  inbox: { waiting: number; overdue: number },
  rows: WaitingRow[],
  now: Date,
): InsightDraft[] {
  const out: InsightDraft[] = [];
  const evidence = (list: WaitingRow[]): Evidence[] =>
    list.slice(0, THRESHOLDS.evidenceRows).map((r) => ({
      label: r.subject || '(no subject)',
      value: `${r.from} · waiting since ${dayLabel(r.receivedAt, business.timeZone)} (${plural(Math.floor((now.getTime() - r.receivedAt.getTime()) / (60 * 60 * 1000)), 'hour')})`,
      source: 'emails',
      ref: r.id,
      link: '/ai-email-inbox',
    }));
  const oldestFirst = [...rows].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());

  if (enquiries.count > 0) {
    const hours = enquiries.oldest ? Math.floor((now.getTime() - enquiries.oldest.getTime()) / (60 * 60 * 1000)) : 0;
    out.push({
      kind: 'enquiries_waiting',
      agent: 'customer',
      key: `enquiries_waiting:${business.id}`,
      priority: hours >= 24 ? 'critical' : 'high',
      tone: 'opportunity',
      confidence: 0.95,
      title: `${enquiries.count === 1 ? 'A new enquiry has' : `${enquiries.count} new enquiries have`} waited over 2 hours for a reply`,
      whyItMatters: `New customers who ask and hear nothing go cold, and may already be talking to someone else.${enquiries.oldest ? ` The oldest has been waiting ${plural(hours, 'hour')}.` : ''}`,
      evidence: evidence(oldestFirst),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/ai-email-inbox',
      discussPrompt: `${plural(enquiries.count, 'new enquiry', 'new enquiries')} at ${business.name} have waited over 2 hours for a reply. Summarise what each customer wants and draft the replies for me to check.`,
      suggestedActions: [],
      metrics: { count: enquiries.count, oldestHours: hours },
      fingerprint: String(Math.ceil(enquiries.count / 3)),
    });
  }
  if (inbox.overdue > 0) {
    out.push({
      kind: 'emails_overdue',
      agent: 'customer',
      key: `emails_overdue:${business.id}`,
      priority: inbox.overdue >= 10 ? 'high' : 'medium',
      tone: 'risk',
      confidence: 0.95,
      title: `${plural(inbox.overdue, 'customer email')} ${inbox.overdue === 1 ? 'has' : 'have'} waited over 24 hours for a reply`,
      whyItMatters: `${plural(inbox.waiting, 'email')} need a reply in all; ${inbox.overdue} of them for more than a day. Each one is a customer waiting on us.`,
      evidence: evidence(oldestFirst.filter((r) => now.getTime() - r.receivedAt.getTime() >= DAY)),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/ai-email-inbox',
      discussPrompt: `${plural(inbox.overdue, 'customer email')} at ${business.name} have waited over 24 hours for a reply. Which are the most important, and what should each reply say?`,
      suggestedActions: [],
      metrics: { waiting: inbox.waiting, overdue: inbox.overdue },
      fingerprint: String(Math.ceil(inbox.overdue / 5)),
    });
  }
  return out;
}

export function detectSync(business: BusinessRef, problems: BusinessHealthItem[]): InsightDraft[] {
  return problems
    .filter((p) => p.status === 'reconnect' || p.status === 'failing' || p.status === 'stale')
    .map((p): InsightDraft => {
      const what = p.kind === 'mailbox' ? `Mailbox ${p.label}` : p.label;
      const since = p.since ?? p.lastOkAt;
      const broken = p.status !== 'stale';
      return {
        kind: 'sync_problem',
        agent: 'orchestrator',
        key: `sync:${p.kind}:${p.label}`,
        priority: broken ? 'critical' : 'medium',
        tone: 'risk',
        confidence: 0.95,
        title:
          p.status === 'reconnect'
            ? `${what} needs connecting again`
            : broken
              ? `${what} ${p.kind === 'mailbox' ? 'isn’t being read' : 'stopped syncing'}`
              : `${what} hasn’t ${p.kind === 'mailbox' ? 'been read' : 'synced'} lately`,
        whyItMatters: `${p.kind === 'mailbox' ? 'New emails' : 'New deals and changes'} from it aren’t reaching HaiVE${
          since ? ` since ${dayLabel(since, business.timeZone)}` : ''
        }, so every figure and alert that depends on it is out of date.${p.reason ? ` Reason given: ${p.reason}` : ''}`,
        evidence: [
          { label: what, value: p.status === 'reconnect' ? 'Needs connecting again' : broken ? 'Failing' : 'Late', source: 'sync' },
          ...(since ? [{ label: broken ? 'Since' : 'Last worked', value: dayLabel(since, business.timeZone), source: 'sync' as const }] : []),
        ],
        entity: { type: 'integration', name: what },
        link: p.kind === 'mailbox' ? '/ai-email-inbox' : '/settings/integrations',
        discussPrompt: `${what} at ${business.name} is ${p.status === 'stale' ? 'late' : 'not working'}. What does that affect, and how do I fix it?`,
        suggestedActions: [],
        fingerprint: p.status,
      };
    });
}

// ---- calls --------------------------------------------------------------------------------

export interface ReviewedCall {
  id: string;
  userId: string;
  userName: string;
  at: Date;
  // Out of 10, as every list shows it.
  score: number;
  verdict?: string;
  headline?: string;
  missed: { kind: string; text: string; quote?: string; at?: number | null }[];
  unhandledObjections: { objection: string; at?: number | null }[];
  missedSignals: { signal: string; at?: number | null }[];
  concerns: { kind: string; text: string }[];
  strengths: string[];
}

function clock(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Short enough for a title (the evidence keeps the whole text). */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function callLink(callId: string, tab: 'ask' | 'coach' = 'ask'): string {
  return `/call-copilot?call=${callId}&tab=${tab}`;
}

/** Reviewed calls that need a manager's eye, and calls worth sharing as examples. */
export function detectCallReviews(business: BusinessRef, calls: ReviewedCall[], now: Date): InsightDraft[] {
  const recent = calls.filter((c) => c.score > 0 && now.getTime() - c.at.getTime() <= THRESHOLDS.callWindowDays * DAY);
  const flagged: InsightDraft[] = [];
  const highlights: InsightDraft[] = [];
  for (const c of recent) {
    const issue =
      (c.concerns[0] ? clip(c.concerns[0].text, 80) : undefined) ??
      (c.unhandledObjections[0] ? `objection not handled: “${clip(c.unhandledObjections[0].objection, 60)}”` : undefined) ??
      (c.missedSignals[0] ? `buying signal missed: “${clip(c.missedSignals[0].signal, 60)}”` : undefined) ??
      (c.score < THRESHOLDS.callLowScore ? 'well below the bar' : undefined);
    const needsReview = c.concerns.length > 0 || c.score < THRESHOLDS.callLowScore || ((c.unhandledObjections.length > 0 || c.missedSignals.length > 0) && c.score < 7);
    const when = dayLabel(c.at, business.timeZone);
    if (needsReview && issue) {
      const evidence: Evidence[] = [
        { label: 'Score', value: `${c.score}/10`, source: 'calls' as const, ref: c.id, link: callLink(c.id, 'coach') },
        ...(c.verdict ? [{ label: 'Verdict', value: c.verdict, source: 'calls' as const, ref: c.id }] : []),
        ...c.unhandledObjections.slice(0, 2).map((o) => ({ label: `Objection not handled${o.at != null ? ` at ${clock(o.at)}` : ''}`, value: o.objection, source: 'calls' as const, ref: c.id, at: o.at })),
        ...c.missedSignals.slice(0, 2).map((s) => ({ label: `Buying signal missed${s.at != null ? ` at ${clock(s.at)}` : ''}`, value: s.signal, source: 'calls' as const, ref: c.id, at: s.at })),
        ...c.missed
          .filter((m) => m.kind !== 'unhandled_objection' && m.kind !== 'missed_buying_signal')
          .slice(0, 2)
          .map((m) => ({ label: `Missed${m.at != null ? ` at ${clock(m.at)}` : ''}`, value: m.quote ? `${m.text} (“${m.quote}”)` : m.text, source: 'calls' as const, ref: c.id, at: m.at })),
      ].slice(0, THRESHOLDS.evidenceRows);
      flagged.push({
        kind: 'call_review',
        agent: 'calls',
        key: `call:${c.id}`,
        priority: c.concerns.length > 0 || c.score < 4 ? 'high' : 'medium',
        tone: 'risk',
        confidence: 0.8,
        title: `${c.userName}’s call on ${when} scored ${c.score}/10: ${issue}`,
        whyItMatters: `${c.headline ? `${c.headline}. ` : ''}The review found something worth going through together while the call is fresh, so the next one goes better.`,
        evidence,
        entity: { type: 'call', id: c.id, name: c.headline || `Call on ${when}` },
        subjectUserId: c.userId,
        link: callLink(c.id),
        discussPrompt: `Why did this call score ${c.score}/10, and what should ${c.userName} have done differently?`,
        suggestedActions: [
          {
            kind: 'give_task',
            label: `Ask ${c.userName} to go through the review`,
            params: { assigneeId: c.userId, title: `Go through Haive’s review of your call on ${when} (${c.score}/10)`, note: issue, dueDate: new Date(now.getTime() + 2 * DAY).toISOString().slice(0, 10) },
          },
        ],
        metrics: { score: c.score },
        fingerprint: String(c.score),
      });
    } else if (c.score >= THRESHOLDS.callHighlightScore && c.strengths.length > 0) {
      highlights.push({
        kind: 'call_highlight',
        agent: 'calls',
        key: `call:${c.id}`,
        priority: 'low',
        tone: 'positive',
        confidence: 0.8,
        title: `${c.userName}’s call on ${when} scored ${c.score}/10: worth sharing`,
        whyItMatters: `What went well: ${c.strengths.slice(0, 2).join('; ')}. A real call like this is a good example for the rest of the team.`,
        evidence: [{ label: 'Score', value: `${c.score}/10`, source: 'calls', ref: c.id, link: callLink(c.id, 'coach') }, ...c.strengths.slice(0, 2).map((s) => ({ label: 'Strength', value: s, source: 'calls' as const, ref: c.id }))],
        entity: { type: 'call', id: c.id, name: c.headline || `Call on ${when}` },
        subjectUserId: c.userId,
        link: callLink(c.id),
        discussPrompt: `What did ${c.userName} do well on this call that the rest of the team could copy?`,
        suggestedActions: [],
        metrics: { score: c.score },
        fingerprint: String(c.score),
      });
    }
  }
  const worstFirst = flagged.sort((a, b) => (a.metrics!.score ?? 0) - (b.metrics!.score ?? 0));
  return [...worstFirst, ...highlights].slice(0, THRESHOLDS.callInsightsPerBusiness);
}

export interface PersonCallScores {
  userId: string;
  userName: string;
  // Out of 10, reviewed calls only.
  recent: number[];
  previous: number[];
}

const average = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** Someone clearly improving or slipping on calls (enough calls in both periods to say so). */
export function detectCallTrends(business: BusinessRef, people: PersonCallScores[]): InsightDraft[] {
  const days = THRESHOLDS.trendPeriodDays;
  return people
    .filter((p) => p.recent.length >= THRESHOLDS.trendMinCalls && p.previous.length >= THRESHOLDS.trendMinCalls)
    .map((p) => ({ p, now: round1(average(p.recent)), before: round1(average(p.previous)) }))
    .filter(({ now, before }) => Math.abs(now - before) >= THRESHOLDS.trendMinChange)
    .map(({ p, now, before }): InsightDraft => {
      const up = now > before;
      return {
        kind: 'call_trend',
        agent: 'employee',
        key: `call_trend:${p.userId}`,
        priority: up ? 'low' : 'medium',
        tone: up ? 'positive' : 'risk',
        confidence: Math.min(p.recent.length, p.previous.length) >= 4 ? 0.85 : 0.7,
        title: `${p.userName}’s call scores are ${up ? 'up' : 'down'} from ${before} to ${now} out of 10`,
        whyItMatters: `Average of ${plural(p.recent.length, 'reviewed call')} in the last ${days} days, against ${plural(p.previous.length, 'call')} in the ${days} days before. ${
          up ? 'Worth recognising, and worth knowing what changed.' : 'Worth a conversation before it becomes a habit.'
        }`,
        evidence: [
          { label: `Last ${days} days`, value: `${now}/10 over ${plural(p.recent.length, 'call')}`, source: 'calls' },
          { label: `${days} days before`, value: `${before}/10 over ${plural(p.previous.length, 'call')}`, source: 'calls' },
        ],
        entity: { type: 'person', id: p.userId, name: p.userName },
        subjectUserId: p.userId,
        link: '/call-copilot?tab=performance',
        discussPrompt: `${p.userName}'s average call score went from ${before} to ${now} out of 10 over the last two periods. What changed in their calls, and what should their coaching focus on?`,
        suggestedActions: [],
        metrics: { before, now },
        fingerprint: up ? 'up' : 'down',
      };
    });
}

// ---- follow-ups ---------------------------------------------------------------------------

export interface OverdueTask {
  id: string;
  title: string;
  dueDate: Date;
  assigneeId: string;
  assigneeName: string;
}

export function detectOverdueFollowUps(business: BusinessRef, tasks: OverdueTask[], now: Date): InsightDraft[] {
  const byPerson = new Map<string, OverdueTask[]>();
  for (const t of tasks) byPerson.set(t.assigneeId, [...(byPerson.get(t.assigneeId) ?? []), t]);
  return [...byPerson.entries()]
    .filter(([, list]) => list.length >= THRESHOLDS.overdueTasks)
    .map(([assigneeId, list]): InsightDraft => {
      const oldest = [...list].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());
      const name = list[0].assigneeName;
      return {
        kind: 'overdue_follow_ups',
        agent: 'employee',
        key: `overdue:${assigneeId}`,
        priority: list.length >= 6 ? 'high' : 'medium',
        tone: 'risk',
        confidence: 0.9,
        title: `${name} has ${plural(list.length, 'overdue follow-up')}`,
        whyItMatters: `Tasks past their due date, the oldest since ${dayLabel(oldest[0].dueDate, business.timeZone)}. Missed follow-ups are where customers fall through the cracks; they may need help or fewer tasks.`,
        evidence: oldest.slice(0, THRESHOLDS.evidenceRows).map((t) => ({
          label: t.title,
          value: `due ${dayLabel(t.dueDate, business.timeZone)} (${daysSince(t.dueDate, now)} days ago)`,
          source: 'tasks',
          ref: t.id,
          link: '/todo-eod',
        })),
        entity: { type: 'person', id: assigneeId, name },
        subjectUserId: assigneeId,
        link: '/todo-eod',
        discussPrompt: `${name} has ${plural(list.length, 'overdue follow-up')}. Which matter most, and how should we get them back on track?`,
        suggestedActions: [],
        metrics: { count: list.length },
        fingerprint: String(Math.ceil(list.length / 3)),
      };
    });
}

// ---- finance: margins and vendor bills ----------------------------------------------------

/**
 * One agreed customer quotation whose vendor costs are all known (Vendor
 * Profitability's countedInTotals row: approved quote, every linked vendor
 * document counted, same currency). Rows with costs still missing never come
 * here: a margin worked out from part of the cost is too high, not low.
 */
export interface QuoteMargin {
  id: string;
  dealId?: string;
  label: string;
  customer: string;
  currency: string;
  quoteAmount: number;
  vendorCost: number;
  profit: number;
  marginPct: number;
}

/** A vendor bill still owed past its due date (finance-calculations effectiveStatus 'overdue'). */
export interface OverdueBill {
  id: string;
  vendor: string;
  invoiceNumber?: string;
  currency: string;
  outstanding: number;
  // "YYYY-MM-DD"; missing when the bill only says "overdue" and has no due date.
  dueDate?: string;
  // Part-paid with no amount recorded: outstanding is the full amount, an upper bound.
  paidAmountUnknown: boolean;
}

export const FINANCE_THRESHOLDS = {
  // Below this margin (%) an agreed quotation is flagged; at a loss it is high priority.
  lowMarginPct: 5,
  // A bill this many days past due makes the finding high priority.
  billLateDays: 30,
} as const;

const amountIn = (value: number, currency: string) => (currency === 'UNKNOWN' ? `${Math.round(value).toLocaleString('en-US')} (no currency)` : money(value, currency));

/** Amounts in several currencies, never added across currencies: "₹12,000 and $300". */
export function amountsByCurrency(items: { currency: string; value: number }[]): string {
  const totals = new Map<string, number>();
  for (const i of items) totals.set(i.currency, (totals.get(i.currency) ?? 0) + i.value);
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([currency, value]) => amountIn(value, currency))
    .join(' and ');
}

/** Days from one "YYYY-MM-DD" to another. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
}

export function detectLowMargins(business: BusinessRef, quotes: QuoteMargin[]): InsightDraft[] {
  const low = quotes.filter((q) => q.quoteAmount > 0 && Number.isFinite(q.marginPct) && q.marginPct < FINANCE_THRESHOLDS.lowMarginPct);
  if (low.length === 0) return [];
  const losses = low.filter((q) => q.profit < 0);
  const worst = [...low].sort((a, b) => a.marginPct - b.marginPct);
  const lossNote = losses.length ? ` (${losses.length} at a loss)` : '';
  return [
    {
      kind: 'low_margin_quotes',
      agent: 'finance',
      key: `low_margin_quotes:${business.id}`,
      priority: losses.length ? 'high' : 'medium',
      tone: 'risk',
      confidence: 0.9,
      title: `${plural(low.length, 'agreed quotation')} ${low.length === 1 ? 'earns' : 'earn'} less than ${FINANCE_THRESHOLDS.lowMarginPct}% after vendor costs${lossNote}`,
      whyItMatters: `Worked out from the customer's agreed quotation and every vendor bill linked to it, as Vendor Profitability shows them; quotations with vendor costs still missing are left out. ${
        losses.length ? `${losses.length === 1 ? 'One costs' : `${losses.length} cost`} more to deliver than the customer pays. ` : ''
      }Check the vendor prices, or the pricing of similar quotations before the next one goes out.`,
      evidence: worst.slice(0, THRESHOLDS.evidenceRows).map((q) => ({
        label: `${q.customer} · ${q.label}`,
        value: `${q.marginPct.toFixed(1)}% margin · quoted ${amountIn(q.quoteAmount, q.currency)}, vendor costs ${amountIn(q.vendorCost, q.currency)}`,
        source: 'finance',
        ref: q.id,
        link: '/dashboard?tab=bi-vendor',
      })),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/dashboard?tab=bi-vendor',
      discussPrompt: `${plural(low.length, 'agreed quotation')} at ${business.name} earn less than ${FINANCE_THRESHOLDS.lowMarginPct}% after vendor costs${lossNote}. Which vendor costs drove this, and what should we change in pricing or vendors?`,
      suggestedActions: [],
      metrics: { count: low.length, lossCount: losses.length, lowestMarginPct: Math.round(worst[0].marginPct * 10) / 10 },
      fingerprint: `${losses.length > 0 ? 'loss' : 'low'}:${low.map((q) => q.id).sort().join(',')}`,
    },
  ];
}

export function detectOverdueBills(business: BusinessRef, bills: OverdueBill[], today: string): InsightDraft[] {
  const owed = bills.filter((b) => b.outstanding > 0);
  if (owed.length === 0) return [];
  const late = (b: OverdueBill) => (b.dueDate ? daysBetween(b.dueDate, today) : undefined);
  const veryLate = owed.filter((b) => (late(b) ?? 0) >= FINANCE_THRESHOLDS.billLateDays);
  const oldestFirst = [...owed].sort((a, b) => (late(b) ?? -1) - (late(a) ?? -1));
  const total = amountsByCurrency(owed.map((b) => ({ currency: b.currency, value: b.outstanding })));
  const unknownPaid = owed.filter((b) => b.paidAmountUnknown).length;
  return [
    {
      kind: 'overdue_bills',
      agent: 'finance',
      key: `overdue_bills:${business.id}`,
      priority: veryLate.length ? 'high' : 'medium',
      tone: 'risk',
      confidence: unknownPaid ? 0.75 : 0.9,
      title: `${plural(owed.length, 'vendor bill')} ${owed.length === 1 ? 'is' : 'are'} overdue: ${total} still to pay`,
      whyItMatters: `Past their due date with money still owed, counted on ${business.name}'s own calendar day (${today}).${
        veryLate.length ? ` ${plural(veryLate.length, 'bill')} ${veryLate.length === 1 ? 'is' : 'are'} more than ${FINANCE_THRESHOLDS.billLateDays} days late.` : ''
      }${unknownPaid ? ` ${plural(unknownPaid, 'bill')} ${unknownPaid === 1 ? 'is' : 'are'} part-paid with no amount recorded, so what is owed may be less.` : ''} Late payments can cost fees and the vendor's goodwill.`,
      evidence: oldestFirst.slice(0, THRESHOLDS.evidenceRows).map((b) => {
        const days = late(b);
        return {
          label: `${b.vendor}${b.invoiceNumber ? ` · ${b.invoiceNumber}` : ''}`,
          value: `${amountIn(b.outstanding, b.currency)} owed · ${b.dueDate ? `due ${dayLabel(b.dueDate, business.timeZone)} (${plural(days ?? 0, 'day')} late)` : 'marked overdue, no due date'}`,
          source: 'finance',
          ref: b.id,
          link: '/finance',
        };
      }),
      entity: { type: 'business', id: business.id, name: business.name },
      link: '/finance',
      discussPrompt: `${plural(owed.length, 'vendor bill')} at ${business.name} are overdue, ${total} still to pay. Which should we pay first, and why?`,
      suggestedActions: [],
      metrics: { count: owed.length, veryLateCount: veryLate.length },
      fingerprint: `${Math.ceil(owed.length / 5)}:${veryLate.length > 0 ? 'late' : 'due'}`,
    },
  ];
}
