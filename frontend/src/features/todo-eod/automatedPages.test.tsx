import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { MyEod, WorkDay, WorkTask } from '@/services/workAutomationService';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/services/workAutomationService', async (orig) => {
  const actual = await orig<typeof import('@/services/workAutomationService')>();
  return {
    ...actual,
    workAutomationService: {
      myDay: vi.fn(),
      myIntegrations: vi.fn(),
      myEod: vi.fn(),
      myReports: vi.fn(async () => []),
      deliveries: vi.fn(async () => []),
      submitReason: vi.fn(),
    },
  };
});
vi.mock('@/stores/authStore', () => ({ useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u1', role: 'employee' } }) }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { workAutomationService as api } from '@/services/workAutomationService';
import { TodoEodPage } from './TodoEodPage';
import { EodPage } from './EodPage';

const schedule = { date: '2026-11-24', timezone: 'Asia/Kolkata', workdayStart: '09:00', eodTime: '18:00', todoGeneratedAt: '2026-11-24T03:31:00Z', todoGeneratedBy: 'login' as const, eodDue: false, enabled: true };

const task = (over: Partial<WorkTask> = {}): WorkTask => ({
  id: 't1',
  assignedTo: 'u1',
  title: 'Follow up deal: Caps',
  priority: 'high',
  status: 'pending',
  effectiveStatus: 'pending',
  sourcePlatform: 'hoops',
  sourceType: 'deal',
  sourceRecordId: 'd1',
  ...over,
});

const day: WorkDay = {
  userId: 'u1',
  date: '2026-11-24',
  timezone: 'Asia/Kolkata',
  overdue: [task({ id: 'o1', title: 'Collect payment', effectiveStatus: 'overdue' })],
  unableToVerify: [task({ id: 'x1', title: 'Weekly sync', sourcePlatform: 'outlook_calendar', effectiveStatus: 'unable_to_verify', verificationNote: 'Attendance is not recorded.' })],
  open: [task(), task({ id: 'b1', title: 'Blocked item', effectiveStatus: 'blocked', status: 'blocked' })],
  completed: [task({ id: 'c1', title: 'Won deal', status: 'completed', effectiveStatus: 'completed', completionEvidence: { type: 'source_status', detail: 'Deal marked won.', at: '2026-11-24T08:00:00Z' } })],
  counts: { open: 4, pending: 1, inProgress: 0, overdue: 1, completed: 1, blocked: 1, unableToVerify: 1, awaitingVerification: 0 },
  schedule,
};

const MANUAL = [/add task/i, /new task/i, /create/i, /edit/i, /delete/i, /sync/i, /generate/i, /mark/i, /complete/i, /start/i, /verify/i];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.myDay).mockResolvedValue(day);
  vi.mocked(api.myIntegrations).mockResolvedValue({
    sources: [
      { id: 'gmail', label: 'Gmail', description: '', enabled: true, healthy: false, connection: { state: 'needs_reauth', detail: 'Reconnect Gmail.' } },
    ],
    unsupported: [{ id: 'gorilladash', label: 'GorillaDash', reason: 'No task or assignee data.' }],
  } as never);
});

describe('/todo-eod (automatic To-Do)', () => {
  it('groups the automatic tasks by system status and shows integration problems', async () => {
    renderWithProviders(<TodoEodPage />);
    expect(within(await screen.findByTestId('group-overdue')).getByText('Collect payment')).toBeInTheDocument();
    expect(within(screen.getByTestId('group-unverifiable')).getByText('Weekly sync')).toBeInTheDocument();
    expect(within(screen.getByTestId('group-blocked')).getByText('Blocked item')).toBeInTheDocument();
    expect(within(screen.getByTestId('group-completed')).getByText('Deal marked won.', { exact: false })).toBeInTheDocument();
    expect(screen.getByTestId('todo-schedule')).toHaveTextContent('generated automatically when you signed in');
    expect(await screen.findByText(/need attention/)).toBeInTheDocument();
  });

  it('has no manual create, edit, delete, sync, completion or generation controls', async () => {
    renderWithProviders(<TodoEodPage />);
    await screen.findByTestId('group-overdue');
    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(labels).toContain('Add reason');
    for (const l of labels) for (const re of MANUAL) expect(l).not.toMatch(re);
  });
});

describe('/eod (automatic EOD report)', () => {
  it('before EOD time, says when the report will be generated and offers no way to generate it', async () => {
    vi.mocked(api.myEod).mockResolvedValue({ schedule, report: null } as MyEod);
    renderWithProviders(<EodPage />);
    expect(await screen.findByText('Your EOD report will be generated automatically at 18:00')).toBeInTheDocument();
    for (const b of screen.getAllByRole('button')) for (const re of MANUAL) expect(b.textContent ?? '').not.toMatch(re);
  });

  it('on a day off, says no EOD report is generated instead of promising one', async () => {
    vi.mocked(api.myEod).mockResolvedValue({ schedule: { ...schedule, workingDay: false }, report: null } as MyEod);
    renderWithProviders(<EodPage />);
    expect(await screen.findByText('Today is not a working day, so no EOD report is generated')).toBeInTheDocument();
  });

  it('shows the day analysed at sign-in as “so far”, with reasons possible but nothing to generate', async () => {
    const counts = { completed: 1, pending: 1, overdue: 0, blocked: 0, unableToVerify: 0, awaitingVerification: 0 };
    const snap = (id: string, title: string) => ({ taskId: id, title, priority: 'high', sourcePlatform: 'hoops', sourceType: 'deal', status: 'pending' });
    vi.mocked(api.myEod).mockResolvedValue({
      schedule,
      report: null,
      preview: {
        userId: 'u1',
        employeeName: 'Emp',
        date: '2026-11-24',
        timezone: 'Asia/Kolkata',
        asOf: '2026-11-24T05:00:00Z',
        summary: 'So far today.',
        dataGaps: [],
        reasons: [],
        sections: {
          completed: [{ ...snap('c1', 'Won deal'), evidence: { type: 'source_status', detail: 'Deal marked won.', at: '2026-11-24T04:00:00Z' } }],
          pending: [snap('p1', 'Call Caps')],
          overdue: [], blocked: [], unableToVerify: [], awaitingVerification: [],
          meetings: { source: 'not_connected', items: [] }, customerFollowUps: { repliesSent: 0, completed: [], pending: [] }, crmUpdates: [], nextDayPriorities: [],
          counts,
        },
      },
    } as never);
    renderWithProviders(<EodPage />);
    expect(await screen.findByTestId('eod-preview')).toHaveTextContent(/Your EOD so far — analysed at .* The final report is generated automatically at 18:00/);
    expect(screen.getByText('Call Caps')).toBeInTheDocument();
    expect(screen.queryByText('Email delivery')).not.toBeInTheDocument();
    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(labels).toContain('Add reason');
    for (const l of labels) for (const re of MANUAL) expect(l).not.toMatch(re);
    expect(api.deliveries).not.toHaveBeenCalled();
  });
});
