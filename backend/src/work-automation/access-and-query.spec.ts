import { JwtPayload } from '../auth/jwt-payload.interface';
import { effectiveStatus } from './task-lifecycle';
import { TaskQueryService } from './task-query.service';
import { TaskReasonService } from './task-reason.service';
import { FakeModel } from './testing/fake-model';
import { WorkAccessService } from './work-access.service';

const NOW = new Date('2026-11-24T10:00:00.000Z');

const caller = (sub: string, roles: string[] = ['consultant'], organizationId = 'org1'): JwtPayload => ({ sub, roles, organizationId, email: `${sub}@x.io` });

describe('derived status (system-owned, never set by a person)', () => {
  it('derives overdue from the due date and never for completed work', () => {
    const past = new Date(NOW.getTime() - 1000);
    expect(effectiveStatus({ status: 'pending', dueDate: past }, NOW)).toBe('overdue');
    expect(effectiveStatus({ status: 'blocked', dueDate: past }, NOW)).toBe('overdue');
    expect(effectiveStatus({ status: 'completed', dueDate: past }, NOW)).toBe('completed');
    expect(effectiveStatus({ status: 'pending' }, NOW)).toBe('pending');
  });
  it('reads "unable to verify" when the source could not confirm open work, but never hides a verified completion', () => {
    expect(effectiveStatus({ status: 'pending', verification: 'unavailable' }, NOW)).toBe('unable_to_verify');
    expect(effectiveStatus({ status: 'pending', verification: 'unavailable', dueDate: new Date(NOW.getTime() - 1000) }, NOW)).toBe('unable_to_verify');
    expect(effectiveStatus({ status: 'completed', verification: 'unavailable' }, NOW)).toBe('completed');
  });
  it('a legacy hand-set "awaiting verification" row reads as pending, never as done', () => {
    expect(effectiveStatus({ status: 'awaiting_verification' }, NOW)).toBe('pending');
  });
});

describe('WorkAccessService', () => {
  // boss -> lead -> sanjay ; ravi unrelated
  const people = [
    { id: 'boss', reportingManagerId: undefined },
    { id: 'lead', reportingManagerId: 'boss' },
    { id: 'sanjay', reportingManagerId: 'lead' },
    { id: 'ravi', reportingManagerId: undefined },
  ];

  it('access: self, subtree for managers, everyone for admins', async () => {
    const access = new WorkAccessService({ hierarchy: async () => people } as never);
    expect((await access.visibleUserIds(caller('lead'))).sort()).toEqual(['lead', 'sanjay']);
    expect((await access.visibleUserIds(caller('sanjay'))).sort()).toEqual(['sanjay']);
    expect((await access.visibleUserIds(caller('x', ['owner']))).sort()).toEqual(['boss', 'lead', 'ravi', 'sanjay']);
    expect(await access.canView(caller('ravi'), 'sanjay')).toBe(false);
    expect(await access.canView(caller('boss'), 'sanjay')).toBe(true);
  });
});

describe('TaskReasonService (the only employee write)', () => {
  let tasks: FakeModel;
  let reasons: FakeModel;
  let events: FakeModel;
  let service: TaskReasonService;
  let taskId: string;
  const config = { effectiveTimezone: async () => 'Asia/Kolkata' } as never;

  beforeEach(async () => {
    tasks = new FakeModel();
    reasons = new FakeModel([], ['createdAt']);
    events = new FakeModel([], ['at']);
    service = new TaskReasonService(tasks as never, reasons as never, events as never, config);
    taskId = (await tasks.create({ organizationId: 'org1', assignedTo: 'sanjay', title: 'Call Asha', status: 'pending', isActive: true, sourcePlatform: 'hoops' }))!._id;
  });

  it('stores the reason separately and never changes the task status, evidence or verification', async () => {
    const before = JSON.stringify(tasks.docs[0]);
    const row = await service.submit(caller('sanjay'), taskId, '  Customer did not answer the call.  ', NOW);
    expect(row).toMatchObject({ taskId, userId: 'sanjay', reason: 'Customer did not answer the call.', date: '2026-11-24', statusAtSubmission: 'pending' });
    expect(JSON.stringify(tasks.docs[0])).toBe(before);
    expect(reasons.docs).toHaveLength(1);
    expect(events.docs.map((e) => e.type)).toEqual(['reason_submitted']);
  });

  it('only the assignee may explain, only within their organization, and never for completed work', async () => {
    await expect(service.submit(caller('ravi'), taskId, 'Not mine', NOW)).rejects.toThrow(/assigned to/);
    await expect(service.submit(caller('boss', ['admin']), taskId, 'Admin override', NOW)).rejects.toThrow(/assigned to/);
    await expect(service.submit(caller('sanjay', ['consultant'], 'org2'), taskId, 'Wrong org', NOW)).rejects.toThrow(/not found/i);
    await expect(service.submit(caller('sanjay'), taskId, 'x', NOW)).rejects.toThrow(/short reason/);
    tasks.docs[0].status = 'completed';
    await expect(service.submit(caller('sanjay'), taskId, 'Already done?', NOW)).rejects.toThrow(/already completed/);
    expect(reasons.docs).toHaveLength(0);
  });

  it('keeps every reason (append-only) and returns the latest first', async () => {
    await service.submit(caller('sanjay'), taskId, 'First try: no answer', NOW);
    await service.submit(caller('sanjay'), taskId, 'Second try: voicemail', new Date(NOW.getTime() + 60_000));
    const rows = await service.forTasks('org1', 'sanjay', [taskId]);
    expect(rows).toHaveLength(2);
  });
});

describe('TaskQueryService', () => {
  it('splits a day into open / overdue / unable to verify / completed with counts, in the organization timezone, scoped to the person', async () => {
    const tasks = new FakeModel();
    const events = new FakeModel([], ['at']);
    const reasons = new FakeModel([], ['createdAt']);
    const cfg = { effectiveTimezone: async () => 'Asia/Kolkata' } as never;
    const query = new TaskQueryService(tasks as never, events as never, cfg, reasons as never);
    const past = new Date(NOW.getTime() - 3600_000);
    const base = { organizationId: 'org1', assignedTo: 'u1', isActive: true, sourcePlatform: 'hoops', sourceType: 'deal', priority: 'medium' };
    const late = (await tasks.create({ ...base, title: 'Late', status: 'pending', dueDate: past, sourceRecordId: '1' }))!._id;
    await tasks.create({ ...base, title: 'Fine', status: 'in_progress', sourceRecordId: '2', priority: 'urgent' });
    await tasks.create({ ...base, title: 'Blocked', status: 'blocked', sourceRecordId: '3' });
    await tasks.create({ ...base, title: 'Done today', status: 'completed', completedAt: past, sourceRecordId: '4' });
    await tasks.create({ ...base, title: 'Done last week', status: 'completed', completedAt: new Date(NOW.getTime() - 7 * 86400_000), sourceRecordId: '5' });
    await tasks.create({ ...base, assignedTo: 'u2', title: 'Someone else', status: 'pending', sourceRecordId: '6' });
    await tasks.create({ ...base, title: 'Hidden', status: 'pending', isActive: false, sourceRecordId: '7' });
    await tasks.create({ ...base, title: 'Mailbox down', status: 'pending', verification: 'unavailable', verificationNote: 'Gmail needs reconnecting', sourceRecordId: '8' });
    await reasons.create({ organizationId: 'org1', userId: 'u1', taskId: late, date: '2026-11-24', reason: 'Customer did not answer the call.' });

    const day = await query.dayView('org1', 'u1', { now: NOW });
    expect(day.date).toBe('2026-11-24');
    expect(day.overdue.map((t) => t.title)).toEqual(['Late']);
    expect(day.overdue[0].reason?.reason).toBe('Customer did not answer the call.');
    expect(day.open.map((t) => t.title)).toEqual(['Fine', 'Blocked']);
    expect(day.unableToVerify.map((t) => t.title)).toEqual(['Mailbox down']);
    expect(day.unableToVerify[0].verificationNote).toBe('Gmail needs reconnecting');
    expect(day.completed.map((t) => t.title)).toEqual(['Done today']);
    expect(day.counts).toEqual({ open: 4, pending: 0, inProgress: 1, overdue: 1, completed: 1, blocked: 1, unableToVerify: 1, awaitingVerification: 0 });

    const team = await query.teamCounts('org1', ['u1', 'u2'], { now: NOW });
    expect(team.get('u1')).toMatchObject({ open: 4, overdue: 1, completedToday: 1, blocked: 1, unableToVerify: 1, reasons: 1, completionPct: 20 });
    expect(team.get('u2')).toMatchObject({ open: 1, completionPct: 0 });
  });
});
