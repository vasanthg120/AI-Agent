// Pure rules for keeping Job board columns in step with the facts other systems hold, so nobody has to set the same
// status twice (customer-automation/job-automation.service.ts applies them). No I/O here.
//
// Three columns have an authoritative source:
// - Active Clients (progress) ← Hoops' own job on the linked transaction (crm_deals.sourceData, written by the CRM sync):
//   completed in Hoops → Done; a job in production → In progress.
// - Overall Status (payment)  ← payments a provider confirmed (Square, Xero, Zoho Books, MYOB), as the shared payment
//   calculation counted them for the job's quotation. CRM-reported "paid" words and hand-recorded payments never move
//   it: a hand-recorded payment or remittance still needs the person to attach proof, as before.
// - Purchasing (purchasing)  ← the job's own purchase orders, so a PO marked received doesn't have to be marked twice.
//
// Edge-triggered: a column is changed only when the source's fact CHANGES (job.automation.<key>.fact remembers the last
// one acted on). A person who changes the column afterwards is never overruled by the same fact again — only a newer
// fact from the source can move it, and then only from a value the rules say is safe to replace.

import type { JobAutomationMemory, JobStatusKey } from '../customer-intelligence/job-statuses';
import type { QuotePaymentSummary } from '../customer-intelligence/quote-payment-status';

type Doc = Record<string, any>;

const isObj = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const asDate = (v: unknown): Date | undefined => {
  const d = v instanceof Date ? v : typeof v === 'string' && v ? new Date(v) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

/** One fact a source states about a job, and the column value it implies (none: the fact is recorded, nothing is set). */
export interface ColumnFact {
  key: JobStatusKey;
  /** Stable description of the fact, compared with the remembered one ("hoops:completed:2373"). */
  fact: string;
  desired?: string;
  /** Values this fact may replace besides "not set" and the value the automation itself wrote last. 'any': all. */
  replaceable: readonly string[] | 'any';
  /** Who states it, for the history line and the chip ("Hoops", "Square", "Purchase orders"). */
  source: string;
  /** The history line when the column is changed. */
  said: string;
  /** A line to log once when the fact is new but the column was left alone (a person's value the rules keep). */
  keptNote?: string;
}

// ---- Hoops: the job on the transaction ----------------------------------------------------------------------------

export type HoopsJobState = 'in_production' | 'completed' | 'voided';

/** What Hoops says about the job(s) of one stored transaction (crm_deals with sourceProvider 'hoops'). Mirrors the
 * python-agent's hoops.transaction_fields: a voided job doesn't count; the transaction voided, or every job voided, is voided. */
export function hoopsJobFact(deal: Doc | null | undefined): { state: HoopsJobState; jobNumbers: string[]; completedAt?: Date } | undefined {
  if (!deal || text(deal.sourceProvider) !== 'hoops') return undefined;
  const d = deal.sourceData;
  if (!isObj(d)) return undefined;
  const all = (Array.isArray(d.jobs) ? d.jobs : []).filter(isObj);
  const live = all.filter((j) => !j.voided);
  const numbersOf = (jobs: Doc[]) => jobs.map((j) => text(j.number)).filter(Boolean);
  if (d.voided === true || (all.length > 0 && live.length === 0)) {
    // Only a transaction that had become a job is a job that was voided; a voided quote never was one.
    const hadJob = all.length > 0 || !!(d.jobNumber || d.jobCreatedAt);
    return hadJob ? { state: 'voided', jobNumbers: numbersOf(all).length ? numbersOf(all) : [text(d.jobNumber)].filter(Boolean) } : undefined;
  }
  const hasJob = all.length > 0 ? live.length > 0 : !!(d.jobNumber || d.jobCreatedAt);
  if (!hasJob) return undefined;
  const jobNumbers = numbersOf(live).length ? numbersOf(live) : [text(d.jobNumber)].filter(Boolean);
  const done = d.completed === true || live.some((j) => j.completed === true);
  if (!done) return { state: 'in_production', jobNumbers };
  const completedAt = asDate(d.completedAt) ?? live.map((j) => asDate(j.completedAt)).find(Boolean);
  return { state: 'completed', jobNumbers, ...(completedAt ? { completedAt } : {}) };
}

export function progressFact(deal: Doc | null | undefined): ColumnFact | undefined {
  const hoops = hoopsJobFact(deal);
  if (!hoops) return undefined;
  const jobs = hoops.jobNumbers.length ? ` #${hoops.jobNumbers.join(', #')}` : '';
  const fact = `hoops:${hoops.state}:${hoops.jobNumbers.join(',')}`;
  if (hoops.state === 'completed')
    return { key: 'progress', fact, desired: 'done', replaceable: 'any', source: 'Hoops', said: `Active Clients set to Done — Hoops job${jobs} completed` };
  if (hoops.state === 'in_production')
    // A weaker signal: it fills an empty column, never replaces what the team chose (Active, Hold, …).
    return { key: 'progress', fact, desired: 'in_progress', replaceable: [], source: 'Hoops', said: `Active Clients set to In progress — Hoops job${jobs} is in production` };
  // Voided in Hoops: voiding here also stops its purchase orders and credits, so a person decides. Logged once.
  return { key: 'progress', fact, replaceable: [], source: 'Hoops', said: '', keptNote: `Hoops reports job${jobs} as voided — review whether to void this job in Haive` };
}

// ---- payments a provider confirmed --------------------------------------------------------------------------------

const PAYMENT_WAITING = ['waiting_payment', 'waiting_remittance', 'tbc_remittance_received', 'partially_paid', 'fifty_percent'] as const;

/** The quotation's money as payment providers alone confirm it (gateway / ledger transactions, counted once, in the quote's
 * currency). Undefined when no provider payment is linked to it: then the column is the team's to set, with proof. */
export function paymentFact(summary: QuotePaymentSummary | undefined): ColumnFact | undefined {
  if (!summary || !(summary.quoteTotal > 0)) return undefined;
  const currency = summary.currency.toUpperCase();
  const gateway = (summary.transactions ?? []).filter((t) => t.kind === 'gateway' && t.counted && t.currency.toUpperCase() === currency);
  if (gateway.length === 0) return undefined;
  const net = Math.round(gateway.reduce((sum, t) => sum + (Number.isFinite(t.net) ? t.net : 0), 0) * 100) / 100;
  const sources = [...new Set(gateway.map((t) => t.source).filter(Boolean))];
  const source = sources.join(' + ') || 'Payment provider';
  const ids = gateway.map((t) => t.id).sort().join(',');
  const money = (n: number) => `${currency} ${n.toFixed(2)}`;
  if (net >= summary.quoteTotal - 0.005)
    return {
      key: 'payment',
      fact: `paid:${net}:${ids}`,
      desired: 'received',
      replaceable: PAYMENT_WAITING,
      source,
      said: `Overall Status set to Payment Received — ${source} confirmed ${money(net)} of ${money(summary.quoteTotal)}`,
      keptNote: `${source} confirmed full payment (${money(net)}); Overall Status left as the team set it`,
    };
  // Money other verified records cover (a verified remittance, a recorded payment): never pulled down to "part paid".
  if (summary.verifiedPaid >= summary.quoteTotal - 0.005) return undefined;
  if (net > 0)
    return {
      key: 'payment',
      fact: `partial:${net}:${ids}`,
      desired: 'partially_paid',
      replaceable: ['waiting_payment'],
      source,
      said: `Overall Status set to Partially Paid — ${source} confirmed ${money(net)} of ${money(summary.quoteTotal)}`,
    };
  return {
    key: 'payment',
    fact: `refunded:${ids}`,
    desired: 'waiting_payment',
    replaceable: [],
    source,
    said: `Overall Status set to Waiting Payment — ${source} shows the payment refunded`,
    keptNote: `${source} shows the payment for this job refunded; Overall Status left as the team set it — review it`,
  };
}

// ---- the job's own purchase orders --------------------------------------------------------------------------------

/** The Purchasing values that only summarize the POs; On Hold, Some Backordered, BYO and Delivery Charges are the team's
 * own judgement and are never replaced. */
const PURCHASING_FROM_POS = ['need_to_order', 'ready_to_order', 'created', 'ordered', 'partially_ordered', 'received', 'partially_received'] as const;

export function purchasingFact(purchaseOrders: unknown): ColumnFact | undefined {
  const pos = (Array.isArray(purchaseOrders) ? purchaseOrders : []).filter(isObj);
  if (pos.length === 0) return undefined;
  const count = (s: string) => pos.filter((p) => text(p.status) === s).length;
  const received = count('received');
  const ordered = count('ordered');
  const desired =
    received === pos.length ? 'received' : received > 0 ? 'partially_received' : ordered === pos.length ? 'ordered' : ordered > 0 ? 'partially_ordered' : 'need_to_order';
  const label: Record<string, string> = {
    received: 'Received',
    partially_received: 'Partially Received',
    ordered: 'Ordered',
    partially_ordered: 'Partially Ordered',
    need_to_order: 'Need to Order',
  };
  return {
    key: 'purchasing',
    fact: `pos:${desired}:${pos.length}:${received}:${ordered}`,
    desired,
    // Nothing ordered yet says no more than "Ready to order" / "Created" already do: it only fills an empty column.
    replaceable: desired === 'need_to_order' ? [] : PURCHASING_FROM_POS,
    source: 'Purchase orders',
    said: `Purchasing set to ${label[desired]} — ${received} of ${pos.length} purchase order${pos.length === 1 ? '' : 's'} received, ${ordered} ordered`,
  };
}

// ---- the decision ---------------------------------------------------------------------------------------------------

export interface ColumnDecision {
  /** The value to write, when the column changes. */
  set?: string;
  /** Remember this fact (so the same fact is never acted on twice). */
  remember: boolean;
  /** A line for the job's history when nothing is set but the fact deserves a note. */
  note?: string;
}

export function decideColumn(fact: ColumnFact, current: string | undefined, memory: Partial<JobAutomationMemory> | undefined): ColumnDecision {
  if (memory?.fact === fact.fact) return { remember: false };
  if (!fact.desired) return { remember: true, ...(fact.keptNote ? { note: fact.keptNote } : {}) };
  if (current === fact.desired) return { remember: true };
  const replaceable = !current || (memory?.applied !== undefined && current === memory.applied) || fact.replaceable === 'any' || fact.replaceable.includes(current);
  if (replaceable) return { set: fact.desired, remember: true };
  return { remember: true, ...(fact.keptNote ? { note: fact.keptNote } : {}) };
}

/** Every fact about one job, from its stored document, its CRM transaction and its quotation's payment summary. */
export function jobFacts(job: Doc, deal: Doc | null | undefined, payment: QuotePaymentSummary | undefined): ColumnFact[] {
  return [progressFact(deal), paymentFact(payment), purchasingFact(job.purchaseOrders)].filter((f): f is ColumnFact => !!f);
}
