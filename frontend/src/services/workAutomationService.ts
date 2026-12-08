import { axiosClient } from '@/api/axiosClient';

export type WorkTaskStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'awaiting_verification';
// Every status is set by the system from the connected platforms; nobody changes it by hand.
export type WorkEffectiveStatus = WorkTaskStatus | 'overdue' | 'unable_to_verify';
export type WorkPriority = 'urgent' | 'high' | 'medium' | 'low';

export interface WorkEvidence {
  type: 'source_status' | 'source_event' | 'manual_verified';
  detail: string;
  at: string;
  verifiedBy?: string;
}

export interface WorkTask {
  id: string;
  assignedTo: string;
  title: string;
  description?: string;
  priority: WorkPriority;
  dueDate?: string;
  status: WorkTaskStatus;
  effectiveStatus: WorkEffectiveStatus;
  sourcePlatform: string;
  sourceType: string;
  sourceRecordId: string;
  sourceUrl?: string;
  sourceStatus?: string;
  assignedDate?: string;
  lastSyncedAt?: string;
  verification?: 'verified' | 'unavailable';
  lastVerifiedAt?: string;
  verificationNote?: string;
  completedAt?: string;
  completionEvidence?: WorkEvidence;
  /** The employee's latest reason for unfinished work (stored separately from the status). */
  reason?: { reason: string; date: string; at: string };
}

export interface WorkDayCounts {
  open: number;
  pending: number;
  inProgress: number;
  overdue: number;
  completed: number;
  blocked: number;
  unableToVerify: number;
  awaitingVerification: number;
}

export interface DaySchedule {
  date: string;
  timezone: string;
  workdayStart: string;
  eodTime: string;
  todoGeneratedAt: string | null;
  /** What generated today's To-Do: the person's own sign-in, or the start-of-day schedule. */
  todoGeneratedBy?: 'login' | 'schedule' | null;
  eodDue: boolean;
  enabled: boolean;
  /** False on the organization's days off: no scheduled To-Do and no EOD report that day. */
  workingDay?: boolean;
}

export interface WorkDay {
  userId: string;
  date: string;
  timezone: string;
  open: WorkTask[];
  overdue: WorkTask[];
  unableToVerify: WorkTask[];
  completed: WorkTask[];
  counts: WorkDayCounts;
  /** Present on the caller's own day. */
  schedule?: DaySchedule;
}

export interface SourceConnection {
  state: 'connected' | 'not_connected' | 'needs_reauth' | 'error';
  detail?: string;
  platforms?: string[];
}

export interface IntegrationStatus {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  connection: SourceConnection;
  lastRun: { status: 'ok' | 'partial' | 'failed'; at: string; trigger: string; error?: string } | null;
  healthy: boolean;
}

export interface IntegrationOverview {
  sources: IntegrationStatus[];
  unsupported: { id: string; label: string; reason: string }[];
}

export interface TaskReason {
  id: string;
  taskId: string;
  userId: string;
  date: string;
  reason: string;
  statusAtSubmission?: string;
  at: string;
}

export interface WorkActivity {
  at: string;
  type: string;
  actor: string;
  taskId: string;
  taskTitle?: string;
  note?: string;
}

export interface TaskSnapshot {
  taskId: string;
  title: string;
  priority: string;
  status: string;
  dueDate?: string;
  sourcePlatform: string;
  sourceType: string;
  sourceUrl?: string;
  evidence?: WorkEvidence;
  assignedDate?: string;
  lastVerifiedAt?: string;
  verificationNote?: string;
}

export interface PlatformSummary {
  platform: string;
  completed: number;
  pending: number;
  overdue: number;
  blocked: number;
  unableToVerify: number;
  activity: number;
  activityLabel?: string;
}

export type EodHeadline = 'worked' | 'no_completed_work' | 'no_assigned_work' | 'sync_unreliable';

export interface EodAssessment {
  headline: EodHeadline;
  assignedWork: boolean;
  completedWork: boolean;
  activityDetected: boolean;
  activitySignals: 'complete' | 'partial';
  syncHealth: 'ok' | 'degraded' | 'unknown';
  syncNotes: string[];
}

export interface EodSections {
  assessment?: EodAssessment;
  completed: TaskSnapshot[];
  pending: TaskSnapshot[];
  overdue: TaskSnapshot[];
  blocked: TaskSnapshot[];
  awaitingVerification: TaskSnapshot[];
  unableToVerify?: TaskSnapshot[];
  platforms?: PlatformSummary[];
  meetings: { source: string; items: { title: string; start: string; end: string; organizer?: string }[] };
  customerFollowUps: { repliesSent: number; completed: TaskSnapshot[]; pending: TaskSnapshot[] };
  crmUpdates: { kind: string; entity: string; customerName?: string; value?: number; currency?: string; at: string }[];
  nextDayPriorities: TaskSnapshot[];
  counts: { completed: number; pending: number; overdue: number; blocked: number; awaitingVerification: number; unableToVerify?: number };
}

export interface EodListItem {
  id: string;
  userId: string;
  employeeName?: string;
  date: string;
  timezone: string;
  status: 'generating' | 'generated' | 'failed';
  generatedAt?: string;
  wasMissed: boolean;
  summarySource?: 'ai' | 'deterministic';
  /** What generated it: the EOD schedule, an admin catch-up, or the employee's sign-in after a missed one. */
  trigger?: 'schedule' | 'manual' | 'login';
  counts?: EodSections['counts'];
}

export interface EodReportDetail extends EodListItem {
  sections?: EodSections;
  summary?: string;
  dataGaps: string[];
  /** The employee's reasons for the report's unfinished work (kept apart from the generated report). */
  reasons?: TaskReason[];
}

/** Today's EOD analysed live from the verified data (not stored or sent; the report itself is generated at the EOD time). */
export interface EodPreview {
  userId: string;
  employeeName: string;
  date: string;
  timezone: string;
  asOf: string;
  sections: EodSections;
  summary: string;
  dataGaps: string[];
  reasons: TaskReason[];
}

export interface MyEod {
  schedule: DaySchedule;
  report: EodReportDetail | null;
  preview?: EodPreview | null;
}

/** What opening Haive did for the person (POST /work-automation/sync/me). */
export interface LoginOutcome {
  date?: string;
  todo: 'disabled' | 'generated' | 'refreshed' | 'recently_synced' | 'already_running';
  eodGenerated: string[];
  eod: 'disabled' | 'checked' | 'recently_checked';
}

export interface EodDeliveryRow {
  role: 'employee' | 'manager';
  recipientEmail?: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';
  channel?: string;
  attempts: number;
  sentAt?: string;
  lastError?: string;
  skippedReason?: string;
  nextAttemptAt?: string;
}

export type ReportState = 'generated' | 'failed' | 'generating' | 'missing' | 'not_due' | 'no_work';

export interface TeamRow {
  userId: string;
  name: string;
  email: string;
  counts: { open: number; overdue: number; completedToday: number; blocked: number; unableToVerify: number; reasons: number; completionPct: number; awaitingVerification: number };
  integrationIssues: string[];
  report: { state: ReportState; reportId?: string; generatedAt?: string; deliveries: { employee?: string; manager?: string } };
}

export interface TeamDashboard {
  date: string;
  timezone: string;
  eodTime: string;
  admin: boolean;
  totals: {
    people: number;
    open: number;
    overdue: number;
    completedToday: number;
    blocked: number;
    unableToVerify: number;
    reasons: number;
    integrationIssues: number;
    reportsGenerated: number;
    reportsMissing: number;
  };
  rows: TeamRow[];
}

export interface AutomationConfig {
  enabled: boolean;
  eodTime: string;
  workdayStart: string;
  timezone: string;
  enabledSources: string[];
  crmProviders: string[];
  staleDealDays: number;
  dealCloseWindowDays: number;
  quoteDueWindowDays: number;
  emailLookbackDays: number;
  syncOnLoginMinIntervalMin: number;
  sendToManager: boolean;
  deliveryChannels: ('gmail' | 'outlook' | 'smtp')[];
  maxDeliveryAttempts: number;
  /** Working days, 0 = Sunday ... 6 = Saturday, in the business timezone. */
  workingDays?: number[];
}

export interface ConfigResponse {
  config: AutomationConfig;
  effectiveTimezone: string;
  sources?: { id: string; label: string; description: string; enabled: boolean }[];
  unsupported?: { id: string; label: string; reason: string }[];
}

export interface SyncRun {
  adapterId: string;
  trigger: string;
  status: 'ok' | 'partial' | 'failed';
  startedAt: string;
  finishedAt: string;
  userId?: string;
  fetched: number;
  created: number;
  updated: number;
  completed: number;
  deactivated: number;
  unresolved: number;
  error?: string;
}

export interface SyncStatus {
  adapters: { id: string; label: string; enabled: boolean; last: SyncRun | null }[];
  unresolvedIdentities: number;
  recent: SyncRun[];
}

export interface IdentityRow {
  id: string;
  platform: string;
  externalUserId: string;
  externalEmail?: string;
  externalName?: string;
  status: 'linked' | 'unresolved' | 'ignored';
  userId?: string;
  userName?: string;
  matchMethod?: string;
  seenCount: number;
  lastSeenAt?: string;
}

export interface HierarchyPerson {
  id: string;
  name: string;
  email: string;
  active: boolean;
  reportingManagerId?: string;
}

const BASE = '/work-automation';
const ADMIN = '/work-automation/admin';

export const workAutomationService = {
  // ---- employee (read-only, plus reasons) ----
  /** Fired automatically when the person opens Haive; the server throttles it. Not a manual refresh. */
  syncMe: async () => (await axiosClient.post<LoginOutcome>(`${BASE}/sync/me`)).data,
  myDay: async (date?: string) => (await axiosClient.get<WorkDay>(`${BASE}/me/today`, { params: { date } })).data,
  myActivity: async (date?: string) => (await axiosClient.get<WorkActivity[]>(`${BASE}/me/activity`, { params: { date } })).data,
  myIntegrations: async () => (await axiosClient.get<IntegrationOverview>(`${BASE}/me/integrations`)).data,
  myEod: async (date?: string) => (await axiosClient.get<MyEod>(`${BASE}/me/eod`, { params: { date } })).data,
  userDay: async (userId: string, date?: string) => (await axiosClient.get<WorkDay>(`${BASE}/users/${userId}/today`, { params: { date } })).data,
  userIntegrations: async (userId: string) => (await axiosClient.get<IntegrationOverview>(`${BASE}/users/${userId}/integrations`)).data,
  /** The only employee write: why a task is unfinished or blocked. Never changes the task. */
  submitReason: async (taskId: string, reason: string) => (await axiosClient.post<TaskReason>(`${BASE}/tasks/${taskId}/reason`, { reason })).data,
  myReports: async (limit = 30) => (await axiosClient.get<EodListItem[]>(`${BASE}/eod/mine`, { params: { limit } })).data,
  teamReports: async (date?: string) => (await axiosClient.get<EodListItem[]>(`${BASE}/eod/team`, { params: { date } })).data,
  report: async (id: string) => (await axiosClient.get<EodReportDetail>(`${BASE}/eod/${id}`)).data,
  deliveries: async (id: string) => (await axiosClient.get<EodDeliveryRow[]>(`${BASE}/eod/${id}/deliveries`)).data,
  team: async (date?: string) => (await axiosClient.get<TeamDashboard>(`${BASE}/team`, { params: { date } })).data,

  // ---- admin ----
  getConfig: async () => (await axiosClient.get<ConfigResponse>(`${ADMIN}/config`)).data,
  updateConfig: async (patch: Partial<AutomationConfig>) => (await axiosClient.put<ConfigResponse>(`${ADMIN}/config`, patch)).data,
  syncStatus: async () => (await axiosClient.get<SyncStatus>(`${ADMIN}/sync-status`)).data,
  runSync: async () => (await axiosClient.post(`${ADMIN}/sync/run`)).data,
  runDailyTodo: async () => (await axiosClient.post<{ state: string; date?: string }>(`${ADMIN}/todo/run`)).data,
  runEod: async () => (await axiosClient.post<{ generated: number; delivered: number; skipped?: string }>(`${ADMIN}/eod/run`)).data,
  resend: async (reportId: string) => (await axiosClient.post<{ reset: number; sent: number }>(`${ADMIN}/eod/${reportId}/resend`)).data,
  identities: async (status?: IdentityRow['status']) => (await axiosClient.get<IdentityRow[]>(`${ADMIN}/identities`, { params: { status } })).data,
  linkIdentity: async (id: string, userId: string) => (await axiosClient.post(`${ADMIN}/identities/${id}/link`, { userId })).data,
  unlinkIdentity: async (id: string) => (await axiosClient.post(`${ADMIN}/identities/${id}/unlink`)).data,
  ignoreIdentity: async (id: string) => (await axiosClient.post(`${ADMIN}/identities/${id}/ignore`)).data,
  hierarchy: async () => (await axiosClient.get<HierarchyPerson[]>(`${ADMIN}/hierarchy`)).data,
  setManager: async (userId: string, managerId: string | null) => (await axiosClient.put(`${ADMIN}/hierarchy/${userId}`, { managerId })).data,
};
