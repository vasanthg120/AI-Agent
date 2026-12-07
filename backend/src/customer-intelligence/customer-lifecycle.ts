// Customer lifecycle intelligence: payment progress (paid / outstanding percentages), communication and follow-up
// tracking per thread and per quotation, the follow-up plan, the lifecycle journey and why the health score moved.
//
// Pure: no database, no AI, no sending. Everything here is worked out from records the customer directory already
// gathered (customer-directory.service.ts) and the ONE payment calculation (quote-payment-status.ts) — never a second
// customer engine, never a second payment calculation. Every figure says where it comes from:
//   - 'source'     — a connected system states it (a CRM status, a mailbox's Sent Items, a provider transaction);
//   - 'calculated' — arithmetic on source figures (percentages, balances, overdue days, response times);
//   - 'inferred'   — a link or reading HaiVE made that no system states (a quotation number seen in an email subject).
// A follow-up "due" here is a plan, not a message: nothing in this file sends anything.

import type { QuotePaymentSummary } from './quote-payment-status';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const time = (d?: Date) => d?.getTime() ?? 0;
const daysBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY_MS));

export type Provenance = 'source' | 'calculated' | 'inferred';

// ---- payment progress -----------------------------------------------------------------------------------

export type ProgressStatus = 'nothing_due' | 'unpaid' | 'partially_paid' | 'paid' | 'overpaid';

export interface PaymentProgress {
  /** What is owed in all (the invoice, or the quotation when nothing was invoiced). */
  total: number;
  /** Net money received: settled payments minus refunds — failed or cancelled payments are never in it. */
  paid: number;
  outstanding: number;
  /** Paid beyond the total (0 unless overpaid). */
  overpaidBy: number;
  /** paid / total × 100, one decimal. May pass 100 when overpaid; null when nothing is owed. */
  paidPct: number | null;
  /** outstanding / total × 100, one decimal; null when nothing is owed. */
  outstandingPct: number | null;
  status: ProgressStatus;
}

export const PROGRESS_LABEL: Record<ProgressStatus, string> = {
  nothing_due: 'Nothing due',
  unpaid: 'Unpaid',
  partially_paid: 'Partially Paid',
  paid: 'Paid',
  overpaid: 'Overpaid',
};

/** $100 owed, $30 net received → 30% paid, $70 / 70% outstanding, Partially Paid. */
export function paymentProgress(total: number, paid: number): PaymentProgress {
  const t = round2(Math.max(total, 0));
  const p = round2(Math.max(paid, 0));
  if (t <= 0) return { total: t, paid: p, outstanding: 0, overpaidBy: p, paidPct: null, outstandingPct: null, status: p > 0 ? 'overpaid' : 'nothing_due' };
  const outstanding = round2(Math.max(t - p, 0));
  const status: ProgressStatus = p <= 0 ? 'unpaid' : p > t ? 'overpaid' : p >= t ? 'paid' : 'partially_paid';
  return {
    total: t,
    paid: p,
    outstanding,
    overpaidBy: round2(Math.max(p - t, 0)),
    paidPct: round1((p / t) * 100),
    outstandingPct: round1((outstanding / t) * 100),
    status,
  };
}

export interface PaymentTransactionRow {
  id: string;
  source: string;
  amount: number;
  refunded: number;
  net: number;
  date: Date;
  method?: string;
  reference?: string;
  /** False when the same money was already counted under another record (listed, never added twice). */
  counted: boolean;
  duplicateOf?: string;
  provenance: Provenance;
}

export interface PaymentLedgerRow {
  kind: 'quotation' | 'invoice';
  id: string;
  number?: string;
  date?: Date;
  currency: string;
  progress: PaymentProgress;
  /** verified: provider transactions or itemized records prove it · reported: only a CRM / running total says so. */
  basis: 'verified' | 'reported' | 'mixed' | 'none' | 'recorded';
  dueDate?: Date;
  /** Days past the due date while money is still owed; null when not overdue or no due date is recorded. */
  overdueDays: number | null;
  lastPaymentAt?: Date;
  refunded: number;
  transactions: PaymentTransactionRow[];
  /** The quotation an invoice was raised from (by its number), or the invoice a quotation was billed on. */
  related?: { kind: 'quotation' | 'invoice'; id?: string; number?: string };
  /** The CRM states more than any transaction proves — shown, flagged unverified. */
  unverified: boolean;
}

export interface PaymentIntelligence {
  currency: string;
  /** False when no payment is recorded anywhere for this business: then nothing is said to be unpaid. */
  tracked: boolean;
  /** The customer as a whole — the same billed / paid / outstanding figures as the rest of the Customers page. */
  totals: PaymentProgress & { overdue: number; label: string };
  quotations: PaymentLedgerRow[];
  invoices: PaymentLedgerRow[];
  /** The largest overdue duration across their invoices, for the risk indicators. */
  maxOverdueDays: number | null;
}

export interface PaymentIntelligenceInput {
  now: Date;
  currency: string;
  payment: { status: string; label: string; billed: number; paid: number | null; outstanding: number | null; overdueAmount: number };
  quotations: { id: string; number?: string; date?: Date; amount: number; state: string }[];
  invoices: { id: string; number?: string; date?: Date; amount: number; paid: number | null; outstanding: number | null; dueDate?: Date; overdue: boolean; quotationNumber?: string }[];
  quotePayments: Record<string, QuotePaymentSummary>;
}

export function paymentIntelligence(input: PaymentIntelligenceInput): PaymentIntelligence {
  const { now } = input;
  const tracked = input.payment.status !== 'not_recorded';
  const invoiceByQuoteNumber = new Map(input.invoices.filter((i) => i.quotationNumber).map((i) => [i.quotationNumber!, i]));
  const overdueDaysOf = (dueDate: Date | undefined, outstanding: number) =>
    dueDate && outstanding > 0 && dueDate.getTime() < now.getTime() ? Math.max(1, daysBetween(dueDate, now)) : null;

  const quotations: PaymentLedgerRow[] = [];
  for (const q of input.quotations) {
    const summary = input.quotePayments[q.id];
    // A receivable only once accepted, or once money has come in against it: an open quotation is owed nothing yet.
    if (!summary || (q.state !== 'accepted' && summary.paidAmount <= 0)) continue;
    const progress = paymentProgress(summary.quoteTotal, summary.paidAmount);
    const invoice = q.number ? invoiceByQuoteNumber.get(q.number) : undefined;
    quotations.push({
      kind: 'quotation',
      id: q.id,
      number: q.number,
      date: q.date,
      currency: summary.currency,
      progress,
      basis: summary.basis,
      dueDate: invoice?.dueDate,
      overdueDays: overdueDaysOf(invoice?.dueDate, progress.outstanding),
      lastPaymentAt: summary.paymentDate,
      refunded: summary.refundedAmount,
      transactions: summary.transactions.map((t) => ({
        id: t.id,
        source: t.source,
        amount: t.amount,
        refunded: t.refunded,
        net: t.net,
        date: t.date,
        ...(t.method ? { method: t.method } : {}),
        ...(t.reference ? { reference: t.reference } : {}),
        counted: t.counted,
        ...(t.duplicateOf ? { duplicateOf: t.duplicateOf } : {}),
        provenance: 'source' as const,
      })),
      ...(invoice ? { related: { kind: 'invoice' as const, id: invoice.id, number: invoice.number } } : {}),
      unverified: summary.crmUnverified,
    });
  }

  const quoteByNumber = new Map(input.quotations.filter((q) => q.number).map((q) => [q.number!, q]));
  const invoices: PaymentLedgerRow[] = input.invoices.map((i) => {
    // An invoice's paid figure is the profile's own (paidOn in customer-profile.builder.ts); null when payments are unknown.
    const progress = paymentProgress(i.amount, i.paid ?? 0);
    const quote = i.quotationNumber ? quoteByNumber.get(i.quotationNumber) : undefined;
    const summary = quote ? input.quotePayments[quote.id] : undefined;
    return {
      kind: 'invoice',
      id: i.id,
      number: i.number,
      date: i.date,
      currency: summary?.currency ?? input.currency,
      progress: i.paid === null ? { ...progress, paid: 0, paidPct: null, outstandingPct: null, status: progress.total > 0 ? 'unpaid' : 'nothing_due' } : progress,
      basis: i.paid === null ? 'none' : (summary?.basis ?? 'recorded'),
      dueDate: i.dueDate,
      overdueDays: i.paid === null ? null : overdueDaysOf(i.dueDate, progress.outstanding),
      lastPaymentAt: summary?.paymentDate,
      refunded: summary?.refundedAmount ?? 0,
      transactions: [],
      ...(i.quotationNumber ? { related: { kind: 'quotation' as const, id: quote?.id, number: i.quotationNumber } } : {}),
      unverified: !!summary?.crmUnverified,
    };
  });

  const billed = input.payment.billed;
  const totals = paymentProgress(billed, input.payment.paid ?? 0);
  const overdueDays = [...quotations, ...invoices].map((r) => r.overdueDays).filter((d): d is number => d !== null);
  return {
    currency: input.currency,
    tracked,
    totals: {
      ...(tracked ? totals : { ...totals, paid: 0, paidPct: null, outstandingPct: null }),
      overdue: tracked ? input.payment.overdueAmount : 0,
      label: input.payment.label,
    },
    quotations,
    invoices,
    maxOverdueDays: tracked && overdueDays.length ? Math.max(...overdueDays) : null,
  };
}

// ---- communication & follow-ups ----------------------------------------------------------------------

export interface CommEmail {
  id: string;
  direction: 'received' | 'sent';
  at: Date;
  subject: string;
  conversationId?: string;
  needsReply?: boolean;
}

export interface ThreadStats {
  key: string;
  subject: string;
  /** conversation: the mailbox's own thread id · subject: grouped by subject (no thread id recorded). */
  basis: 'conversation' | 'subject';
  sent: number;
  received: number;
  /** Our emails sent after an earlier one of ours that they had not answered yet. */
  followUpsSent: number;
  customerReplies: number;
  /** Our emails still waiting for their answer at the end of the thread (0 when they wrote last). */
  awaitingReplyTo: number;
  awaitingSince?: Date;
  lastOutgoingAt?: Date;
  lastIncomingAt?: Date;
  /** They answered after this many follow-ups, on their latest answer (0: after our first email). */
  repliedAfterFollowUps: number | null;
  /** They wrote last and nobody answered yet. */
  oursToAnswer: boolean;
}

export interface QuotationCommunication {
  quotationId: string;
  number: string;
  /** How the emails were tied to the quotation — always shown: the CRM does not record it. */
  link: 'quotation number in subject';
  initialEmails: number;
  followUpsSent: number;
  customerReplies: number;
  repliedAfterFollowUps: number | null;
  lastOutgoingAt?: Date;
  lastReplyAt?: Date;
  status: 'customer_responded' | 'awaiting_customer' | 'awaiting_us' | 'no_linked_email';
  history: { id: string; direction: 'received' | 'sent'; at: Date; subject: string; role: 'initial' | 'follow_up' | 'reply' | 'customer_reply' | 'customer_email' }[];
}

export interface CommunicationIntelligence {
  /** Totals from the mailbox counts (every email, not only the ones listed). */
  received: number;
  sent: number;
  /** Over the emails analysed below (the latest ones). */
  analysedEmails: number;
  threads: number;
  followUpsSent: number;
  customerReplies: number;
  /** Customer emails nobody answered yet. */
  pendingOurReplies: number;
  /** Threads where we wrote last and they have not answered. */
  awaitingCustomer: number;
  /** Our follow-ups still unanswered at the end of those threads. */
  unansweredFollowUps: number;
  avgCustomerResponseHours: number | null;
  lastIncomingAt?: Date;
  lastOutgoingAt?: Date;
  lastCustomerResponseAt?: Date;
  daysSinceLastResponse: number | null;
  /** Of the threads we followed up on, the share the customer answered after a follow-up (0–100). */
  followUpConversionPct: number | null;
  /** Mailbox sync records what was sent; whether it was delivered or opened is not reported by the provider. */
  delivery: { tracked: false; note: string };
  threadList: ThreadStats[];
  quotations: QuotationCommunication[];
}

const SUBJECT_PREFIX = /^\s*((re|fw|fwd|aw|wg|sv|vs)\s*(\[\d+\])?\s*:\s*)+/i;
export const threadSubject = (subject: string) => subject.replace(SUBJECT_PREFIX, '').trim().toLowerCase();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The quotation's number as a whole word in a subject ("Quote Q-1001", "#1001"), never inside a longer number. */
const mentions = (subject: string, number: string) => new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(number)}($|[^A-Za-z0-9])`, 'i').test(subject);

type Role = QuotationCommunication['history'][number]['role'];

/** Walks one thread oldest first: who wrote, who answered, how many times we chased. */
function walkThread(emails: CommEmail[]) {
  let run = 0; // our emails since their last one
  let runStart: Date | undefined;
  let followUps = 0;
  let replies = 0;
  let repliedAfter: number | null = null;
  const responseHours: number[] = [];
  const roles: Role[] = [];
  let lastWasTheirs = false;
  for (const e of emails) {
    if (e.direction === 'sent') {
      if (run > 0) {
        followUps += 1;
        roles.push('follow_up');
      } else roles.push(lastWasTheirs ? 'reply' : 'initial');
      if (run === 0) runStart = e.at;
      run += 1;
      lastWasTheirs = false;
    } else {
      if (run > 0 && runStart) {
        replies += 1;
        repliedAfter = run - 1;
        responseHours.push((e.at.getTime() - runStart.getTime()) / HOUR_MS);
        roles.push('customer_reply');
      } else roles.push('customer_email');
      run = 0;
      runStart = undefined;
      lastWasTheirs = true;
    }
  }
  return { followUps, replies, repliedAfter, responseHours, roles, awaiting: run, awaitingSince: runStart, lastWasTheirs };
}

export function communicationIntelligence(input: {
  now: Date;
  totals: { received: number; sent: number };
  emails: CommEmail[];
  quotations: { id: string; number?: string }[];
}): CommunicationIntelligence {
  const { now } = input;
  const emails = [...input.emails].sort((a, b) => a.at.getTime() - b.at.getTime());
  const groups = new Map<string, { basis: ThreadStats['basis']; subject: string; emails: CommEmail[] }>();
  for (const e of emails) {
    const key = e.conversationId ? `c:${e.conversationId}` : `s:${threadSubject(e.subject)}`;
    const group = groups.get(key) ?? { basis: e.conversationId ? ('conversation' as const) : ('subject' as const), subject: e.subject.replace(SUBJECT_PREFIX, '').trim(), emails: [] };
    group.emails.push(e);
    groups.set(key, group);
  }
  const responseHours: number[] = [];
  const threadList: ThreadStats[] = [];
  for (const [key, g] of groups) {
    const w = walkThread(g.emails);
    responseHours.push(...w.responseHours);
    const sent = g.emails.filter((e) => e.direction === 'sent');
    const received = g.emails.filter((e) => e.direction === 'received');
    threadList.push({
      key,
      subject: g.subject || '(no subject)',
      basis: g.basis,
      sent: sent.length,
      received: received.length,
      followUpsSent: w.followUps,
      customerReplies: w.replies,
      awaitingReplyTo: w.awaiting,
      ...(w.awaitingSince ? { awaitingSince: w.awaitingSince } : {}),
      ...(sent.length ? { lastOutgoingAt: sent[sent.length - 1].at } : {}),
      ...(received.length ? { lastIncomingAt: received[received.length - 1].at } : {}),
      repliedAfterFollowUps: w.repliedAfter,
      oursToAnswer: w.lastWasTheirs && received.some((e) => e.needsReply),
    });
  }
  threadList.sort((a, b) => Math.max(time(b.lastIncomingAt), time(b.lastOutgoingAt)) - Math.max(time(a.lastIncomingAt), time(a.lastOutgoingAt)));

  // Per quotation: the emails whose subject names its number, and every email of those threads.
  const quotations: QuotationCommunication[] = [];
  for (const q of input.quotations) {
    const number = (q.number ?? '').trim();
    if (number.length < 3) continue;
    const threadKeys = new Set([...groups].filter(([, g]) => g.emails.some((e) => mentions(e.subject, number))).map(([k]) => k));
    const linked = emails.filter((e) => threadKeys.has(e.conversationId ? `c:${e.conversationId}` : `s:${threadSubject(e.subject)}`));
    if (linked.length === 0) {
      quotations.push({ quotationId: q.id, number, link: 'quotation number in subject', initialEmails: 0, followUpsSent: 0, customerReplies: 0, repliedAfterFollowUps: null, status: 'no_linked_email', history: [] });
      continue;
    }
    const w = walkThread(linked);
    const sent = linked.filter((e) => e.direction === 'sent');
    const replies = linked.filter((_, i) => w.roles[i] === 'customer_reply');
    quotations.push({
      quotationId: q.id,
      number,
      link: 'quotation number in subject',
      initialEmails: w.roles.filter((r) => r === 'initial').length,
      followUpsSent: w.followUps,
      customerReplies: w.replies,
      repliedAfterFollowUps: w.repliedAfter,
      ...(sent.length ? { lastOutgoingAt: sent[sent.length - 1].at } : {}),
      ...(replies.length ? { lastReplyAt: replies[replies.length - 1].at } : {}),
      status: w.awaiting > 0 ? 'awaiting_customer' : w.lastWasTheirs && linked.some((e) => e.direction === 'received' && e.needsReply) ? 'awaiting_us' : 'customer_responded',
      history: linked.slice(-20).map((e) => ({ id: e.id, direction: e.direction, at: e.at, subject: e.subject, role: w.roles[linked.indexOf(e)] })),
    });
  }

  const received = emails.filter((e) => e.direction === 'received');
  const sent = emails.filter((e) => e.direction === 'sent');
  const lastIncomingAt = received.length ? received[received.length - 1].at : undefined;
  const followedUp = threadList.filter((t) => t.followUpsSent > 0);
  const answeredAfterFollowUp = followedUp.filter((t) => (t.repliedAfterFollowUps ?? 0) > 0);
  return {
    received: input.totals.received,
    sent: input.totals.sent,
    analysedEmails: emails.length,
    threads: threadList.length,
    followUpsSent: threadList.reduce((s, t) => s + t.followUpsSent, 0),
    customerReplies: threadList.reduce((s, t) => s + t.customerReplies, 0),
    pendingOurReplies: received.filter((e) => e.needsReply).length,
    awaitingCustomer: threadList.filter((t) => t.awaitingReplyTo > 0).length,
    unansweredFollowUps: threadList.reduce((s, t) => s + Math.max(t.awaitingReplyTo - 1, 0), 0),
    avgCustomerResponseHours: responseHours.length ? round1(responseHours.reduce((a, b) => a + b, 0) / responseHours.length) : null,
    ...(lastIncomingAt ? { lastIncomingAt, lastCustomerResponseAt: lastIncomingAt } : {}),
    ...(sent.length ? { lastOutgoingAt: sent[sent.length - 1].at } : {}),
    daysSinceLastResponse: lastIncomingAt ? daysBetween(lastIncomingAt, now) : null,
    followUpConversionPct: followedUp.length ? Math.round((answeredAfterFollowUp.length / followedUp.length) * 100) : null,
    delivery: { tracked: false, note: 'Sent means the email is in the mailbox’s Sent Items. Delivery and opens are not reported by the mailbox sync.' },
    threadList: threadList.slice(0, 30),
    quotations,
  };
}

// ---- the follow-up plan --------------------------------------------------------------------------------

export interface FollowUpPolicy {
  /** Days to wait for an answer before the next follow-up is due. */
  followUpAfterDays: number;
  /** Follow-ups on one quotation before the plan stops suggesting more. */
  maxFollowUps: number;
  /** Days between payment reminders on an overdue balance. */
  paymentReminderEveryDays: number;
  maxPaymentReminders: number;
}

export interface PlannedFollowUp {
  key: string;
  kind: 'quotation' | 'payment';
  refId: string;
  label: string;
  /** due: its day has come · scheduled: later · suppressed: no longer needed · limit_reached: chased the most the policy allows. */
  status: 'due' | 'scheduled' | 'suppressed' | 'limit_reached';
  dueAt?: Date;
  /** Follow-ups / reminders already sent (from real sent emails). */
  attempts: number;
  maxAttempts: number;
  reason: string;
  provenance: Provenance;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * When the next follow-up on each open quotation and overdue balance is due, from the emails really sent — never
 * from scheduled tasks. Stops by itself when the customer answers, the quotation is decided or the balance is paid.
 * A plan only: sending stays with a person (or an explicitly enabled, approved automation elsewhere).
 */
export function followUpPlan(input: {
  now: Date;
  policy: FollowUpPolicy;
  quotations: { id: string; number?: string; date?: Date; state: string; amount: number }[];
  communication: CommunicationIntelligence;
  payments: PaymentIntelligence;
  emails: CommEmail[];
}): PlannedFollowUp[] {
  const { now, policy } = input;
  const plan: PlannedFollowUp[] = [];
  const commByQuote = new Map(input.communication.quotations.map((c) => [c.quotationId, c]));
  const statusOf = (dueAt: Date) => (dueAt.getTime() <= now.getTime() ? 'due' : 'scheduled') as 'due' | 'scheduled';

  for (const q of input.quotations) {
    const comm = commByQuote.get(q.id);
    const label = `Quotation ${q.number ?? ''}`.trim();
    if (q.state !== 'sent') {
      // Decided or still a draft: only said when emails were chasing it, so the stop is visible.
      if (comm && comm.status !== 'no_linked_email' && ['accepted', 'rejected', 'expired'].includes(q.state))
        plan.push({ key: `quote:${q.id}`, kind: 'quotation', refId: q.id, label, status: 'suppressed', attempts: comm.followUpsSent, maxAttempts: policy.maxFollowUps, reason: `No more follow-ups: the quotation is ${q.state}.`, provenance: 'source' });
      continue;
    }
    if (comm?.status === 'customer_responded' || comm?.status === 'awaiting_us') {
      plan.push({
        key: `quote:${q.id}`,
        kind: 'quotation',
        refId: q.id,
        label,
        status: 'suppressed',
        attempts: comm.followUpsSent,
        maxAttempts: policy.maxFollowUps,
        reason: comm.status === 'awaiting_us' ? 'They wrote last — answer them rather than chase.' : `They replied${comm.lastReplyAt ? ` on ${isoDay(comm.lastReplyAt)}` : ''}; no follow-up needed until the next email of ours.`,
        provenance: 'calculated',
      });
      continue;
    }
    const attempts = comm?.followUpsSent ?? 0;
    const from = comm?.lastOutgoingAt ?? q.date;
    if (!from) continue;
    if (attempts >= policy.maxFollowUps) {
      plan.push({ key: `quote:${q.id}`, kind: 'quotation', refId: q.id, label, status: 'limit_reached', attempts, maxAttempts: policy.maxFollowUps, reason: `${attempts} follow-ups sent without an answer — the most the policy allows. Try a call instead.`, provenance: 'calculated' });
      continue;
    }
    const dueAt = new Date(from.getTime() + policy.followUpAfterDays * DAY_MS);
    plan.push({
      key: `quote:${q.id}`,
      kind: 'quotation',
      refId: q.id,
      label,
      status: statusOf(dueAt),
      dueAt,
      attempts,
      maxAttempts: policy.maxFollowUps,
      reason: comm?.lastOutgoingAt
        ? `Last emailed ${isoDay(comm.lastOutgoingAt)} with no answer; follow up ${policy.followUpAfterDays} days later.`
        : `Sent ${isoDay(from)}; no email about it found in the mailbox yet.`,
      provenance: comm?.lastOutgoingAt ? 'calculated' : 'inferred',
    });
  }

  const sent = input.emails.filter((e) => e.direction === 'sent');
  for (const row of input.payments.invoices) {
    if (!input.payments.tracked || !row.number || row.progress.total <= 0) continue;
    const label = `Invoice ${row.number}`;
    if (row.progress.outstanding <= 0) continue; // paid: nothing to remind about — the plan simply has no entry.
    if (!row.dueDate) continue;
    // Reminders already sent: our emails naming the invoice after it fell due.
    const reminders = sent.filter((e) => mentions(e.subject, row.number!) && e.at.getTime() >= row.dueDate!.getTime());
    const attempts = reminders.length;
    if (attempts >= policy.maxPaymentReminders) {
      plan.push({ key: `payment:${row.id}`, kind: 'payment', refId: row.id, label, status: 'limit_reached', attempts, maxAttempts: policy.maxPaymentReminders, reason: `${attempts} reminders sent and ${row.progress.outstanding} still owed — escalate with a call.`, provenance: 'calculated' });
      continue;
    }
    const last = reminders[reminders.length - 1]?.at;
    const dueAt = last ? new Date(last.getTime() + policy.paymentReminderEveryDays * DAY_MS) : row.dueDate;
    plan.push({
      key: `payment:${row.id}`,
      kind: 'payment',
      refId: row.id,
      label,
      status: statusOf(dueAt),
      dueAt,
      attempts,
      maxAttempts: policy.maxPaymentReminders,
      reason:
        row.progress.status === 'partially_paid'
          ? `${row.progress.paidPct}% paid, ${row.progress.outstanding} (${row.progress.outstandingPct}%) still owed${row.overdueDays ? `, ${row.overdueDays} days overdue` : ''}.`
          : `${row.progress.outstanding} owed${row.overdueDays ? `, ${row.overdueDays} days overdue` : `, due ${isoDay(row.dueDate)}`}.`,
      provenance: 'calculated',
    });
  }
  const rank = { due: 0, scheduled: 1, limit_reached: 2, suppressed: 3 };
  return plan.sort((a, b) => rank[a.status] - rank[b.status] || time(a.dueAt) - time(b.dueAt));
}

// ---- the lifecycle journey ------------------------------------------------------------------------------

export type LifecycleState = 'done' | 'current' | 'waiting' | 'not_reached' | 'skipped' | 'closed';

export interface LifecycleStep {
  key:
    | 'discovered'
    | 'enquiry'
    | 'responded'
    | 'quotation_created'
    | 'quotation_sent'
    | 'customer_replied'
    | 'quotation_decided'
    | 'invoiced'
    | 'payment'
    | 'order_completed'
    | 'repeat';
  label: string;
  state: LifecycleState;
  at?: Date;
  detail: string;
  provenance: Provenance;
}

export interface Lifecycle {
  /** The furthest step reached, as a person says it. */
  stage: string;
  steps: LifecycleStep[];
}

/** Where the customer stands on the journey — not one rigid sequence: a step that does not apply is skipped, not failed. */
export function lifecycle(input: {
  now: Date;
  firstSeenAt?: Date;
  sources: string[];
  inquiry: { count: number; latestAt?: Date; open: boolean; actioned: boolean };
  quotations: { id: string; number?: string; date?: Date; state: string; expiresAt?: Date }[];
  communication: CommunicationIntelligence;
  invoices: { id: string; date?: Date }[];
  payment: PaymentIntelligence;
  orders: { count: number; lastOrderAt?: Date };
  repeatMinOrders: number;
}): Lifecycle {
  const steps: LifecycleStep[] = [];
  const add = (step: LifecycleStep) => steps.push(step);
  const quotes = [...input.quotations].sort((a, b) => time(a.date) - time(b.date));
  const sentQuotes = quotes.filter((q) => q.state !== 'draft');
  const decided = [...quotes].filter((q) => ['accepted', 'rejected', 'expired'].includes(q.state)).sort((a, b) => time(b.date) - time(a.date));

  add({
    key: 'discovered',
    label: 'Customer discovered',
    state: 'done',
    at: input.firstSeenAt,
    detail: input.sources.length ? `From ${input.sources.join(', ')}.` : 'Added in HaiVE.',
    provenance: 'source',
  });
  const hasEnquiry = input.inquiry.count > 0;
  add({
    key: 'enquiry',
    label: 'Enquiry received',
    state: hasEnquiry ? 'done' : 'skipped',
    at: input.inquiry.latestAt,
    detail: hasEnquiry ? `${input.inquiry.count} enquir${input.inquiry.count === 1 ? 'y' : 'ies'} recorded.` : 'No enquiry recorded — they came to us another way.',
    provenance: 'source',
  });
  if (hasEnquiry)
    add({
      key: 'responded',
      label: 'We responded',
      state: input.inquiry.actioned ? 'done' : input.inquiry.open ? 'waiting' : 'not_reached',
      detail: input.inquiry.actioned ? 'Emailed or quoted since their latest enquiry.' : 'Nobody has emailed or quoted since their latest enquiry.',
      provenance: 'calculated',
    });
  add({
    key: 'quotation_created',
    label: 'Quotation created',
    state: quotes.length ? 'done' : 'not_reached',
    at: quotes[0]?.date,
    detail: quotes.length ? `${quotes.length} quotation${quotes.length === 1 ? '' : 's'}.` : 'No quotation yet.',
    provenance: 'source',
  });
  if (quotes.length)
    add({
      key: 'quotation_sent',
      label: 'Quotation sent',
      state: sentQuotes.length ? 'done' : 'waiting',
      at: sentQuotes[sentQuotes.length - 1]?.date,
      detail: sentQuotes.length ? 'Marked sent in the CRM (creating a quotation is not counting as sending it).' : 'Still a draft in the CRM.',
      provenance: 'source',
    });
  const quoteComm = input.communication.quotations.filter((c) => c.status !== 'no_linked_email');
  const replied = quoteComm.filter((c) => c.customerReplies > 0);
  if (sentQuotes.length)
    add({
      key: 'customer_replied',
      label: 'Customer responded',
      state: replied.length ? 'done' : quoteComm.length ? 'waiting' : 'not_reached',
      at: replied.map((c) => c.lastReplyAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0],
      detail: replied.length
        ? `Replied on ${replied.length} quotation thread${replied.length === 1 ? '' : 's'}${replied[0].repliedAfterFollowUps ? ` (after ${replied[0].repliedAfterFollowUps} follow-up${replied[0].repliedAfterFollowUps === 1 ? '' : 's'})` : ''}.`
        : quoteComm.length
          ? 'Emails about the quotation found; no answer yet.'
          : 'No email naming a quotation number found.',
      provenance: 'inferred',
    });
  if (sentQuotes.length) {
    const latest = decided[0];
    add({
      key: 'quotation_decided',
      label: latest ? `Quotation ${latest.state}` : 'Decision',
      state: latest ? (latest.state === 'accepted' ? 'done' : 'closed') : 'waiting',
      at: latest?.state === 'expired' ? latest.expiresAt : latest?.date,
      detail: latest
        ? latest.state === 'expired'
          ? `Quotation ${latest.number ?? ''} ran past its validity date without a decision.`.replace('  ', ' ')
          : `Quotation ${latest.number ?? ''} ${latest.state} in the CRM.`.replace('  ', ' ')
        : 'No quotation accepted, rejected or expired yet.',
      provenance: latest?.state === 'expired' ? 'calculated' : 'source',
    });
  }
  const invoices = [...input.invoices].sort((a, b) => time(a.date) - time(b.date));
  add({
    key: 'invoiced',
    label: 'Invoice generated',
    state: invoices.length ? 'done' : decided[0]?.state === 'accepted' ? 'waiting' : 'not_reached',
    at: invoices[invoices.length - 1]?.date,
    detail: invoices.length ? `${invoices.length} invoice${invoices.length === 1 ? '' : 's'}.` : 'No invoice yet.',
    provenance: 'source',
  });
  const t = input.payment.totals;
  add({
    key: 'payment',
    label: t.status === 'partially_paid' ? 'Partially paid' : t.status === 'paid' || t.status === 'overpaid' ? 'Paid' : 'Payment',
    state: !input.payment.tracked ? 'not_reached' : t.status === 'paid' || t.status === 'overpaid' ? 'done' : t.status === 'partially_paid' ? 'current' : t.total > 0 ? 'waiting' : 'not_reached',
    detail: !input.payment.tracked
      ? 'Payments are not recorded for this business.'
      : t.total > 0
        ? `${t.paidPct ?? 0}% of ${t.total} paid, ${t.outstanding} outstanding${input.payment.maxOverdueDays ? ` (${input.payment.maxOverdueDays} days overdue)` : ''}.`
        : 'Nothing billed yet.',
    provenance: 'calculated',
  });
  add({
    key: 'order_completed',
    label: 'Order completed',
    state: input.orders.count > 0 ? 'done' : 'not_reached',
    at: input.orders.lastOrderAt,
    detail: input.orders.count > 0 ? `${input.orders.count} order${input.orders.count === 1 ? '' : 's'} (an accepted quotation or an invoice).` : 'No order yet.',
    provenance: 'source',
  });
  add({
    key: 'repeat',
    label: 'Repeat customer',
    state: input.orders.count >= input.repeatMinOrders ? 'done' : input.orders.count > 0 ? 'waiting' : 'not_reached',
    detail: `Repeat means at least ${input.repeatMinOrders} orders; ${input.orders.count} so far.`,
    provenance: 'calculated',
  });

  const reached = [...steps].reverse().find((s) => s.state === 'done' || s.state === 'current' || s.state === 'closed');
  return { stage: reached?.label ?? 'Customer discovered', steps };
}

// ---- why the health score moved ---------------------------------------------------------------------------

export interface HealthChange {
  sinceDay: string;
  from: number | null;
  to: number | null;
  changes: { key: string; label: string; from: number | null; to: number | null; reason: string }[];
}

/** The score against the last saved one from an earlier day, part by part, with today's reason for each move. */
export function explainHealthChange(
  previous: { day: string; score: number | null; parts: { key: string; score: number | null }[] } | undefined,
  current: { score: number | null; parts: { key: string; label: string; score: number | null; reason: string }[] },
): HealthChange | null {
  if (!previous) return null;
  const before = new Map(previous.parts.map((p) => [p.key, p.score ?? null]));
  const changes = current.parts
    .filter((p) => before.has(p.key) && before.get(p.key) !== p.score)
    .map((p) => ({ key: p.key, label: p.label, from: before.get(p.key) ?? null, to: p.score, reason: p.reason }));
  if (changes.length === 0 && previous.score === current.score) return null;
  return { sinceDay: previous.day, from: previous.score, to: current.score, changes };
}
