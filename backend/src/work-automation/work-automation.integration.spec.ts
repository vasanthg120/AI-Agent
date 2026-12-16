// End-to-end check of the automatic To-Do & EOD system against a REAL MongoDB
// (a throwaway database, dropped afterwards) with the real Nest dependency graph:
// seeded CRM deals / Haive tasks / email items / calendar -> daily generation ->
// sync -> tasks -> verification -> reasons -> EOD report -> deliveries, plus the
// API restrictions (no manual task, status or report writes). Only the outside world is replaced: python-agent (AI
// summary, calendar) and the mail transports.
//
// Skipped automatically when no local MongoDB answers.

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';

const TEST_DB = `haive_workauto_it_${process.pid}`;
const baseUri = (process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');

async function mongoUp(): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mongoose = require('mongoose') as typeof import('mongoose');
  try {
    const c = await mongoose.createConnection(`${baseUri}/${TEST_DB}`, { serverSelectionTimeoutMS: 2500 }).asPromise();
    await c.close();
    return true;
  } catch {
    return false;
  }
}

// With no server the tests show as SKIPPED, never as passed.
const suite = mongoReachable(baseUri) ? describe : describe.skip;

suite('work-automation (integration, real MongoDB)', () => {
  let app: INestApplication | undefined;
  let conn: Connection;
  let skip = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let svc: Record<string, any> = {};
  const org = new Types.ObjectId().toString();
  let sanjay: string;
  let boss: string;
  const NOW = new Date();

  beforeAll(async () => {
    if (!(await mongoUp())) {
      skip = true;
      return;
    }
    process.env.MONGO_URI = `${baseUri}/${TEST_DB}`;
    process.env.SMTP_HOST = '';
    process.env.JWT_SECRET ??= 'integration-test-secret';
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../app.module') as typeof import('../app.module');
    const { EodAiClient } = require('./eod-ai.client') as typeof import('./eod-ai.client');
    const { getConnectionToken } = require('@nestjs/mongoose') as typeof import('@nestjs/mongoose');
    const { TaskSyncService } = require('./task-sync.service') as typeof import('./task-sync.service');
    const { TaskQueryService } = require('./task-query.service') as typeof import('./task-query.service');
    const { TaskReasonService } = require('./task-reason.service') as typeof import('./task-reason.service');
    const { WorkController } = require('./work.controller') as typeof import('./work.controller');
    const { TasksController } = require('../dashboard/tasks.controller') as typeof import('../dashboard/tasks.controller');
    const { EodReportService } = require('./eod-report.service') as typeof import('./eod-report.service');
    const { EodDeliveryService } = require('./eod-delivery.service') as typeof import('./eod-delivery.service');
    const { WorkSchedulerService } = require('./work-scheduler.service') as typeof import('./work-scheduler.service');
    const { IdentityService } = require('./identity.service') as typeof import('./identity.service');
    const { WorkAccessService } = require('./work-access.service') as typeof import('./work-access.service');
    const { AutomationConfigService } = require('./automation-config.service') as typeof import('./automation-config.service');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EodAiClient)
      .useValue({
        meetings: async () => ({ connected: true, meetings: [{ id: 'evt-1', title: 'Standup', start: '2026-01-01T05:00:00', end: '2026-01-01T05:15:00', response: 'accepted' }] }),
        summarize: async () => 'Narrative from verified records.',
        sendMail: async () => undefined,
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    conn = app.get(getConnectionToken());
    svc = {
      sync: app.get(TaskSyncService),
      query: app.get(TaskQueryService),
      reasons: app.get(TaskReasonService),
      controller: app.get(WorkController),
      legacyTasks: app.get(TasksController),
      eod: app.get(EodReportService),
      delivery: app.get(EodDeliveryService),
      scheduler: app.get(WorkSchedulerService),
      identity: app.get(IdentityService),
      access: app.get(WorkAccessService),
    };

    const users = conn.collection('users');
    boss = (await users.insertOne({ organizationId: org, email: 'boss@pantheras.io', name: 'Boss', roles: ['manager'], active: true, isLogin: true })).insertedId.toString();
    sanjay = (await users.insertOne({ organizationId: org, email: 'sanjay@pantheras.io', name: 'Sanjay', roles: ['consultant'], active: true, isLogin: true, reportingManagerId: boss })).insertedId.toString();

    // Pin the organization's clock to midday, whatever time the suite runs: a sign-in after the EOD time
    // generates that person's report on the spot (by design), which would pre-empt the scheduled EOD run below.
    // Etc/GMT names are sign-inverted: Etc/GMT-5 is UTC+5. The offset stays within -11..+12, so the zone exists
    // and its calendar day is always the UTC day.
    const offset = 12 - NOW.getUTCHours();
    const middayZone = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
    await app.get(AutomationConfigService).update(org, { timezone: middayZone, workdayStart: '09:00', eodTime: '18:00' }, boss);

    // The organization's connected CRM, from the existing data-source registry (discovered, not hard-coded).
    await conn.collection('crm_data_sources').insertOne({ organizationId: org, key: 'hoops', provider: 'hoops', label: 'Hoops', status: 'active', sync: { lastStatus: 'ok' } });
    // Sanjay's connected Microsoft mailbox/calendar.
    await conn.collection('outlook_connections').insertOne({ organizationId: org, userId: sanjay, email: 'sanjay@pantheras.io', isActive: true, status: 'connected', accessToken: 'x', refreshToken: 'y', expiresAt: new Date(NOW.getTime() + 3600_000) });
    // Haive CRM tasks: one given by the manager, one the employee later ticks off himself.
    await conn.collection('customer_tasks').insertMany([
      { organizationId: org, customerKeys: [], title: 'Prepare price list', assigneeId: sanjay, assigneeName: 'Sanjay', status: 'open', priority: 'high', source: 'team', createdBy: boss, createdByName: 'Boss', createdAt: NOW },
      { organizationId: org, customerKeys: [], title: 'Send samples', assigneeId: sanjay, assigneeName: 'Sanjay', status: 'open', priority: 'normal', source: 'team', createdBy: boss, createdByName: 'Boss', createdAt: NOW },
    ]);
    const day = 24 * 3600_000;
    const ymd = (d: Date) => d.toISOString().slice(0, 10);
    await conn.collection('crm_deals').insertMany([
      { organizationId: org, sourceProvider: 'hoops', dealStatus: 'open', ownerId: sanjay, name: 'Caps order', expectedClosingDate: ymd(new Date(NOW.getTime() - 2 * day)), updatedAt: NOW },
      { organizationId: org, sourceProvider: 'hoops', dealStatus: 'open', externalOwnerRef: 'H-7', externalOwnerLabel: 'sanjay@pantheras.io', name: 'Unowned but verifiable', expectedClosingDate: ymd(new Date(NOW.getTime() - 1 * day)), updatedAt: NOW },
      { organizationId: org, sourceProvider: 'hoops', dealStatus: 'open', externalOwnerRef: 'H-8', externalOwnerLabel: 'Sanjay', name: 'Name only', expectedClosingDate: ymd(new Date(NOW.getTime() - 1 * day)), updatedAt: NOW },
      { organizationId: new Types.ObjectId().toString(), sourceProvider: 'hoops', dealStatus: 'open', ownerId: sanjay, name: 'Other org deal', expectedClosingDate: ymd(new Date(NOW.getTime() - 1 * day)) },
    ]);
    await conn.collection('email_intelligence_items').insertOne({
      organizationId: org, userId: sanjay, mailboxEmail: 'sanjay@pantheras.io', externalMessageId: 'm1', subject: 'Need a quote', fromName: 'Asha', fromAddress: 'asha@x.io',
      receivedAt: new Date(NOW.getTime() - 3600_000), expectedNextAction: 'company_reply', priority: 'high', urgency: 'medium', status: 'pending', shouldDraft: true,
    });
  }, 120_000);

  afterAll(async () => {
    if (conn) await conn.dropDatabase().catch(() => undefined);
    if (app) await app.close();
  });

  const guard = (fn: () => Promise<void>) => async () => {
    if (skip) return;
    await fn();
  };

  const employee = () => ({ sub: sanjay, organizationId: org, roles: ['consultant'], email: 'sanjay@pantheras.io' });
  const manager = () => ({ sub: boss, organizationId: org, roles: ['manager'], email: 'boss@pantheras.io' });

  it('generates the daily To-Do automatically once per business day, and a login after it creates no duplicates', guard(async () => {
    const first = await svc.scheduler.ensureDailyGeneration(org, { now: NOW });
    // Before the working day starts nothing runs; otherwise the day is generated exactly once.
    expect(['generated', 'not_due']).toContain(first.state);
    if (first.state === 'not_due') await svc.sync.syncOrganization(org, 'daily', { now: NOW });
    const again = await svc.scheduler.ensureDailyGeneration(org, { now: NOW });
    expect(['done', 'not_due']).toContain(again.state);
    const count = await conn.collection('work_tasks').countDocuments({ organizationId: org });
    expect(count).toBeGreaterThan(0);
    await svc.controller.syncMe(employee());
    expect(await conn.collection('work_tasks').countDocuments({ organizationId: org })).toBe(count);
  }));

  it('collects work from every connected source for the right employee, idempotently, and flags the unverifiable owner', guard(async () => {
    const first = await svc.sync.syncUser(org, sanjay, 'manual', { force: true });
    expect(first.runs.map((r: { adapterId: string; status: string }) => `${r.adapterId}:${r.status}`)).toEqual(['crm:ok', 'haive_tasks:ok', 'email:ok', 'gmail:ok', 'calendar:ok']);
    const tasks = await conn.collection('work_tasks').find({ organizationId: org, isActive: true }).toArray();
    expect(tasks.map((t) => t.title).sort()).toEqual(
      ['Meeting: Standup', 'Prepare price list', 'Reply to Asha: Need a quote', 'Send samples', 'Update or close deal: Caps order', 'Update or close deal: Unowned but verifiable'].sort(),
    );
    expect(tasks.every((t) => t.assignedTo === sanjay && t.organizationId === org && !!t.assignedDate && !!t.sourceRecordId)).toBe(true);
    expect(new Set(tasks.map((t) => t.sourcePlatform))).toEqual(new Set(['hoops', 'haive', 'outlook', 'outlook_calendar']));
    // A meeting that has ended cannot be proven attended: unable to verify, not completed.
    expect(tasks.find((t) => t.sourceType === 'meeting')).toMatchObject({ status: 'pending', verification: 'unavailable' });

    const again = await svc.sync.syncUser(org, sanjay, 'manual', { force: true });
    expect(again.runs.every((r: { counts?: { created: number } }) => r.counts?.created === 0)).toBe(true);
    expect(await conn.collection('work_tasks').countDocuments({ organizationId: org })).toBe(6);

    const unresolved = await svc.identity.list(org, 'unresolved');
    expect(unresolved.map((i: { externalUserId: string }) => i.externalUserId)).toEqual(['H-8']);
    const linked = await conn.collection('work_external_identities').findOne({ organizationId: org, externalUserId: 'H-7' });
    expect(linked).toMatchObject({ status: 'linked', userId: sanjay, matchMethod: 'email' });

    // Another employee's list is separate: the manager has nothing assigned.
    const bossDay = await svc.query.dayView(org, boss);
    expect(bossDay.counts.open).toBe(0);

    // Integration discovery for the To-Do page: every registered source, with its connection for this person.
    const integrations = await svc.controller.myIntegrations(employee());
    expect(integrations.sources.map((x: { id: string; connection: { state: string } }) => `${x.id}:${x.connection.state}`)).toEqual([
      'crm:connected',
      'haive_tasks:connected',
      'email:connected',
      'gmail:not_connected',
      'calendar:connected',
    ]);
    expect(integrations.unsupported.map((u: { id: string }) => u.id)).toEqual(['gorilladash', 'google_calendar']);
  }));

  it('records completion only from source evidence; a task the employee ticked off himself is not proof', guard(async () => {
    await conn.collection('crm_deals').updateOne({ organizationId: org, name: 'Caps order' }, { $set: { dealStatus: 'won', closedAt: new Date(), updatedAt: new Date() } });
    await conn.collection('customer_tasks').updateOne({ organizationId: org, title: 'Prepare price list' }, { $set: { status: 'done', completedAt: new Date(), completedBy: boss } });
    await conn.collection('customer_tasks').updateOne({ organizationId: org, title: 'Send samples' }, { $set: { status: 'done', completedAt: new Date(), completedBy: sanjay } });
    await svc.sync.syncUser(org, sanjay, 'manual', { force: true });
    expect(await conn.collection('work_tasks').findOne({ organizationId: org, title: 'Update or close deal: Caps order' })).toMatchObject({ status: 'completed', completionEvidence: { type: 'source_status' } });
    expect(await conn.collection('work_tasks').findOne({ organizationId: org, title: 'Prepare price list' })).toMatchObject({ status: 'completed', completionEvidence: { type: 'source_status', verifiedBy: boss } });
    expect(await conn.collection('work_tasks').findOne({ organizationId: org, title: 'Send samples' })).toMatchObject({ status: 'pending', verification: 'unavailable' });
    const day = await svc.query.dayView(org, sanjay);
    expect(day.completed.map((t: { title: string }) => t.title).sort()).toEqual(['Prepare price list', 'Update or close deal: Caps order']);
    expect(day.unableToVerify.map((t: { title: string }) => t.title).sort()).toEqual(['Meeting: Standup', 'Send samples']);
  }));

  it('lets only the employee add a reason, which never changes the task, and exposes no manual write route', guard(async () => {
    const t = await conn.collection('work_tasks').findOne({ organizationId: org, sourceType: 'email_reply_owed' });
    const id = t!._id.toString();
    const before = await conn.collection('work_tasks').findOne({ _id: t!._id });
    await svc.controller.submitReason(employee(), id, { reason: 'Customer did not answer the call.' });
    await expect(svc.controller.submitReason(manager(), id, { reason: 'Manager override' })).rejects.toThrow(/assigned to/);
    await expect(svc.controller.submitReason({ ...employee(), organizationId: new Types.ObjectId().toString() }, id, { reason: 'Other org' })).rejects.toThrow(/not found/i);
    const after = await conn.collection('work_tasks').findOne({ _id: t!._id });
    expect(after).toEqual(before);
    const history = await svc.controller.history(manager(), id);
    expect(history.reasons.map((r: { reason: string }) => r.reason)).toEqual(['Customer did not answer the call.']);
    expect(history.events.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['created', 'reason_submitted']));

    // The retired legacy To-Do status endpoint refuses everyone.
    expect(() => svc.legacyTasks.updateStatus()).toThrow(/cannot be changed by hand/);
    // No route lets anyone create, edit, complete, verify, delete or force-sync a generated task or report.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const instance = app!.getHttpAdapter().getInstance() as any;
    const stack = instance._router?.stack ?? instance.router?.stack ?? [];
    const routes: string[] = stack
      .filter((l: { route?: unknown }) => l.route)
      .map((l: { route: { path: string; methods: Record<string, boolean> } }) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
    expect(routes.length).toBeGreaterThan(0);
    const work = routes.filter((r) => r.includes('/work-automation/') && !r.includes('/work-automation/admin/'));
    expect(work.filter((r) => !r.startsWith('GET ')).sort()).toEqual(['POST /work-automation/sync/me', 'POST /work-automation/tasks/:id/reason']);
    expect(routes.some((r) => /^(PUT|PATCH|DELETE) \/work-automation\/(tasks|eod)/.test(r))).toBe(false);
  }));

  it('generates one EOD per eligible employee per day (including a zero-assignment one) and delivers exactly once', guard(async () => {
    const sent: { to: string; from: string; channel: string }[] = [];
    svc.delivery.useTransports([
      { channel: 'gmail', send: async () => ({ ok: false, error: 'Gmail is not connected' }) },
      { channel: 'outlook', send: async ({ to, senderUserId }: { to: string; senderUserId: string }) => (sent.push({ to, from: senderUserId, channel: 'outlook' }), { ok: true }) },
      { channel: 'smtp', send: async () => ({ ok: false, error: 'unused' }) },
    ]);
    const result = await svc.scheduler.runEodForOrganization(org, { force: true });
    // Sanjay (tracked work) and Boss (a manager with nothing assigned) both get a report.
    expect(result.generated).toBe(2);
    expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org })).toBe(2);

    const report = await conn.collection('work_eod_reports').findOne({ organizationId: org, userId: sanjay });
    expect(report).toMatchObject({ status: 'generated', managerId: boss, summary: 'Narrative from verified records.' });
    expect(report!.sections.completed.map((c: { title: string }) => c.title).sort()).toEqual(['Prepare price list', 'Update or close deal: Caps order']);
    expect(report!.sections.unableToVerify.map((c: { title: string }) => c.title).sort()).toEqual(['Meeting: Standup', 'Send samples']);
    expect(report!.sections.platforms.map((p: { platform: string }) => p.platform)).toEqual(expect.arrayContaining(['haive', 'hoops', 'outlook']));
    // The reason is shown with the report, from its own store; the report itself was not rewritten.
    const detail = await svc.controller.myEod(employee(), { date: report!.date });
    expect(detail.report.reasons.map((r: { reason: string }) => r.reason)).toEqual(['Customer did not answer the call.']);
    expect(detail.report.sections.pending.map((p: { title: string }) => p.title)).toContain('Reply to Asha: Need a quote');
    // Both the employee and the manager were told in-app.
    const notes = await conn.collection('notifications').find({ source: 'work-eod' }).toArray();
    expect(notes.map((n) => n.userId)).toEqual(expect.arrayContaining([sanjay, boss]));
    expect(report!.sections.completed.every((c: { evidence?: unknown }) => !!c.evidence)).toBe(true);
    expect(report!.sections.assessment).toMatchObject({ headline: 'worked', syncHealth: 'ok' });

    // The zero-assignment employee: a real report that says so and does not read as an idle person.
    const empty = await conn.collection('work_eod_reports').findOne({ organizationId: org, userId: boss });
    expect(empty!.sections.assessment).toMatchObject({ headline: 'no_assigned_work', assignedWork: false, completedWork: false, syncHealth: 'ok' });
    expect(empty!.sections.counts).toEqual({ completed: 0, pending: 0, overdue: 0, blocked: 0, awaitingVerification: 0, unableToVerify: 0 });

    // Sanjay's copy goes to him and to Boss; Boss's own copy goes to Boss only (nobody above him).
    const pairs = sent.map((s) => `${s.from === sanjay ? 'sanjay' : 'boss'}->${s.to}`).sort();
    expect(pairs).toEqual(['boss->boss@pantheras.io', 'sanjay->boss@pantheras.io', 'sanjay->sanjay@pantheras.io']);

    // Running again changes nothing: no new report, no second email.
    const again = await svc.scheduler.runEodForOrganization(org, { force: true });
    expect(again.generated).toBe(0);
    expect(sent).toHaveLength(3);
    expect(await conn.collection('work_eod_reports').countDocuments({ organizationId: org })).toBe(2);
    const deliveries = await conn.collection('work_eod_deliveries').find({ organizationId: org }).toArray();
    expect(deliveries.filter((d) => d.status === 'sent')).toHaveLength(3);
    expect(deliveries.find((d) => d.employeeId === boss && d.role === 'manager')).toMatchObject({ status: 'skipped', skippedReason: 'no_manager_configured' });
  }));

  it('keeps organizations apart', guard(async () => {
    const otherOrg = new Types.ObjectId().toString();
    expect(await svc.query.dayView(otherOrg, sanjay)).toMatchObject({ counts: { open: 0, completed: 0 } });
    expect(await svc.access.canView({ sub: 'x', organizationId: otherOrg, roles: ['admin'], email: 'a@b.c' }, sanjay)).toBe(false);
  }));

  it('rejects reporting-manager loops through the real user service', guard(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { UsersService } = require('../users/users.service') as typeof import('../users/users.service');
    const users = app!.get(UsersService);
    await expect(users.assertValidReportingManager(org, boss, sanjay)).rejects.toThrow(/loop/);
    await expect(users.assertValidReportingManager(org, sanjay, boss)).resolves.toBeUndefined();
  }));
});
