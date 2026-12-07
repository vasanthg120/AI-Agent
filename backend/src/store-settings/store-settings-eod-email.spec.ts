import { StoreSettingsService } from './store-settings.service';

// The EOD email lists the day's tasks as the To-Do board shows them: the
// morning report's tasks with the statuses people set, plus the EOD report's
// own, each task once — not only the EOD report's freshly generated tasks,
// which are all still "todo".

type EmailTask = { title: string; status: string };

function setup(dayReports: unknown[] | Error) {
  const sent: { to: string; tasks: EmailTask[] }[] = [];
  const dashboardService = {
    findDayReports: jest.fn(async () => {
      if (dayReports instanceof Error) throw dayReports;
      return dayReports;
    }),
    markReportEmailStatus: jest.fn(async () => undefined),
  };
  const notificationsService = { resolveEmailRecipient: jest.fn(async (userId: string) => `${userId}@example.com`) };
  const mailService = {
    sendDailyReportEmail: jest.fn(async (to: string, _store: string, _type: string, _date: string, tasks: EmailTask[]) => {
      sent.push({ to, tasks });
      return true;
    }),
  };
  const service = new StoreSettingsService(
    {} as never,
    {} as never,
    dashboardService as never,
    {} as never,
    notificationsService as never,
    {} as never,
    mailService as never,
  );
  return { service, sent, dashboardService };
}

const store = { _id: { toString: () => 'store-1' }, organizationId: 'org-1', name: 'Main store' };
const eodReport = {
  _id: { toString: () => 'eod-1' },
  reportType: 'eod',
  date: '2099-05-05',
  summary: 'Day summary',
  emailStatus: 'pending',
  tasks: [
    { title: 'Call Acme back', priority: 'high', status: 'todo', isOverdue: false },
    { title: 'Plan tomorrow', priority: 'low', status: 'todo', isOverdue: false },
  ],
};
const morningReport = {
  reportType: 'morning',
  date: '2099-05-05',
  tasks: [
    { title: 'Call Acme back', priority: 'high', status: 'done', isOverdue: false },
    { title: 'Their task', priority: 'low', status: 'done', isOverdue: false, assignedUserId: 'u2' },
  ],
};

describe('StoreSettingsService.sendEodEmail', () => {
  it("reports the statuses set on the day's To-Do board, each task once, per recipient", async () => {
    const { service, sent, dashboardService } = setup([morningReport, eodReport]);
    await (service as never as { sendEodEmail: (...a: unknown[]) => Promise<void> }).sendEodEmail(eodReport, store, ['u1', 'u2']);

    expect(dashboardService.findDayReports).toHaveBeenCalledWith('org-1', 'store-1', '2099-05-05');
    const u1 = sent.find((s) => s.to === 'u1@example.com')!.tasks;
    expect(u1.map((t) => [t.title, t.status])).toEqual([
      ['Call Acme back', 'done'],
      ['Plan tomorrow', 'todo'],
    ]);
    const u2 = sent.find((s) => s.to === 'u2@example.com')!.tasks;
    expect(u2.map((t) => t.title)).toEqual(['Call Acme back', 'Their task', 'Plan tomorrow']);
    expect(dashboardService.markReportEmailStatus).toHaveBeenCalledWith('eod-1', 'sent', undefined);
  });

  it("falls back to the EOD report's own tasks when the day can't be read", async () => {
    const { service, sent } = setup(new Error('db down'));
    await (service as never as { sendEodEmail: (...a: unknown[]) => Promise<void> }).sendEodEmail(eodReport, store, ['u1']);
    expect(sent[0].tasks.map((t) => t.title)).toEqual(['Call Acme back', 'Plan tomorrow']);
  });
});
