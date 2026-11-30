import { ConflictException, ForbiddenException } from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ACTIONS, ActionsService } from './actions.service';
import { AGENT_RUNS, AgentRunsService } from './agent-runs.service';
import { BusinessRef } from './detectors';
import { INTELLIGENCE_EVENTS, IntelligenceEventsService, MAX_ATTEMPTS } from './events/intelligence-events.service';
import { Viewer } from './intelligence-access.service';
import { INSIGHTS, InsightsService } from './insights.service';
import { InsightDraft } from './insight.types';
import { IntelligenceOrchestratorService } from './orchestrator.service';
import { AgentFindings } from './signals.service';

// Haive's background intelligence end to end, on real Mongo: findings kept
// once per issue and closed when the condition clears, who sees what, the
// event inbox (retries, dead letters, one look per business), and the Action
// Center (prepared once, approved once, permission checked by the executor).
// The records the detectors read are stand-ins; detectors.spec.ts covers them.

const NOW = new Date('2026-11-28T06:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe('Haive intelligence (real Mongo)', () => {
  let connection: Connection;
  let insights: InsightsService;
  let actions: ActionsService;
  let runs: AgentRunsService;
  let events: IntelligenceEventsService;
  let orchestrator: IntelligenceOrchestratorService;
  const org = new Types.ObjectId().toString();
  const owner = new Types.ObjectId().toString();
  const staff = new Types.ObjectId().toString();
  const business: BusinessRef = { id: org, name: 'Spec Business', timeZone: 'Asia/Kolkata', currency: 'INR' };
  const as = (id: string, roles: string[]) => ({ sub: id, organizationId: org, roles, email: 'x@example.com' }) as JwtPayload;
  const ownerUser = as(owner, ['owner']);
  const staffUser = as(staff, ['user']);

  // Who sees what: the owner the whole business, staff only what is about them (TeamScope's rule, stood in).
  const access = {
    viewer: async (c: JwtPayload): Promise<Viewer> =>
      c.roles.includes('owner')
        ? { filter: { organizationId: { $in: [org] } }, wholeBusiness: true, organizationIds: [org], businessNames: new Map([[org, business.name]]) }
        : { filter: { organizationId: org, subjectUserId: c.sub }, wholeBusiness: false, organizationIds: [org], businessNames: new Map([[org, business.name]]) },
  };
  const notifier = { changed: jest.fn(async () => undefined) };
  const audit = { log: jest.fn(async () => undefined) };
  const giveTask = jest.fn(async (_c: JwtPayload, input: { assigneeId: string; title: string }) => ({ personName: 'Priya', title: input.title }));
  const runAction = jest.fn(async () => ({ id: 'x', type: 'create_task', status: 'done', summary: 'Task created: Follow up', at: new Date() }));
  let findings: (agents: string[]) => AgentFindings[];
  const signals = {
    businesses: async () => [business],
    business: async (id: string) => (id === org ? business : null),
    findings: jest.fn(async (_b: BusinessRef, agents: string[]) => findings(agents)),
  };

  const draft = (key: string, extra: Partial<InsightDraft> = {}): InsightDraft => ({
    kind: 'stalled_deals',
    agent: 'sales',
    key,
    priority: 'high',
    tone: 'risk',
    confidence: 0.75,
    title: `Finding ${key}`,
    whyItMatters: 'Because.',
    evidence: [],
    discussPrompt: 'Why?',
    suggestedActions: [{ kind: 'deal_follow_up_task', label: 'Follow-up task', params: { dealId: new Types.ObjectId().toString(), title: 'Follow up', dueDate: '2026-11-29' } }],
    fingerprint: 'a',
    ...extra,
  });
  const found = (agent: AgentFindings['agent'], list: InsightDraft[], ok = true): AgentFindings => ({ agent, ok, insights: list, read: 'stand-in records' });
  const statusOf = async (key: string) => (await insights.collection.findOne({ organizationId: org, key }))?.status;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({ imports: [MongooseModule.forRoot(uri)] }).compile();
    connection = moduleRef.get(getConnectionToken());
    insights = new InsightsService(connection, access as never);
    runs = new AgentRunsService(connection);
    events = new IntelligenceEventsService(connection);
    await Promise.all([insights.onModuleInit(), runs.onModuleInit(), events.onModuleInit()]);
    actions = new ActionsService(connection, access as never, insights, runs, notifier as never, audit as never, { giveTask } as never, { runAction } as never);
    await actions.onModuleInit();
    orchestrator = new IntelligenceOrchestratorService(connection, { get: () => 'true' } as never, signals as never, insights, actions, runs, notifier as never, events, access as never);
  });

  const clean = async () => {
    await Promise.all(
      [INSIGHTS, ACTIONS, AGENT_RUNS, INTELLIGENCE_EVENTS].map((c) => connection.collection(c).deleteMany({ organizationId: org })),
    );
    await connection.collection('ai_scan_locks').deleteMany({ _id: org as never });
  };
  beforeEach(async () => {
    await clean();
    jest.clearAllMocks();
    findings = () => [];
  });
  afterAll(async () => {
    await clean();
    await connection.close();
  });

  describe('findings', () => {
    it('keeps one record per issue, updates it when found again, and closes it when the condition clears', async () => {
      const first = await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      expect(first.created).toBe(1);
      const again = await insights.apply(business, [found('sales', [draft('k1', { title: 'Updated' })])], later(30));
      expect(again).toMatchObject({ created: 0, updated: 1, fresh: [] });
      expect(await insights.collection.countDocuments({ organizationId: org })).toBe(1);
      expect((await insights.collection.findOne({ organizationId: org, key: 'k1' }))?.title).toBe('Updated');

      const cleared = await insights.apply(business, [found('sales', [])], later(60));
      expect(cleared.resolved).toBe(1);
      expect(await statusOf('k1')).toBe('resolved');
    });

    it('never closes findings of an agent that could not read the records', async () => {
      await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      await insights.apply(business, [found('sales', [], false)], later(30));
      expect(await statusOf('k1')).toBe('open');
    });

    it('only closes kinds of the agents that looked (another agent’s findings stay)', async () => {
      await insights.apply(business, [found('sales', [draft('k1')]), found('employee', [draft('t1', { kind: 'overdue_follow_ups', agent: 'employee' })])], NOW);
      await insights.apply(business, [found('employee', [])], later(30));
      expect(await statusOf('k1')).toBe('open');
      expect(await statusOf('t1')).toBe('resolved');
    });

    it('brings a resolved issue back as new when it is found again', async () => {
      await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      await insights.apply(business, [found('sales', [])], later(30));
      const back = await insights.apply(business, [found('sales', [draft('k1')])], later(60));
      expect(back.reopened).toBe(1);
      expect(back.fresh.map((i) => i.key)).toEqual(['k1']);
      expect(await statusOf('k1')).toBe('open');
    });

    it('keeps a dismissed issue dismissed until it changes materially', async () => {
      const { fresh } = await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      await insights.dismiss(ownerUser, fresh[0].id);
      await insights.apply(business, [found('sales', [draft('k1')])], later(30));
      expect(await statusOf('k1')).toBe('dismissed');
      await insights.apply(business, [found('sales', [draft('k1', { fingerprint: 'b' })])], later(60));
      expect(await statusOf('k1')).toBe('open');
    });

    it('shows the owner everything and staff only what is about them, most important first', async () => {
      await insights.apply(
        business,
        [
          found('sales', [draft('biz', { priority: 'medium' })]),
          found('calls', [draft('call', { kind: 'call_review', agent: 'calls', subjectUserId: staff, priority: 'high' })]),
        ],
        NOW,
      );
      expect((await insights.list(ownerUser)).map((i) => i.key)).toEqual(['call', 'biz']);
      expect((await insights.list(staffUser)).map((i) => i.key)).toEqual(['call']);
      const businessWide = (await insights.collection.findOne({ organizationId: org, key: 'biz' }))!;
      await expect(insights.get(staffUser, businessWide._id.toString())).rejects.toThrow('Not found.');
    });

    it('keeps one answer per person as feedback', async () => {
      const { fresh } = await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      await insights.feedback(ownerUser, fresh[0].id, false, 'Already handled');
      const after = await insights.feedback(ownerUser, fresh[0].id, true, undefined);
      expect(after.feedback).toEqual([expect.objectContaining({ useful: true, by: owner })]);
    });
  });

  describe('orchestrator and events', () => {
    it('turns a burst of events for one business into one look, logs each agent’s run and prepares actions for important findings', async () => {
      findings = (agents) => agents.map((a) => found(a as AgentFindings['agent'], a === 'calls' ? [draft('call:1', { kind: 'call_review', agent: 'calls' })] : []));
      await events.publish({ organizationId: org, type: 'call.scored', idempotencyKey: 'spec-call-1' }, NOW);
      expect(await events.publish({ organizationId: org, type: 'call.scored', idempotencyKey: 'spec-call-1' }, NOW)).toBe(false); // the same event twice is one
      await events.publish({ organizationId: org, type: 'task.changed' }, NOW);

      expect(await orchestrator.processEvents(later(1))).toBe(2);
      expect(signals.findings).toHaveBeenCalledTimes(1);
      expect(signals.findings.mock.calls[0][1].sort()).toEqual(['calls', 'employee']);
      expect(await connection.collection(INTELLIGENCE_EVENTS).countDocuments({ organizationId: org, status: 'processed' })).toBe(2);

      const logged = await runs.recent([org]);
      expect(logged.map((r) => [r.agent, r.status]).sort()).toEqual([
        ['calls', 'succeeded'],
        ['employee', 'succeeded'],
      ]);
      expect(logged.find((r) => r.agent === 'calls')?.summary).toContain('1 new');
      // A high-priority finding with a suggested action has it prepared, waiting for approval.
      expect(await actions.list(ownerUser)).toHaveLength(1);
      expect(notifier.changed).toHaveBeenCalledWith(expect.objectContaining({ organizationId: org, reason: 'scan' }), expect.any(Array));
    });

    it('retries a failed look with backoff, then sets the event aside as dead', async () => {
      findings = (agents) => agents.map((a) => found(a as AgentFindings['agent'], [], false));
      await events.publish({ organizationId: org, type: 'task.changed', idempotencyKey: 'spec-fail' }, NOW);
      await orchestrator.processEvents(later(1));
      const retry = await connection.collection(INTELLIGENCE_EVENTS).findOne({ idempotencyKey: 'spec-fail' });
      expect(retry).toMatchObject({ status: 'pending', attempts: 1, lastError: 'No agent could read the records' });
      expect(retry!.availableAt.getTime()).toBeGreaterThan(Date.now());

      await connection.collection(INTELLIGENCE_EVENTS).updateOne({ idempotencyKey: 'spec-fail' }, { $set: { attempts: MAX_ATTEMPTS - 1, availableAt: NOW } });
      await orchestrator.processEvents(later(2));
      expect(await connection.collection(INTELLIGENCE_EVENTS).findOne({ idempotencyKey: 'spec-fail' })).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS });
    });

    it('lets only one server look at a business at a time', async () => {
      await connection.collection('ai_scan_locks').updateOne({ _id: org as never }, { $set: { until: later(5) } }, { upsert: true });
      const outcome = await orchestrator.scanBusiness(business, ['sales'], 'schedule', NOW);
      expect(outcome.ran).toBe(false);
      expect(signals.findings).not.toHaveBeenCalled();
      await connection.collection('ai_scan_locks').deleteOne({ _id: org as never });
      expect((await orchestrator.scanBusiness(business, ['sales'], 'schedule', NOW)).ran).toBe(true);
    });

    it('closes prepared actions when their issue clears before anyone approved them', async () => {
      findings = () => [found('sales', [draft('k1')])];
      await orchestrator.scanBusiness(business, ['sales'], 'schedule', NOW);
      expect(await actions.list(ownerUser)).toHaveLength(1);
      findings = () => [found('sales', [])];
      await orchestrator.scanBusiness(business, ['sales'], 'schedule', later(30));
      expect(await actions.list(ownerUser)).toHaveLength(0);
      expect((await actions.list(ownerUser, { status: 'history' }))[0]).toMatchObject({ status: 'expired' });
    });

    it('lets only owners and admins ask for a look now', async () => {
      await expect(orchestrator.requestScan(staffUser)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await orchestrator.requestScan(ownerUser, NOW)).toEqual({ queued: 1 });
    });
  });

  describe('actions', () => {
    const callFinding = () =>
      draft('call:9', {
        kind: 'call_review',
        agent: 'calls',
        subjectUserId: staff,
        suggestedActions: [{ kind: 'give_task', label: 'Ask Priya to go through the review', params: { assigneeId: staff, title: 'Go through the review', note: 'objection' } }],
      });

    it('prepares an action once, runs it once on approval, and records who approved it', async () => {
      const { fresh } = await insights.apply(business, [found('calls', [callFinding()])], NOW);
      const a = await actions.proposeFromInsight(fresh[0], 0, ownerUser);
      const again = await actions.proposeFromInsight(fresh[0], 0, ownerUser);
      expect(again.id).toBe(a.id);
      expect(a).toMatchObject({ level: 3, status: 'proposed', params: { assigneeId: staff, title: 'Go through the review', note: 'objection' } });

      const done = await actions.approve(ownerUser, a.id, { dueDate: '2026-12-01' });
      expect(done.status).toBe('done');
      expect(done.result?.summary).toBe('Task given to Priya: Go through the review');
      expect(done.decidedBy).toBe(owner);
      expect(done.audit.map((e) => e.event)).toEqual(['Prepared on request', 'Approved', 'Done']);
      expect(giveTask).toHaveBeenCalledWith(ownerUser, expect.objectContaining({ assigneeId: staff, dueDate: '2026-12-01', organizationId: org }));
      await expect(actions.approve(ownerUser, a.id)).rejects.toBeInstanceOf(ConflictException);
      expect(giveTask).toHaveBeenCalledTimes(1);
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai-action:give_task', statusCode: 200 }));
      expect((await insights.collection.findOne({ organizationId: org, key: 'call:9' }))?.lastAction?.summary).toBe('Task given to Priya: Go through the review');
    });

    it('records a failure in words when the executor refuses (the approver may not do it)', async () => {
      giveTask.mockRejectedValueOnce(new ForbiddenException('You can’t give tasks to that person.'));
      const { fresh } = await insights.apply(business, [found('calls', [callFinding()])], NOW);
      const a = await actions.proposeFromInsight(fresh[0], 0, ownerUser);
      const failed = await actions.approve(ownerUser, a.id);
      expect(failed).toMatchObject({ status: 'failed', error: 'You can’t give tasks to that person.' });
      expect((await runs.recent([org]))[0]).toMatchObject({ agent: 'action', status: 'failed' });
    });

    it('never shows staff a task their manager may give them, and lets nobody approve what they cannot see', async () => {
      const { fresh } = await insights.apply(business, [found('calls', [callFinding()])], NOW);
      const a = await actions.proposeFromInsight(fresh[0], 0);
      expect(await actions.list(staffUser)).toEqual([]);
      await expect(actions.approve(staffUser, a.id)).rejects.toThrow('Action not found.');
    });

    it('refuses restricted actions outright', async () => {
      const { fresh } = await insights.apply(
        business,
        [found('sales', [draft('k1', { suggestedActions: [{ kind: 'send_email' as never, label: 'Send it', params: { title: 'Hi' } }] })])],
        NOW,
      );
      await expect(actions.proposeFromInsight(fresh[0], 0, ownerUser)).rejects.toThrow('Send email to customers is restricted');
    });

    it('remembers a "not now" for the same situation', async () => {
      const { fresh } = await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      const a = await actions.proposeFromInsight(fresh[0], 0);
      await actions.reject(ownerUser, a.id, 'Handled by phone');
      const again = await actions.proposeFromInsight(fresh[0], 0);
      expect(again).toMatchObject({ id: a.id, status: 'rejected' });
    });

    it('runs a deal follow-up through the deal panel’s own action, once per action', async () => {
      const { fresh } = await insights.apply(business, [found('sales', [draft('k1')])], NOW);
      const a = await actions.proposeFromInsight(fresh[0], 0, ownerUser);
      const done = await actions.approve(ownerUser, a.id);
      expect(done.status).toBe('done');
      expect(runAction).toHaveBeenCalledWith(ownerUser, a.params.dealId, expect.objectContaining({ type: 'create_task', idempotencyKey: `ai-action:${a.id}`, title: 'Follow up' }));
    });
  });
});
