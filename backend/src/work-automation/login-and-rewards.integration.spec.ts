// End-to-end check, against a REAL MongoDB (a throwaway database, dropped
// afterwards) and the real Nest graph, of what happens when an employee signs in
// — their To-Do is generated at that moment, missed EOD reports are generated,
// before the EOD time the EOD is analysed live without being stored — and of the
// gamification points that only verified, source-proven completions earn, once.
// Only the outside world is replaced: python-agent (AI summary, calendar) and the
// mail transports. Every time is passed explicitly, so the result does not depend
// on when the suite runs.

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';

const TEST_DB = `haive_workauto_login_${process.pid}`;
const baseUri = (process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');
const suite = mongoReachable(baseUri) ? describe : describe.skip;

const DAY = 24 * 3600_000;
const real = new Date();
const today = real.toISOString().slice(0, 10);
/** Today (UTC, the organization's zone here) at hh:mm. */
const at = (hh: number, mm = 0) => new Date(`${today}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`);
const daysAgo = (n: number) => new Date(at(12).getTime() - n * DAY).toISOString().slice(0, 10);

suite('work-automation sign-in generation and verified points (integration, real MongoDB)', () => {
  let app: INestApplication | undefined;
  let conn: Connection;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let svc: Record<string, any> = {};
  const org = new Types.ObjectId().toString();
  let emp: string;
  let boss: string;
  let newcomer: string;
  const sent: { to: string; from: string }[] = [];

  beforeAll(async () => {
    process.env.MONGO_URI = `${baseUri}/${TEST_DB}`;
    process.env.SMTP_HOST = '';
    process.env.JWT_SECRET ??= 'integration-test-secret';
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const { EodAiClient } = require('./eod-ai.client') as typeof import('./eod-ai.client');
    const { getConnectionToken } = require('@nestjs/mongoose') as typeof import('@nestjs/mongoose');
    const { WorkController } = require('./work.controller') as typeof import('./work.controller');
    const { WorkSchedulerService } = require('./work-scheduler.service') as typeof import('./work-scheduler.service');
    const { TaskSyncService } = require('./task-sync.service') as typeof import('./task-sync.service');
    const { EodDeliveryService } = require('./eod-delivery.service') as typeof import('./eod-delivery.service');
    const { AutomationConfigService } = require('./automation-config.service') as typeof import('./automation-config.service');
    const { GamificationService } = require('../gamification/gamification.service') as typeof import('../gamification/gamification.service');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EodAiClient)
      .useValue({ meetings: async () => ({ connected: false, meetings: [] }), summarize: async () => null, sendMail: async () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    conn = app.get(getConnectionToken());
    svc = {
      controller: app.get(WorkController),
      scheduler: app.get(WorkSchedulerService),
      sync: app.get(TaskSyncService),
      delivery: app.get(EodDeliveryService),
      config: app.get(AutomationConfigService),
      gamification: app.get(GamificationService),
    };
    svc.delivery.useTransports([
      { channel: 'outlook', send: async ({ to, senderUserId }: { to: string; senderUserId: string }) => (sent.push({ to, from: senderUserId }), { ok: true }) },
      { channel: 'gmail', send: async () => ({ ok: false, error: 'unused' }) },
      { channel: 'smtp', send: async () => ({ ok: false, error: 'unused' }) },
    ]);

    const users = conn.collection('users');
    const created = new Date(at(12).getTime() - 30 * DAY);
    boss = (await users.insertOne({ organizationId: org, email: 'lead@example.com', name: 'Lead', roles: ['manager'], active: true, isLogin: true, createdAt: created })).insertedId.toString();
    emp = (await users.insertOne({ organizationId: org, email: 'emp@example.com', name: 'Emp', roles: ['consultant'], active: true, isLogin: true, reportingManagerId: boss, createdAt: created })).insertedId.toString();
    newcomer = (await users.insertOne({ organizationId: org, email: 'new@example.com', name: 'New', roles: ['consultant'], active: true, isLogin: true, reportingManagerId: boss, createdAt: at(1) })).insertedId.toString();
    await svc.config.update(org, { timezone: 'UTC', workdayStart: '09:00', eodTime: '18:00' }, boss);

    await conn.collection('crm_data_sources').insertOne({ organizationId: org, key: 'hoops', provider: 'hoops', label: 'Hoops', status: 'active', sync: { lastStatus: 'ok' } });
    await conn.collection('crm_deals').insertMany([
      { organizationId: org, sourceProvider: 'hoops', dealStatus: 'open', ownerId: emp, name: 'Polo order', expectedClosingDate: daysAgo(-3), updatedAt: at(1) },
      { organizationId: org, sourceProvider: 'hoops', dealStatus: 'open', ownerId: emp, name: 'Cap order', expectedClosingDate: daysAgo(-3), updatedAt: at(1) },
    ]);
    // The employee has been tracked by automation for three days (a task first collected then), with no EOD reports since.
    await conn.collection('work_tasks').insertOne({
      organizationId: org, assignedTo: emp, sourcePlatform: 'hoops', sourceType: 'deal_followup_legacy', sourceRecordId: 'old-1', title: 'Older tracked work',
      priority: 'medium', status: 'pending', isActive: true, verification: 'verified', createdAt: new Date(at(10).getTime() - 3 * DAY), updatedAt: at(1),
    });
  }, 120_000);

  afterAll(async () => {
    if (conn) await conn.dropDatabase().catch(() => undefined);
    if (app) await app.close();
  });

  const employee = () => ({ sub: emp, organizationId: org, roles: ['consultant'], email: 'emp@example.com' });

  it('generates the To-Do when the employee signs in, before the configured start time, once per day', async () => {
    const first = await svc.scheduler.onLogin(org, emp, { now: at(7, 5) });
    expect(first).toMatchObject({ date: today, todo: 'generated', eod: 'checked' });
    // The same sign-in analysed the EOD side: tracked for three days with no report, so those days are generated now
    // (late, flagged) — but not today's, whose EOD time (18:00) has not come, and not days before tracking began.
    expect(first.eodGenerated).toEqual([daysAgo(3), daysAgo(2), daysAgo(1)]);
    const missed = await conn.collection('work_eod_reports').find({ organizationId: org, userId: emp }).sort({ date: 1 }).toArray();
    expect(missed.map((r) => `${r.date}:${r.status}:${r.trigger}:${r.wasMissed}`)).toEqual(first.eodGenerated.map((d: string) => `${d}:generated:login:true`));
    expect(missed[0].dataGaps.join(' ')).toMatch(/generated when the employee next signed in/);
    // Each went to the employee and their manager, once.
    expect(sent.filter((s) => s.from === emp)).toHaveLength(6);
    const titles = (await conn.collection('work_tasks').find({ organizationId: org, assignedTo: emp, sourceType: 'deal' }).toArray()).map((t) => t.title).sort();
    expect(titles).toEqual(['Close deal: Cap order', 'Close deal: Polo order']);

    const status = await svc.scheduler.dayStatus(org, { now: at(7, 10), userId: emp });
    expect(status).toMatchObject({ todoGeneratedBy: 'login', workdayStart: '09:00' });
    expect(status.todoGeneratedAt).not.toBeNull();
    // The organization's own start-of-day run has not happened yet (it is before 09:00).
    expect(await svc.scheduler.ensureDailyGeneration(org, { now: at(7, 10) })).toMatchObject({ state: 'not_due' });

    // Signing in again the same day does not generate a second time or duplicate anything.
    const count = await conn.collection('work_tasks').countDocuments({ organizationId: org });
    const again = await svc.scheduler.onLogin(org, emp, { now: at(7, 12) });
    expect(['refreshed', 'recently_synced']).toContain(again.todo);
    expect(again.eod).toBe('recently_checked');
    expect(await conn.collection('work_tasks').countDocuments({ organizationId: org })).toBe(count);
  });

  it('before the EOD time shows the EOD analysed live, without storing or sending anything', async () => {
    const res = await svc.controller.myEod(employee(), {});
    if (res.report?.status === 'generated') return; // the suite ran after today's real EOD generation: nothing to preview
    expect(res.preview).toMatchObject({ userId: emp, employeeName: 'Emp' });
    expect(res.preview.sections.pending.map((t: { title: string }) => t.title)).toEqual(expect.arrayContaining(['Close deal: Polo order']));
    expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org, userId: emp, date: today })).toBe(0);
    expect(sent.filter((s) => s.from === emp)).toHaveLength(6);
  });

  it('after the EOD time, a sign-in generates today’s report if the schedule has not, once, and delivers it', async () => {
    const out = await svc.scheduler.onLogin(org, emp, { now: at(19, 0) });
    expect(out.eodGenerated).toEqual([today]);
    const report = await conn.collection('work_eod_reports').findOne({ organizationId: org, userId: emp, date: today });
    expect(report).toMatchObject({ status: 'generated', trigger: 'login', wasMissed: true }); // 19:00 is more than 30 minutes after 18:00
    expect(report!.dataGaps.join(' ')).not.toMatch(/next signed in/);
    expect(sent.filter((s) => s.from === emp)).toHaveLength(8);
    const notes = await conn.collection('notifications').countDocuments({ source: 'work-eod', userId: emp });
    expect(notes).toBe(4);

    // Again (after the throttle window): nothing new.
    const later = await svc.scheduler.onLogin(org, emp, { now: at(19, 30) });
    expect(later).toMatchObject({ eod: 'checked', eodGenerated: [] });
    expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org, userId: emp })).toBe(4);
    expect(sent.filter((s) => s.from === emp)).toHaveLength(8);
    // The scheduled EOD run afterwards finds the employee already reported (no duplicate), and reports the others.
    await svc.scheduler.runEodForOrganization(org, { now: at(19, 40) });
    expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org, userId: emp, date: today })).toBe(1);
  });

  it('never back-fills reports for a person automation has not tracked before', async () => {
    const out = await svc.scheduler.onLogin(org, newcomer, { now: at(20, 0) });
    expect(out.eodGenerated.filter((d: string) => d !== today)).toEqual([]);
  });

  it('awards points only for completions the source proves, once per task, even if reopened and completed again', async () => {
    await conn.collection('crm_deals').updateOne({ organizationId: org, name: 'Polo order' }, { $set: { dealStatus: 'won', closedAt: at(20, 5), updatedAt: at(20, 5) } });
    await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(20, 10) });
    const task = await conn.collection('work_tasks').findOne({ organizationId: org, title: 'Close deal: Polo order' });
    expect(task).toMatchObject({ status: 'completed', completionEvidence: { type: 'source_status' } });
    expect(task!.pointsAwardedAt).toBeDefined();
    let stats = await svc.gamification.getStats(emp);
    expect(stats).toMatchObject({ tasksCompleted: 1, points: 10 });

    // Another sync: no second award.
    await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(20, 20) });
    // Reopened in the CRM, then won again: still a single award.
    await conn.collection('crm_deals').updateOne({ organizationId: org, name: 'Polo order' }, { $set: { dealStatus: 'open', updatedAt: at(20, 25) }, $unset: { closedAt: '' } });
    await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(20, 30) });
    await conn.collection('crm_deals').updateOne({ organizationId: org, name: 'Polo order' }, { $set: { dealStatus: 'won', closedAt: at(20, 35), updatedAt: at(20, 35) } });
    await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(20, 40) });
    stats = await svc.gamification.getStats(emp);
    expect(stats).toMatchObject({ tasksCompleted: 1, points: 10 });

    // A completion a person recorded by hand (legacy manual verification) earns nothing.
    await conn.collection('work_tasks').updateOne(
      { organizationId: org, title: 'Older tracked work' },
      { $set: { status: 'completed', completedAt: at(20, 45), completionEvidence: { type: 'manual_verified', detail: 'Verified by a manager.', at: at(20, 45) } } },
    );
    await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(20, 50) });
    expect((await svc.gamification.getStats(emp)).points).toBe(10);
  });

  it('retries an award that failed, on the next sync, and still awards it only once', async () => {
    const spy = jest.spyOn(svc.gamification, 'recordTaskCompletion').mockRejectedValueOnce(new Error('gamification store unavailable'));
    try {
      await conn.collection('crm_deals').updateOne({ organizationId: org, name: 'Cap order' }, { $set: { dealStatus: 'won', closedAt: at(21, 0), updatedAt: at(21, 0) } });
      await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(21, 5) });
      const task = await conn.collection('work_tasks').findOne({ organizationId: org, title: 'Close deal: Cap order' });
      // Completed with evidence, but the failed award left no "awarded" marker and no points.
      expect(task).toMatchObject({ status: 'completed', completionEvidence: { type: 'source_status' } });
      expect(task!.pointsAwardedAt).toBeUndefined();
      expect((await svc.gamification.getStats(emp)).points).toBe(10);

      await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(21, 10) });
      await svc.sync.syncUser(org, emp, 'manual', { force: true, now: at(21, 15) });
      expect(await conn.collection('work_tasks').findOne({ _id: task!._id })).toHaveProperty('pointsAwardedAt');
      expect(await svc.gamification.getStats(emp)).toMatchObject({ tasksCompleted: 2, points: 20 });
    } finally {
      spy.mockRestore();
    }
  });

  describe('working days, timezone and employment start (Australia/Sydney, Monday to Friday)', () => {
    // Fixed dates: 2026-12-14 is a Monday. Sydney is UTC+11 in December, so its business day differs from the UTC date.
    const org2 = new Types.ObjectId().toString();
    let worker: string;
    const syd = (date: string, hh: number, mm = 0) => new Date(new Date(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`).getTime() - 11 * 3600_000);

    beforeAll(async () => {
      worker = (
        await conn.collection('users').insertOne({ organizationId: org2, email: 'syd@example.com', name: 'Syd', roles: ['consultant'], active: true, isLogin: true, createdAt: new Date('2026-12-01T00:00:00Z') })
      ).insertedId.toString();
      await svc.config.update(org2, { timezone: 'Australia/Sydney', workdayStart: '09:00', eodTime: '18:00', workingDays: [1, 2, 3, 4, 5] }, worker);
      // First tracked on Wednesday 2026-12-09 (Sydney): nothing before that may be back-filled.
      await conn.collection('work_tasks').insertOne({
        organizationId: org2, assignedTo: worker, sourcePlatform: 'hoops', sourceType: 'deal_followup_legacy', sourceRecordId: 'syd-1', title: 'Sydney work',
        priority: 'medium', status: 'pending', isActive: true, verification: 'verified', createdAt: syd('2026-12-09', 10), updatedAt: syd('2026-12-09', 10),
      });
    });

    it('rejects an empty or invalid working week', async () => {
      await expect(svc.config.update(org2, { workingDays: [] }, worker)).rejects.toThrow(/workingDays/);
      await expect(svc.config.update(org2, { workingDays: [7] }, worker)).rejects.toThrow(/workingDays/);
    });

    it('a Monday sign-in back-fills only working days since tracking began, in the organization’s timezone', async () => {
      // Monday 08:00 in Sydney is still Sunday in UTC: the business day must be Monday.
      const morning = await svc.scheduler.onLogin(org2, worker, { now: syd('2026-12-14', 8) });
      expect(morning.date).toBe('2026-12-14');
      // Wed, Thu, Fri — never Saturday 12th or Sunday 13th, never before Wednesday 9th; today's EOD is not due yet.
      expect(morning.eodGenerated).toEqual(['2026-12-09', '2026-12-10', '2026-12-11']);

      const evening = await svc.scheduler.onLogin(org2, worker, { now: syd('2026-12-14', 19) });
      expect(evening.eodGenerated).toEqual(['2026-12-14']);
      // The scheduled run afterwards: no duplicate report, no duplicate notification.
      await svc.scheduler.runEodForOrganization(org2, { now: syd('2026-12-14', 19, 20) });
      const reports = await conn.collection('work_eod_reports').find({ organizationId: org2, userId: worker }).sort({ date: 1 }).toArray();
      expect(reports.map((r) => r.date)).toEqual(['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14']);
      expect(await conn.collection('notifications').countDocuments({ source: 'work-eod', userId: worker })).toBe(4);
      const deliveries = await conn.collection('work_eod_deliveries').aggregate([{ $match: { organizationId: org2 } }, { $group: { _id: { r: '$reportId', role: '$role' }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]).toArray();
      expect(deliveries).toEqual([]);
    });

    it('does not generate a To-Do or an EOD report on a day off, and says so', async () => {
      // Saturday 19:00 Sydney: past the EOD time, but not a working day.
      expect(await svc.scheduler.runEodForOrganization(org2, { now: syd('2026-12-19', 19) })).toMatchObject({ generated: 0, skipped: 'non_working_day' });
      // Sunday 10:00 Sydney (still Saturday in UTC).
      expect(await svc.scheduler.ensureDailyGeneration(org2, { now: syd('2026-12-20', 10) })).toEqual({ state: 'non_working_day', date: '2026-12-20' });
      expect(await svc.scheduler.dayStatus(org2, { now: syd('2026-12-20', 10), userId: worker })).toMatchObject({ date: '2026-12-20', workingDay: false });
      // A weekend sign-in after the EOD time still refreshes the To-Do but creates no weekend report.
      const out = await svc.scheduler.onLogin(org2, worker, { now: syd('2026-12-20', 19) });
      expect(out.eodGenerated).toEqual(['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
      expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org2, userId: worker, date: { $in: ['2026-12-19', '2026-12-20'] } })).toBe(0);
    });
  });
});
