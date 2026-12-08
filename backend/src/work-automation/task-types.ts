// Shared vocabulary of the automatic To-Do & EOD system.

export const TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

// Stored lifecycle. Every value is set by the system only: pending / in_progress /
// blocked come from the source platform's own state, completed only from source
// evidence. 'awaiting_verification' is a legacy value of the retired manual flow,
// kept so old rows still load; the next sync moves them back to the source state.
// "Overdue" and "Unable to verify" are not stored: they are derived on read (see
// task-lifecycle.ts effectiveStatus) so they can never go stale.
export const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'blocked', 'awaiting_verification'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type EffectiveTaskStatus = TaskStatus | 'overdue' | 'unable_to_verify';

/** The open states a source platform can report for an item. */
export type SourceWorkState = 'pending' | 'in_progress' | 'blocked';

/** Whether the last synchronization could check this task against its source. */
export const VERIFICATION_STATES = ['verified', 'unavailable'] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

// What proves a task is done. AI inference is deliberately not a type.
//  source_status   – the source platform itself now says it is done/closed
//  source_event    – a recorded fact in the source (a reply sent, a payment recorded)
//  manual_verified – a named person with the right to confirmed it in Haive
export const EVIDENCE_TYPES = ['source_status', 'source_event', 'manual_verified'] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export interface CompletionEvidence {
  type: EvidenceType;
  detail: string;
  at: Date;
  sourceRef?: string;
  verifiedBy?: string;
}

/** One actionable item as a source platform reports it, before it becomes (or updates) a work task. */
export interface SourceTask {
  sourcePlatform: string;
  sourceType: string;
  sourceRecordId: string;
  assignedTo: string;
  title: string;
  description?: string;
  priority: TaskPriority;
  dueDate?: Date;
  sourceStatus?: string;
  /** Adapter-private facts carried with the task (e.g. the last Gmail message id), kept for the next sync. */
  meta?: Record<string, unknown>;
  /** In-app path of the record (e.g. "/ai-email-inbox"); the full URL is built from the app's base URL. */
  sourceUrl?: string;
  sourceUpdatedAt?: Date;
  /** open: still to do. closed: the source says it is finished or no longer needed. */
  state: 'open' | 'closed';
  /** For open work: the state the source itself reports (default pending). Never set by a person in Haive. */
  workState?: SourceWorkState;
  /** Set when the source cannot prove what happened (e.g. a meeting has ended but the calendar does not record attendance). The task then reads "Unable to verify". */
  unverifiable?: string;
  /** Present when state is 'closed'. completed needs evidence; withdrawn (dismissed, reassigned, not needed) never counts as work done. */
  closure?: { kind: 'completed'; evidence: CompletionEvidence } | { kind: 'withdrawn'; reason: string };
}

export interface AutomationConfigValues {
  enabled: boolean;
  /** "HH:mm" wall-clock time in `timezone` at which each employee's EOD report is generated. */
  eodTime: string;
  /** "HH:mm" start of the working day: the daily To-Do is generated from this time on. */
  workdayStart: string;
  /** IANA zone; empty means the organization's own timezone. */
  timezone: string;
  /** Source adapter ids that feed the To-Do list. ['*'] = every registered source (discovered dynamically). */
  enabledSources: string[];
  /** CRM providers (data-source provider ids) whose deals and quotes become tasks. ['*'] = every CRM the organization has connected. */
  crmProviders: string[];
  /** A deal with no activity for this many days becomes a follow-up task. */
  staleDealDays: number;
  /** A deal expected to close within this many days (or already past) becomes a task. */
  dealCloseWindowDays: number;
  /** A quote payment due within this many days (or already late) becomes a task. */
  quoteDueWindowDays: number;
  /** How far back unanswered customer emails are considered. */
  emailLookbackDays: number;
  /** Minimum minutes between two login-triggered syncs of the same employee. */
  syncOnLoginMinIntervalMin: number;
  /** Send the employee's own report to their reporting manager as well. */
  sendToManager: boolean;
  /** Preferred sending channel order; smtp is the configured fallback. */
  deliveryChannels: ('gmail' | 'outlook' | 'smtp')[];
  maxDeliveryAttempts: number;
  /** The organization's working days (0 = Sunday ... 6 = Saturday, in its timezone). No To-Do run, EOD report or missed-report catch-up happens on other days. */
  workingDays: number[];
}

/** Whether a business day (YYYY-MM-DD) is one of the organization's working days. */
export function isWorkingDay(cfg: Pick<AutomationConfigValues, 'workingDays'>, date: string): boolean {
  return cfg.workingDays.includes(new Date(`${date}T12:00:00Z`).getUTCDay());
}

/** Wildcard for enabledSources / crmProviders: everything that is registered or connected. */
export const ALL = '*';

/** Whether a source adapter is switched on for the organization. */
export function sourceEnabled(cfg: Pick<AutomationConfigValues, 'enabledSources'>, adapterId: string): boolean {
  return cfg.enabledSources.includes(ALL) || cfg.enabledSources.includes(adapterId);
}

export const DEFAULT_AUTOMATION_CONFIG: AutomationConfigValues = {
  enabled: true,
  eodTime: '18:00',
  workdayStart: '09:00',
  timezone: '',
  enabledSources: [ALL],
  crmProviders: [ALL],
  staleDealDays: 7,
  dealCloseWindowDays: 7,
  quoteDueWindowDays: 3,
  emailLookbackDays: 7,
  syncOnLoginMinIntervalMin: 15,
  sendToManager: true,
  deliveryChannels: ['gmail', 'outlook', 'smtp'],
  maxDeliveryAttempts: 3,
  // Every day until an admin sets the organization's working week (keeps the behaviour organizations already have).
  workingDays: [0, 1, 2, 3, 4, 5, 6],
};
