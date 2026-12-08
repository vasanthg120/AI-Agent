import { hhmmToMinutes, minutesInZone, WorkSchedulerService } from './work-scheduler.service';
import { DEFAULT_AUTOMATION_CONFIG } from './task-types';
import { FakeModel } from './testing/fake-model';

// 2026-11-24 12:30Z is 18:00 in Asia/Kolkata (UTC+5:30) and 07:30 in Asia/Kolkata the next day is not reached.
const AT_1800_IST = new Date('2026-11-24T12:30:00.000Z');
const AT_1700_IST = new Date('2026-11-24T11:30:00.000Z');
const AT_1900_IST = new Date('2026-11-24T13:30:00.000Z');

describe('minutesInZone', () => {
  it('reads wall-clock minutes in the organization zone, not the server zone', () => {
    expect(minutesInZone('Asia/Kolkata', AT_1800_IST)).toBe(18 * 60);
    expect(minutesInZone('UTC', AT_1800_IST)).toBe(12 * 60 + 30);
    expect(minutesInZone('Australia/Sydney', AT_1800_IST)).toBe(23 * 60 + 30);
    expect(hhmmToMinutes('18:00')).toBe(1080);
  });
});

describe('WorkSchedulerService.runEodForOrganization', () => {
  let cfg: typeof DEFAULT_AUTOMATION_CONFIG;
  let claimed: Set<string>;
  let sync: { claim: jest.Mock; release: jest.Mock; syncOrganization: jest.Mock };
  let eod: { eligibleEmployees: jest.Mock; generateForUser: jest.Mock };
  let delivery: { enqueue: jest.Mock; processDue: jest.Mock };
  let scheduler: WorkSchedulerService;
  const report = (id: string) => ({ _id: id, userId: id });

  beforeEach(() => {
    cfg = { ...DEFAULT_AUTOMATION_CONFIG, eodTime: '18:00' };
    claimed = new Set();
    // First claim of a key wins; "eod" (the lock) is always free again after release.
    sync = {
      claim: jest.fn(async (_o: string, scope: string) => {
        if (scope === 'eod') return true;
        if (claimed.has(scope)) return false;
        claimed.add(scope);
        return true;
      }),
      release: jest.fn(async () => undefined),
      syncOrganization: jest.fn(async () => ({ runs: [] })),
    };
    eod = {
      eligibleEmployees: jest.fn(async () => ['u1', 'u2']),
      generateForUser: jest.fn(async (_o: string, userId: string) => ({ report: report(userId), created: true, status: 'generated' })),
    };
    delivery = { enqueue: jest.fn(async () => []), processDue: jest.fn(async () => 2) };
    const config = { get: async () => cfg, effectiveTimezone: async () => 'Asia/Kolkata' };
    scheduler = new WorkSchedulerService(new FakeModel() as never, config as never, sync as never, eod as never, delivery as never);
  });

  it('does nothing but retry deliveries before the organization EOD time', async () => {
    const res = await scheduler.runEodForOrganization('org1', { now: AT_1700_IST });
    expect(res).toMatchObject({ generated: 0, skipped: 'before_eod_time' });
    expect(eod.generateForUser).not.toHaveBeenCalled();
    expect(sync.syncOrganization).not.toHaveBeenCalled();
    expect(delivery.processDue).toHaveBeenCalled();
  });

  it('at EOD: final sync first, then one report per employee, then delivery', async () => {
    const order: string[] = [];
    sync.syncOrganization.mockImplementation(async () => (order.push('sync'), { runs: [] }));
    eod.generateForUser.mockImplementation(async (_o: string, u: string) => (order.push(`gen:${u}`), { report: report(u), created: true, status: 'generated' }));
    delivery.processDue.mockImplementation(async () => (order.push('deliver'), 2));
    const res = await scheduler.runEodForOrganization('org1', { now: AT_1800_IST });
    expect(order).toEqual(['sync', 'gen:u1', 'gen:u2', 'deliver']);
    expect(res).toMatchObject({ generated: 2, delivered: 2 });
    expect(delivery.enqueue).toHaveBeenCalledTimes(2);
    expect(sync.syncOrganization).toHaveBeenCalledWith('org1', 'eod', expect.anything());
    // on time: not flagged as missed
    expect(eod.generateForUser.mock.calls[0][3]).toMatchObject({ wasMissed: false, trigger: 'schedule' });
  });

  it('recovers after a missed run: late ticks still generate, flagged as missed', async () => {
    await scheduler.runEodForOrganization('org1', { now: AT_1900_IST });
    expect(eod.generateForUser.mock.calls[0][3]).toMatchObject({ wasMissed: true });
  });

  it('the next tick resumes: the final sync is not repeated and finished reports are not regenerated', async () => {
    await scheduler.runEodForOrganization('org1', { now: AT_1800_IST });
    eod.generateForUser.mockImplementation(async (_o: string, u: string) => ({ report: report(u), created: false, status: 'already_generated' }));
    const res = await scheduler.runEodForOrganization('org1', { now: new Date(AT_1800_IST.getTime() + 10 * 60_000) });
    expect(sync.syncOrganization).toHaveBeenCalledTimes(1);
    expect(res.generated).toBe(0);
    // delivery rows are (idempotently) ensured for reports generated before a crash
    expect(delivery.enqueue).toHaveBeenCalledTimes(4);
  });

  it('skips a disabled organization entirely', async () => {
    cfg.enabled = false;
    expect(await scheduler.runEodForOrganization('org1', { now: AT_1800_IST })).toMatchObject({ skipped: 'disabled' });
    expect(eod.eligibleEmployees).not.toHaveBeenCalled();
  });

  it('a failing employee report does not block the others, and nothing is enqueued for it', async () => {
    eod.generateForUser.mockImplementation(async (_o: string, u: string) => (u === 'u1' ? { report: null, created: false, status: 'failed' } : { report: report(u), created: true, status: 'generated' }));
    const res = await scheduler.runEodForOrganization('org1', { now: AT_1800_IST });
    expect(res.generated).toBe(1);
    expect(delivery.enqueue).toHaveBeenCalledTimes(1);
  });

  it('refuses a second overlapping run of the same organization', async () => {
    sync.claim.mockImplementation(async (_o: string, scope: string) => scope !== 'eod');
    expect(await scheduler.runEodForOrganization('org1', { now: AT_1800_IST })).toMatchObject({ skipped: 'already_running' });
    expect(eod.generateForUser).not.toHaveBeenCalled();
  });

  it('a manual run ignores the time of day and is marked manual', async () => {
    await scheduler.runEodForOrganization('org1', { now: AT_1700_IST, force: true });
    expect(eod.generateForUser.mock.calls[0][3]).toMatchObject({ trigger: 'manual', wasMissed: false });
  });

  it('runs on the organization day in its own timezone (Sydney 23:30 on the 24th)', async () => {
    const config = { get: async () => ({ ...cfg, eodTime: '23:00' }), effectiveTimezone: async () => 'Australia/Sydney' };
    const sydney = new WorkSchedulerService(new FakeModel() as never, config as never, sync as never, eod as never, delivery as never);
    await sydney.runEodForOrganization('org1', { now: AT_1800_IST });
    expect(eod.generateForUser.mock.calls[0][2]).toBe('2026-11-24');
  });
});

describe('WorkSchedulerService.ensureDailyGeneration (start-of-day To-Do)', () => {
  // 03:00Z = 08:30 IST (before a 09:00 start); 04:00Z = 09:30 IST.
  const BEFORE_START = new Date('2026-11-24T03:00:00.000Z');
  const AFTER_START = new Date('2026-11-24T04:00:00.000Z');
  let finished: Map<string, Date>;
  let locked: Set<string>;
  let sync: { claim: jest.Mock; release: jest.Mock; abandon: jest.Mock; finishedAt: jest.Mock; syncOrganization: jest.Mock };
  let notifications: { create: jest.Mock };
  let scheduler: WorkSchedulerService;
  let cfg: typeof DEFAULT_AUTOMATION_CONFIG;

  beforeEach(() => {
    cfg = { ...DEFAULT_AUTOMATION_CONFIG, workdayStart: '09:00', eodTime: '18:00' };
    finished = new Map();
    locked = new Set();
    sync = {
      claim: jest.fn(async (_o: string, scope: string) => (finished.has(scope) || locked.has(scope) ? false : (locked.add(scope), true))),
      release: jest.fn(async (_o: string, scope: string) => (locked.delete(scope), finished.set(scope, new Date()))),
      abandon: jest.fn(async (_o: string, scope: string) => locked.delete(scope)),
      finishedAt: jest.fn(async (_o: string, scope: string) => finished.get(scope) ?? null),
      syncOrganization: jest.fn(async () => ({ runs: [{ adapterId: 'crm', status: 'ok' }] })),
    };
    notifications = { create: jest.fn(async () => ({})) };
    const config = { get: async () => cfg, effectiveTimezone: async () => 'Asia/Kolkata' };
    scheduler = new WorkSchedulerService(new FakeModel() as never, config as never, sync as never, {} as never, {} as never, notifications as never);
  });

  it('does nothing before the working day starts', async () => {
    expect(await scheduler.ensureDailyGeneration('org1', { now: BEFORE_START })).toEqual({ state: 'not_due', date: '2026-11-24' });
    expect(sync.syncOrganization).not.toHaveBeenCalled();
  });

  it('generates the day exactly once, however often it is asked (scheduler ticks and logins)', async () => {
    expect(await scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).toEqual({ state: 'generated', date: '2026-11-24' });
    expect(sync.syncOrganization).toHaveBeenCalledWith('org1', 'daily', expect.anything());
    expect(await scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).toEqual({ state: 'done', date: '2026-11-24' });
    expect(await scheduler.ensureDailyGeneration('org1', { now: new Date(AFTER_START.getTime() + 5 * 3600_000) })).toMatchObject({ state: 'done' });
    expect(sync.syncOrganization).toHaveBeenCalledTimes(1);
  });

  it('a login after a missed scheduled run catches up the day', async () => {
    // Server was down all morning: the first call (e.g. a login at 15:00) generates it.
    expect(await scheduler.ensureDailyGeneration('org1', { now: new Date('2026-11-24T09:30:00.000Z') })).toMatchObject({ state: 'generated' });
  });

  it('gives the day back when another organization-wide sync holds the lock, and when it fails', async () => {
    sync.syncOrganization.mockResolvedValueOnce({ skipped: 'already_running', runs: [] });
    expect(await scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).toMatchObject({ state: 'retry' });
    expect(finished.size).toBe(0);
    sync.syncOrganization.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).rejects.toThrow('db down');
    expect(finished.size).toBe(0);
    expect(await scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).toMatchObject({ state: 'generated' });
  });

  it('a new business day is generated again', async () => {
    await scheduler.ensureDailyGeneration('org1', { now: AFTER_START });
    expect(await scheduler.ensureDailyGeneration('org1', { now: new Date('2026-11-25T04:00:00.000Z') })).toEqual({ state: 'generated', date: '2026-11-25' });
  });

  it('skips a disabled organization', async () => {
    cfg.enabled = false;
    expect(await scheduler.ensureDailyGeneration('org1', { now: AFTER_START })).toEqual({ state: 'disabled' });
  });

  it('reports the day schedule for the pages', async () => {
    await scheduler.ensureDailyGeneration('org1', { now: AFTER_START });
    const s = await scheduler.dayStatus('org1', { now: AFTER_START });
    expect(s).toMatchObject({ date: '2026-11-24', timezone: 'Asia/Kolkata', workdayStart: '09:00', eodTime: '18:00', eodDue: false, enabled: true });
    expect(s.todoGeneratedAt).toBeInstanceOf(Date);
    expect((await scheduler.dayStatus('org1', { now: AT_1900_IST })).eodDue).toBe(true);
  });
});

describe('WorkSchedulerService EOD notifications', () => {
  it('tells the employee and their manager in-app when a report is generated', async () => {
    const notifications = { create: jest.fn(async () => ({})) };
    const sync = { claim: jest.fn(async () => true), release: jest.fn(async () => undefined), syncOrganization: jest.fn(async () => ({ runs: [] })) };
    const report = { _id: 'r1', organizationId: 'org1', userId: 'u1', managerId: 'm1', employeeName: 'Sanjay', date: '2026-11-24', sections: { counts: { completed: 2, pending: 1, overdue: 0, blocked: 0, awaitingVerification: 0, unableToVerify: 1 } } };
    const eod = { eligibleEmployees: jest.fn(async () => ['u1']), generateForUser: jest.fn(async () => ({ report, created: true, status: 'generated' })) };
    const delivery = { enqueue: jest.fn(async () => []), processDue: jest.fn(async () => 0) };
    const config = { get: async () => ({ ...DEFAULT_AUTOMATION_CONFIG }), effectiveTimezone: async () => 'Asia/Kolkata' };
    const scheduler = new WorkSchedulerService(new FakeModel() as never, config as never, sync as never, eod as never, delivery as never, notifications as never);
    await scheduler.runEodForOrganization('org1', { now: AT_1900_IST });
    expect(notifications.create.mock.calls.map((c: unknown[]) => c[0])).toEqual(['u1', 'm1']);
    expect((notifications.create.mock.calls[0] as unknown[])[1]).toMatchObject({ kind: 'system', source: 'work-eod', description: expect.stringContaining('1 unable to verify') });
  });
});
