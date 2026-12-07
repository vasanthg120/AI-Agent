// Customer Growth — Phase 3 (follow-ups / reorder opportunities) and Phase 4
// (which notifications are due). Pure: the service applies what these decide.
//
// One opportunity per customer per purchase cycle: the cycle is the customer's
// latest order (its id), so the same reorder can never be raised twice (a unique
// index on organizationId + customerId + cycleKey backs this up), and a new
// order closes the cycle — the open opportunity becomes "converted" by it.

import type { GrowthSettings } from './growth-settings';
import { addDays, daysBetween } from './reorder-prediction';

export const OPPORTUNITY_STATUSES = ['not_contacted', 'contacted', 'quotation_sent', 'converted', 'lost', 'closed'] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];
export const OPEN_STATUSES: OpportunityStatus[] = ['not_contacted', 'contacted', 'quotation_sent'];

export const FOLLOW_UP_VIEWS = ['all', 'upcoming', 'due_today', 'overdue', 'not_contacted', 'contacted', 'quotation_sent', 'converted', 'lost'] as const;
export type FollowUpView = (typeof FOLLOW_UP_VIEWS)[number];

export interface OpportunityNote {
  id: string;
  text: string;
  by: string;
  byName: string;
  at: Date;
}

export interface OpportunityDoc {
  _id?: unknown;
  organizationId: string;
  customerId: string;
  cycleKey: string;
  status: OpportunityStatus;
  customerName: string;
  company?: string;
  currency: string;
  lastOrderId?: string;
  lastPurchaseOn?: string;
  lastOrderValue?: number;
  lastOrderMarginPct?: number | null;
  expectedReorderOn: string;
  method: 'predicted' | 'estimated' | 'manual';
  confidence?: string | null;
  assignedUserId?: string;
  assignedName?: string;
  recommendedProducts: { key: string; name: string; quantity: number | null }[];
  estimatedValue: number | null;
  estimatedGrossProfit: number | null;
  nextFollowUpOn?: string;
  notes: OpportunityNote[];
  lostReason?: string;
  quotationId?: string;
  quotationNumber?: string;
  convertedOrderId?: string;
  contactedAt?: Date;
  closedAt?: Date;
  history: { status: OpportunityStatus; at: Date; by: string; note?: string }[];
  createdAt: Date;
  updatedAt: Date;
}

/** The day a follow-up is due: the follow-up date someone set, else the expected reorder date. */
export const dueOn = (o: Pick<OpportunityDoc, 'nextFollowUpOn' | 'expectedReorderOn'>) => o.nextFollowUpOn ?? o.expectedReorderOn;
export const isOpen = (status: OpportunityStatus) => OPEN_STATUSES.includes(status);

/** A Mongo filter for one view (organizationId is added by the caller). Dates are "YYYY-MM-DD" in the organization's zone. */
export function viewFilter(view: FollowUpView, today: string, settings: GrowthSettings): Record<string, unknown> {
  const open = { status: { $in: OPEN_STATUSES } };
  // dueOn() as a query: nextFollowUpOn when set, else expectedReorderOn.
  const due = (cond: unknown) => ({
    $or: [{ nextFollowUpOn: cond }, { nextFollowUpOn: { $in: [null, ''] }, expectedReorderOn: cond }, { nextFollowUpOn: { $exists: false }, expectedReorderOn: cond }],
  });
  switch (view) {
    case 'upcoming':
      return { ...open, ...due({ $gt: today, $lte: addDays(today, settings.upcomingWindowDays) }) };
    case 'due_today':
      return { ...open, ...due(today) };
    case 'overdue':
      return { ...open, ...due({ $lt: today }) };
    case 'not_contacted':
    case 'contacted':
    case 'quotation_sent':
    case 'converted':
    case 'lost':
      return { status: view };
    default:
      return {};
  }
}

// ---- lifecycle ------------------------------------------------------------------------

/** What a person may do to an opportunity, by its current status. */
export const ACTIONS = ['mark_contacted', 'add_note', 'schedule', 'assign', 'quotation_created', 'close', 'mark_lost', 'reopen', 'set_expected'] as const;
export type OpportunityAction = (typeof ACTIONS)[number];

export function canApply(status: OpportunityStatus, action: OpportunityAction): string | null {
  const open = isOpen(status);
  switch (action) {
    case 'add_note':
      return null;
    case 'reopen':
      return status === 'lost' || status === 'closed' ? null : 'Only a lost or closed opportunity can be reopened.';
    case 'mark_contacted':
      return status === 'not_contacted' ? null : status === 'contacted' ? 'Already marked as contacted.' : open ? null : 'This opportunity is no longer open.';
    default:
      return open ? null : 'This opportunity is no longer open.';
  }
}

// ---- automatic updates from the records -------------------------------------------------

export interface CustomerState {
  /** Latest order id and its day, when any. */
  lastOrderId?: string;
  lastOrderOn?: string;
  /** Quotations dated on or after a day: [id, number, day, state]. */
  quotes: { id: string; number?: string; on?: string; state: 'draft' | 'sent' | 'accepted' | 'rejected' }[];
}

/**
 * What the records say has happened to an open opportunity since it was raised:
 *  - a newer order than the one its cycle started from → converted (by that order);
 *  - a quotation raised on or after the day it was raised → quotation sent (still open).
 * Null when nothing changed. Never moves a closed, lost or converted one.
 */
export function automaticTransition(
  opp: Pick<OpportunityDoc, 'status' | 'cycleKey' | 'lastOrderId' | 'createdAt' | 'quotationId'>,
  state: CustomerState,
  dayOf: (d: Date) => string,
): { status: OpportunityStatus; convertedOrderId?: string; quotationId?: string; quotationNumber?: string } | null {
  if (!isOpen(opp.status)) return null;
  if (state.lastOrderId && state.lastOrderId !== opp.lastOrderId && state.lastOrderOn && state.lastOrderOn >= dayOf(opp.createdAt)) {
    return { status: 'converted', convertedOrderId: state.lastOrderId };
  }
  if (opp.status !== 'quotation_sent') {
    const raised = dayOf(opp.createdAt);
    const quote = state.quotes
      .filter((q) => q.on && q.on >= raised && q.state !== 'rejected')
      .sort((a, b) => (b.on ?? '').localeCompare(a.on ?? ''))[0];
    if (quote) return { status: 'quotation_sent', quotationId: quote.id, quotationNumber: quote.number };
  }
  return null;
}

// ---- Phase 4: notifications due today ----------------------------------------------------

export type GrowthEvent =
  | 'reorder_approaching'
  | 'reorder_due_today'
  | 'reorder_overdue'
  | 'high_value_opportunity'
  | 'not_contacted'
  | 'follow_up_approaching'
  | 'quotation_awaiting';

export interface DueNotification {
  event: GrowthEvent;
  /** The same situation always gives the same key: it is sent once per person (a ledger with a unique index). */
  key: string;
  title: string;
  description: string;
  severity: 'info' | 'warning';
}

const money = (value: number | null, currency: string) => (value === null ? '' : ` (${currency} ${Math.round(value).toLocaleString('en-IN')})`);

export function dueNotifications(
  opp: Pick<
    OpportunityDoc,
    'status' | 'customerName' | 'expectedReorderOn' | 'nextFollowUpOn' | 'estimatedValue' | 'currency' | 'quotationId' | 'quotationNumber' | 'contactedAt'
  > & { id: string; quotationOn?: string; quotationState?: string },
  today: string,
  settings: GrowthSettings,
): DueNotification[] {
  if (!isOpen(opp.status)) return [];
  const out: DueNotification[] = [];
  const name = opp.customerName;
  const expected = opp.expectedReorderOn;
  const until = daysBetween(today, expected);
  const bucket = (days: number) => Math.floor(Math.max(0, days) / settings.reminderRepeatDays);

  if (opp.status !== 'quotation_sent') {
    if (until > 0 && until <= settings.upcomingWindowDays)
      out.push({
        event: 'reorder_approaching',
        key: `approaching:${opp.id}:${expected}`,
        title: `Reorder approaching: ${name}`,
        description: `${name} is expected to reorder on ${expected} (in ${until} day${until === 1 ? '' : 's'})${money(opp.estimatedValue, opp.currency)}.`,
        severity: 'info',
      });
    else if (until === 0)
      out.push({
        event: 'reorder_due_today',
        key: `due:${opp.id}:${expected}`,
        title: `Reorder due today: ${name}`,
        description: `${name} is expected to reorder today${money(opp.estimatedValue, opp.currency)}.`,
        severity: 'warning',
      });
    else if (until < 0)
      out.push({
        event: 'reorder_overdue',
        key: `overdue:${opp.id}:${expected}:${bucket(-until)}`,
        title: `Reorder overdue: ${name}`,
        description: `${name} was expected to reorder on ${expected} — ${-until} day${until === -1 ? '' : 's'} ago${money(opp.estimatedValue, opp.currency)}.`,
        severity: 'warning',
      });
  }

  if (settings.highValueOpportunityAmount > 0 && (opp.estimatedValue ?? 0) >= settings.highValueOpportunityAmount)
    out.push({
      event: 'high_value_opportunity',
      key: `high_value:${opp.id}`,
      title: `High-value opportunity: ${name}`,
      description: `A repeat order from ${name} is estimated at${money(opp.estimatedValue, opp.currency)} — expected ${expected}.`,
      severity: 'info',
    });

  if (opp.status === 'not_contacted' && -until >= settings.notContactedAfterDays && until <= 0)
    out.push({
      event: 'not_contacted',
      key: `not_contacted:${opp.id}:${bucket(-until)}`,
      title: `Not contacted yet: ${name}`,
      description: `Nobody has contacted ${name} about their reorder, due ${expected}.`,
      severity: 'warning',
    });

  if (opp.nextFollowUpOn) {
    const left = daysBetween(today, opp.nextFollowUpOn);
    if (left >= 0 && left <= settings.followUpApproachingDays)
      out.push({
        event: 'follow_up_approaching',
        key: `follow_up:${opp.id}:${opp.nextFollowUpOn}`,
        title: left === 0 ? `Follow-up due today: ${name}` : `Follow-up approaching: ${name}`,
        description: `Follow-up with ${name} is scheduled for ${opp.nextFollowUpOn}.`,
        severity: left === 0 ? 'warning' : 'info',
      });
  }

  if (opp.status === 'quotation_sent' && opp.quotationId && opp.quotationState === 'sent' && opp.quotationOn) {
    const waiting = daysBetween(opp.quotationOn, today);
    if (waiting >= settings.quotationAwaitingDays)
      out.push({
        event: 'quotation_awaiting',
        key: `quote_waiting:${opp.id}:${opp.quotationId}:${bucket(waiting - settings.quotationAwaitingDays)}`,
        title: `Quotation awaiting response: ${name}`,
        description: `Quotation ${opp.quotationNumber ?? ''} to ${name} has had no answer for ${waiting} days.`.replace('  ', ' '),
        severity: 'info',
      });
  }
  return out;
}
