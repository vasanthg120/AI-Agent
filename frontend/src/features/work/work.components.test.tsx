import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeamDashboard, WorkDay, WorkTask } from '@/services/workAutomationService';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/workAutomationService', async (orig) => {
  const actual = await orig<typeof import('@/services/workAutomationService')>();
  return {
    ...actual,
    workAutomationService: {
      syncMe: vi.fn(async () => ({})),
      myDay: vi.fn(),
      myIntegrations: vi.fn(async () => ({ sources: [], unsupported: [] })),
      userIntegrations: vi.fn(async () => ({ sources: [], unsupported: [] })),
      submitReason: vi.fn(),
      myActivity: vi.fn(async () => []),
      myReports: vi.fn(async () => []),
      userDay: vi.fn(),
      team: vi.fn(),
      report: vi.fn(),
      deliveries: vi.fn(async () => []),
    },
  };
});
vi.mock('@/stores/authStore', () => ({ useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u1' } }) }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { workAutomationService as api } from '@/services/workAutomationService';
import { TeamWorkPage } from './TeamWorkPage';
import { WorkTaskRow } from './WorkTaskRow';
import { EodReportView } from './EodReportView';

const task = (over: Partial<WorkTask> = {}): WorkTask => ({
  id: 't1',
  assignedTo: 'u1',
  title: 'Reply to Asha: Quote please',
  priority: 'high',
  status: 'pending',
  effectiveStatus: 'pending',
  sourcePlatform: 'outlook',
  sourceType: 'email_reply_owed',
  sourceRecordId: 'm1',
  sourceUrl: '/ai-email-inbox',
  ...over,
});

const day = (over: Partial<WorkDay> = {}): WorkDay => ({
  userId: 'u1',
  date: '2026-11-24',
  timezone: 'Asia/Kolkata',
  open: [],
  overdue: [],
  unableToVerify: [],
  completed: [],
  counts: { open: 0, pending: 0, inProgress: 0, overdue: 0, completed: 0, blocked: 0, unableToVerify: 0, awaitingVerification: 0 },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('WorkTaskRow', () => {
  it('shows source, status and the evidence that proves completed work, with no buttons', () => {
    renderWithProviders(
      <WorkTaskRow
        task={task({ status: 'completed', effectiveStatus: 'completed', completionEvidence: { type: 'source_event', detail: 'Reply recorded (outlook).', at: '2026-11-24T10:00:00Z' } })}
        viewerId="u1"
      />,
    );
    expect(screen.getByText('Reply to Asha: Quote please')).toBeInTheDocument();
    expect(screen.getByText('Outlook')).toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.getByText(/Recorded in the source: Reply recorded/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open source/i })).toHaveAttribute('href', '/ai-email-inbox');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers the assignee only a reason — never start, complete, edit or delete', () => {
    renderWithProviders(<WorkTaskRow task={task()} viewerId="u1" />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Add reason']);
    for (const name of [/start/i, /complete/i, /done/i, /edit/i, /delete/i, /sync/i, /verif/i]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('saves a reason without changing anything else', async () => {
    vi.mocked(api.submitReason).mockResolvedValue({ id: 'x', taskId: 't1', userId: 'u1', date: '2026-11-24', reason: 'Customer did not answer.', at: '2026-11-24T10:00:00Z' });
    const onSaved = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(<WorkTaskRow task={task({ effectiveStatus: 'overdue' })} viewerId="u1" onReasonSaved={onSaved} />);
    await user.click(screen.getByRole('button', { name: 'Add reason' }));
    const save = await screen.findByRole('button', { name: 'Save reason' });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Reason'), 'Customer did not answer.');
    await user.click(save);
    await waitFor(() => expect(api.submitReason).toHaveBeenCalledWith('t1', 'Customer did not answer.'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('explains why a task cannot be verified', () => {
    renderWithProviders(<WorkTaskRow task={task({ effectiveStatus: 'unable_to_verify', verificationNote: 'Gmail needs to be reconnected.' })} viewerId="u1" />);
    expect(screen.getByText('Unable to verify')).toBeInTheDocument();
    expect(screen.getByTestId('task-unverifiable')).toHaveTextContent('Gmail needs to be reconnected.');
  });

  it('gives a manager looking at someone else’s task no controls at all', () => {
    renderWithProviders(<WorkTaskRow task={task({ assignedTo: 'u9', effectiveStatus: 'blocked' })} viewerId="u1" />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('TeamWorkPage', () => {
  const team: TeamDashboard = {
    date: '2026-11-24',
    timezone: 'Asia/Kolkata',
    eodTime: '18:00',
    admin: false,
    totals: { people: 2, open: 5, overdue: 1, completedToday: 3, blocked: 0, unableToVerify: 1, reasons: 1, integrationIssues: 1, reportsGenerated: 1, reportsMissing: 1 },
    rows: [
      { userId: 'a', name: 'Asha', email: 'asha@x.io', counts: { open: 3, overdue: 1, completedToday: 2, blocked: 0, unableToVerify: 1, reasons: 1, completionPct: 40, awaitingVerification: 0 }, integrationIssues: [], report: { state: 'generated', reportId: 'r1', deliveries: { employee: 'sent', manager: 'sent' } } },
      { userId: 'b', name: 'Ravi', email: 'ravi@x.io', counts: { open: 2, overdue: 0, completedToday: 1, blocked: 0, unableToVerify: 0, reasons: 0, completionPct: 33, awaitingVerification: 0 }, integrationIssues: ['Gmail needs to be reconnected.'], report: { state: 'missing', deliveries: {} } },
    ],
  };

  it('shows each person with their report state, flagging missing ones', async () => {
    vi.mocked(api.team).mockResolvedValue(team);
    renderWithProviders(<TeamWorkPage />);
    const rows = await screen.findAllByTestId('team-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Generated')).toBeInTheDocument();
    expect(within(rows[0]).getByText(/Manager copy: sent/)).toBeInTheDocument();
    expect(within(rows[1]).getByText('Missing')).toBeInTheDocument();
    expect(within(rows[1]).queryByText('View')).not.toBeInTheDocument();
  });

  it('flags integration problems per person', async () => {
    vi.mocked(api.team).mockResolvedValue(team);
    renderWithProviders(<TeamWorkPage />);
    const rows = await screen.findAllByTestId('team-row');
    expect(within(rows[0]).getByText('OK')).toBeInTheDocument();
    expect(within(rows[1]).getByText('1 problem(s)')).toBeInTheDocument();
  });

  it('opens a person read-only: their tasks and reasons, with no way to change or complete them', async () => {
    vi.mocked(api.team).mockResolvedValue(team);
    vi.mocked(api.userDay).mockResolvedValue(
      day({ userId: 'a', open: [task({ id: 'v1', assignedTo: 'a', title: 'Send revised quote', reason: { reason: 'Waiting for pricing approval.', date: '2026-11-24', at: '2026-11-24T10:00:00Z' } })] }),
    );
    const user = userEvent.setup();
    renderWithProviders(<TeamWorkPage />);
    await user.click((await screen.findAllByTestId('team-row'))[0]);
    expect(await screen.findByText('Send revised quote')).toBeInTheDocument();
    expect(screen.getByTestId('task-reason')).toHaveTextContent('Employee’s reason (2026-11-24): Waiting for pricing approval.');
    expect(within(screen.getByTestId('work-task-row')).queryByRole('button')).not.toBeInTheDocument();
    expect(api.userDay).toHaveBeenCalledWith('a', undefined);
  });

  it('explains how to get a team when no one reports to the viewer', async () => {
    vi.mocked(api.team).mockResolvedValue({ ...team, rows: [], totals: { ...team.totals, people: 0 } });
    renderWithProviders(<TeamWorkPage />);
    expect(await screen.findByText('No one reports to you yet')).toBeInTheDocument();
  });
});

describe('EodReportView zero-activity reading', () => {
  const base = { id: 'r1', userId: 'u1', employeeName: 'Idle', date: '2026-11-24', timezone: 'Asia/Kolkata', status: 'generated' as const, wasMissed: false, dataGaps: [], summary: 'x', summarySource: 'deterministic' as const };
  const sections = (headline: string, extra = {}) => ({
    completed: [], pending: [], overdue: [], blocked: [], awaitingVerification: [],
    meetings: { source: 'outlook_calendar', items: [] }, customerFollowUps: { repliesSent: 0, completed: [], pending: [] }, crmUpdates: [], nextDayPriorities: [],
    counts: { completed: 0, pending: 0, overdue: 0, blocked: 0, unableToVerify: 0, awaitingVerification: 0 },
    assessment: { headline, assignedWork: false, completedWork: false, activityDetected: false, activitySignals: 'complete', syncHealth: 'ok', syncNotes: [], ...extra },
  });

  it.each([
    ['no_assigned_work', {}, /No work is assigned to this person/],
    ['sync_unreliable', { syncHealth: 'degraded' }, /cannot show what was assigned or done/],
  ])('says %s plainly', async (headline, extra, text) => {
    vi.mocked(api.report).mockResolvedValue({ ...base, sections: sections(headline, extra) } as never);
    renderWithProviders(<EodReportView reportId="r1" />);
    expect(await screen.findByTestId('assessment')).toHaveTextContent(text);
    expect(screen.getByTestId('assessment')).not.toHaveTextContent(/unproductive|idle|underperform/i);
  });

  it('shows no banner when verified work was done', async () => {
    vi.mocked(api.report).mockResolvedValue({ ...base, sections: sections('worked', { completedWork: true }) } as never);
    renderWithProviders(<EodReportView reportId="r1" />);
    await screen.findByText('Idle');
    expect(screen.queryByTestId('assessment')).not.toBeInTheDocument();
  });
});
