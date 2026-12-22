import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model } from 'mongoose';
import { EmailSlaCalculatorService } from '../email-sla/email-sla-calculator.service';
import { EmailSlaEscalationService } from '../email-sla/email-sla-escalation.service';
import { EmailSlaPolicyService } from '../email-sla/email-sla-policy.service';
import { EmailSlaService } from '../email-sla/email-sla.service';
import { BusinessHoursConfig, BusinessHoursConfigSchema } from '../email-sla/schemas/business-hours-config.schema';
import { EmailEscalationRule, EmailEscalationRuleDocument, EmailEscalationRuleSchema } from '../email-sla/schemas/email-escalation-rule.schema';
import { EmailSlaEvent, EmailSlaEventDocument, EmailSlaEventSchema } from '../email-sla/schemas/email-sla-event.schema';
import { EmailSlaPolicy, EmailSlaPolicySchema } from '../email-sla/schemas/email-sla-policy.schema';
import { EmailSlaRecord, EmailSlaRecordDocument, EmailSlaRecordSchema } from '../email-sla/schemas/email-sla-record.schema';
import { EmailIntelligenceService } from './email-intelligence.service';
import { actionStatusMatch, deriveActionStatus, EMAIL_ACTION_STATUSES, EmailActionStatus, isOverdue } from './email-response-state';
import { EmailIntelligenceItem, EmailIntelligenceItemDocument, EmailIntelligenceItemSchema } from './schemas/email-intelligence-item.schema';

// What has to happen with an email is decided from whether a person owes it an
// answer — never from whether the AI wrote a draft. The bug this pins: every
// type the AI does not draft for (an escalation first of all) was stored as "no
// action required" and disappeared from everybody's queue.
const PREFIX = `jest-action-status-${Date.now()}`;
const NOW = new Date('2026-09-24T10:00:00Z');
const owed = { status: 'pending', expectedNextAction: 'company_reply' };

const CASES: { name: string; item: Record<string, unknown>; expected: EmailActionStatus }[] = [
  { name: 'owed, nothing drafted', item: owed, expected: 'NEEDS_RESPONSE' },
  { name: 'owed and unread by the AI', item: { ...owed, analysisState: 'pending', isRead: false }, expected: 'NEEDS_RESPONSE' },
  { name: 'the AI’s draft was discarded', item: { ...owed, aiStatus: 'validation_failed' }, expected: 'NEEDS_RESPONSE' },
  { name: 'a blank draft is not a draft', item: { ...owed, shouldDraft: true, draftReply: '  ' }, expected: 'NEEDS_RESPONSE' },
  { name: 'drafted, not approved', item: { ...owed, shouldDraft: true, aiStatus: 'draft_ready', draftReply: 'Hello' }, expected: 'DRAFT_AVAILABLE' },
  { name: 'approved, not sent', item: { ...owed, status: 'approved', shouldDraft: true, draftReply: 'Hello', finalDraftReply: 'Hello' }, expected: 'WAITING_FOR_APPROVAL' },
  { name: 'approved, sending failed', item: { ...owed, status: 'approved', shouldDraft: true, draftReply: 'Hello', finalDraftReply: 'Hello', sendError: '503' }, expected: 'NEEDS_RESPONSE' },
  { name: 'escalation without a draft', item: { ...owed, intent: 'escalation' }, expected: 'ESCALATED' },
  { name: 'escalation WITH a draft: the escalation comes first', item: { ...owed, intent: 'escalation', shouldDraft: true, draftReply: 'Hello' }, expected: 'ESCALATED' },
  { name: 'escalation stored by the old code', item: { status: 'pending', intent: 'escalation', expectedNextAction: 'no_action_required', aiStatus: 'no_reply_needed' }, expected: 'ESCALATED' },
  { name: 'drafted but escalated for being late', item: { ...owed, shouldDraft: true, draftReply: 'Hello', slaEscalatedAt: NOW }, expected: 'ESCALATED' },
  { name: 'escalation answered', item: { ...owed, intent: 'escalation', externalReplyDetectedAt: NOW }, expected: 'RESOLVED' },
  { name: 'escalation closed by a person', item: { ...owed, status: 'rejected', intent: 'escalation' }, expected: 'RESOLVED' },
  { name: 'answered', item: { ...owed, sentAt: NOW }, expected: 'RESOLVED' },
  { name: 'answered with a question', item: { ...owed, sentAt: NOW, replyAwaitsCustomer: true }, expected: 'WAITING_FOR_CUSTOMER' },
  { name: 'waiting on the customer', item: { status: 'pending', expectedNextAction: 'awaiting_customer' }, expected: 'WAITING_FOR_CUSTOMER' },
  { name: 'our own mail', item: { status: 'pending', expectedNextAction: 'awaiting_customer', fromRole: 'internal', intent: 'internal' }, expected: 'NO_ACTION_REQUIRED' },
  { name: 'a receipt', item: { status: 'pending', intent: 'payment', expectedNextAction: 'no_action_required', aiStatus: 'no_reply_needed' }, expected: 'NO_ACTION_REQUIRED' },
  { name: 'approved as needing no reply', item: { status: 'approved', shouldDraft: false, expectedNextAction: 'no_action_required', aiStatus: 'no_reply_needed' }, expected: 'RESOLVED' },
  { name: 'deleted in Outlook', item: { ...owed, mailboxRemovedAt: NOW }, expected: 'RESOLVED' },
];

describe('email action status and response times (real Mongo)', () => {
  let connection: Connection;
  let items: Model<EmailIntelligenceItemDocument>;
  let records: Model<EmailSlaRecordDocument>;
  let events: Model<EmailSlaEventDocument>;
  let rules: Model<EmailEscalationRuleDocument>;
  let sla: EmailSlaService;
  let escalation: EmailSlaEscalationService;
  let inbox: EmailIntelligenceService;
  let verdict: Record<string, unknown> | Error;
  const notify = jest.fn(async (..._args: unknown[]) => undefined);
  const settings: Record<string, unknown> = { 'emailSla.enabled': true, 'emailSla.escalationEnabled': true };
  let n = 0;

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const ref = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        MongooseModule.forFeature([
          { name: EmailIntelligenceItem.name, schema: EmailIntelligenceItemSchema },
          { name: EmailSlaRecord.name, schema: EmailSlaRecordSchema },
          { name: EmailSlaEvent.name, schema: EmailSlaEventSchema },
          { name: EmailSlaPolicy.name, schema: EmailSlaPolicySchema },
          { name: BusinessHoursConfig.name, schema: BusinessHoursConfigSchema },
          { name: EmailEscalationRule.name, schema: EmailEscalationRuleSchema },
        ]),
      ],
    }).compile();
    items = ref.get(getModelToken(EmailIntelligenceItem.name));
    records = ref.get(getModelToken(EmailSlaRecord.name));
    events = ref.get(getModelToken(EmailSlaEvent.name));
    rules = ref.get(getModelToken(EmailEscalationRule.name));
    connection = items.db;
    const config = { get: (key: string) => settings[key] };
    const policies = new EmailSlaPolicyService(ref.get(getModelToken(EmailSlaPolicy.name)), ref.get(getModelToken(BusinessHoursConfig.name)));
    sla = new EmailSlaService(records, events, new EmailSlaCalculatorService(), policies, config as never);
    const users = { findById: async () => ({ name: 'Sam' }), findAll: async () => [] };
    escalation = new EmailSlaEscalationService(records, events, rules, { create: notify } as never, users as never, config as never, sla);
    inbox = new EmailIntelligenceService(
      items,
      {} as never,
      { create: notify } as never,
      {} as never,
      {} as never,
      users as never,
      {} as never,
      {} as never,
      config as never,
      sla,
      {} as never,
    );
    jest.spyOn(inbox as unknown as { callAnalyze: () => Promise<unknown> }, 'callAnalyze').mockImplementation(async () => {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    });
  });

  afterAll(async () => {
    const mine = { organizationId: { $regex: `^${PREFIX}` } };
    await Promise.all([items.deleteMany(mine), records.deleteMany(mine), events.deleteMany(mine), rules.deleteMany(mine)]);
    await connection.close();
  });

  const noCrm = { exactEmails: new Set(), domains: new Set(), businessNamesForFuzzy: [], emailToGroupKey: new Map(), domainToGroupKey: new Map(), groups: new Map() };
  const base = (org: string) => ({
    organizationId: org,
    userId: `${org}-user`,
    mailboxEmail: 'me@ours.com',
    externalMessageId: `${org}-${(n += 1)}`,
    receivedAt: NOW,
    fromAddress: 'customer@example.com',
    intent: 'existing_customer',
    priority: 'high',
    urgency: 'medium',
    sentiment: 'neutral',
    recommendedAction: 'x',
    shouldDraft: false,
    deterministicInput: {},
    result: {},
  });
  const until = async <T>(read: () => PromiseLike<T>): Promise<NonNullable<T>> => {
    for (let i = 0; i < 200; i += 1) {
      const value = await read();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('It did not happen.');
  };
  const arrives = async (org: string, ai: Record<string, unknown> | Error, receivedAt = new Date()) => {
    verdict = ai;
    n += 1;
    const email = { id: `${org}-${n}`, subject: 'Your order', from: 'customer@example.com', to: ['me@ours.com'], receivedAt: receivedAt.toISOString(), preview: 'Hello', isRead: false, importance: 'normal', conversationId: `${org}-c${n}` };
    return (await inbox.analyzeAndCreate(org, `${org}-user`, 'me@ours.com', email as never, noCrm as never))!;
  };
  const ai = (over: Record<string, unknown>) => ({ intent: 'existing_customer', priority: 'high', urgency: 'high', sentiment: 'neutral', recommendedAction: 'Call them.', shouldDraft: false, draftReply: null, ...over });

  it.each(CASES)('$name -> $expected', ({ item, expected }) => {
    expect(deriveActionStatus(item)).toBe(expected);
  });

  it('the filters and the badges find exactly what the function says, and every email has one status', async () => {
    const org = `${PREFIX}-filters`;
    const expected = new Map<string, EmailActionStatus>();
    for (const c of CASES) expected.set((await items.create({ ...base(org), ...c.item })).externalMessageId, c.expected);
    const found: string[] = [];
    for (const action of EMAIL_ACTION_STATUSES) {
      const rows = await items.find({ $and: [{ organizationId: org }, actionStatusMatch(action)] });
      for (const row of rows) {
        expect([action, row.externalMessageId]).toEqual([expected.get(row.externalMessageId), row.externalMessageId]);
        expect(row.actionStatus).toBe(action);
        found.push(row.externalMessageId);
      }
    }
    expect(found.sort()).toEqual([...expected.keys()].sort());

    const { actions, categories } = await inbox.counts(`${org}-user`);
    for (const action of EMAIL_ACTION_STATUSES) expect(actions[action]).toBe(CASES.filter((c) => c.expected === action).length);
    // The older category badge knows an escalation is still waiting too.
    expect(categories.needs_response).toBe(CASES.filter((c) => ['NEEDS_RESPONSE', 'DRAFT_AVAILABLE', 'WAITING_FOR_APPROVAL', 'ESCALATED'].includes(c.expected)).length);
  });

  it('an escalation the AI (rightly) does not draft for is waiting for a person, with its response time running', async () => {
    const org = `${PREFIX}-escalation`;
    const item = await arrives(org, ai({ intent: 'escalation' }));
    expect(item).toMatchObject({ responseStatus: 'needs_response', actionStatus: 'ESCALATED', shouldDraft: false });
    expect(item.aiStatus).toBeUndefined();
    const record = await until(() => records.findOne({ emailId: item._id.toString() }));
    expect(record.status).toBe('PENDING');
    const shown = await until(() => items.findOne({ _id: item._id, slaDueAt: { $exists: true } }));
    expect(shown.slaDueAt).toEqual(record.slaDueAt);
  });

  it('a payment question waits for a person when the AI says one is needed; a receipt does not', async () => {
    const org = `${PREFIX}-payment`;
    expect((await arrives(org, ai({ intent: 'payment', humanActionRequired: true }))).actionStatus).toBe('NEEDS_RESPONSE');
    expect((await arrives(org, ai({ intent: 'payment', humanActionRequired: false }))).actionStatus).toBe('NO_ACTION_REQUIRED');
  });

  it('when the AI fails the email is still waiting, unread or not, and its response time runs', async () => {
    const org = `${PREFIX}-failed`;
    const item = await arrives(org, new Error('connect ECONNREFUSED'));
    expect(item).toMatchObject({ actionStatus: 'NEEDS_RESPONSE', analysisState: 'pending', isRead: false });
    await until(() => records.findOne({ emailId: item._id.toString(), status: 'PENDING' }));
  });

  it('a discarded draft leaves the email with a person', async () => {
    const item = await arrives(`${PREFIX}-discarded`, ai({ shouldDraft: true, draftReply: 'Hi us', draftWrittenFromOurPerspective: false }));
    expect(item).toMatchObject({ actionStatus: 'NEEDS_RESPONSE', expectedNextAction: 'company_reply', aiStatus: 'validation_failed' });
    expect(item.draftReply).toBeUndefined();
  });

  it('an overdue email is escalated once, ahead of its draft, and stops being overdue when it is closed', async () => {
    const org = `${PREFIX}-overdue`;
    await rules.create({ organizationId: org, priority: 'high', escalationLevel: 1, delayMinutes: 0, notifyAssignedUser: true, enabled: true });
    const item = await arrives(org, ai({ shouldDraft: true, draftReply: 'Hi', draftWrittenFromOurPerspective: true }), new Date(Date.now() - 10 * 24 * 60 * 60_000));
    expect(item.actionStatus).toBe('DRAFT_AVAILABLE');
    await until(() => items.findOne({ _id: item._id, slaDueAt: { $exists: true } }));
    expect((await inbox.counts(`${org}-user`)).overdue).toBe(1);

    notify.mockClear();
    await escalation.scanForBreachesAndEscalations();
    await escalation.scanForBreachesAndEscalations();
    const late = (await items.findById(item._id))!;
    expect(late).toMatchObject({ actionStatus: 'ESCALATED', overdue: true });
    expect(late.slaEscalatedAt).toBeInstanceOf(Date);
    expect(notify.mock.calls.filter((c) => c[2] === org)).toHaveLength(1);
    expect((await sla.getDashboard(org)).openOverdue).toBe(1);
    expect(await inbox.list(`${org}-user`, { action: 'ESCALATED', overdue: true })).toHaveLength(1);

    await inbox.reject(`${org}-user`, item._id.toString(), 'Duplicate');
    await until(() => items.findOne({ _id: item._id, slaDueAt: { $exists: false } }));
    expect((await sla.getDashboard(org)).openOverdue).toBe(0);
    expect((await items.findById(item._id))!.actionStatus).toBe('RESOLVED');
  });

  it('a response that is not due yet is not counted as overdue', async () => {
    const org = `${PREFIX}-not-due`;
    const item = await arrives(org, ai({ intent: 'escalation' }));
    await until(() => records.findOne({ emailId: item._id.toString() }));
    expect((await sla.getDashboard(org)).openOverdue).toBe(0);
    expect(isOverdue({ ...owed, slaDueAt: new Date(NOW.getTime() + 1) }, NOW)).toBe(false);
    expect(isOverdue({ ...owed, slaDueAt: new Date(NOW.getTime() - 1) }, NOW)).toBe(true);
    expect(isOverdue({ ...owed, sentAt: NOW, slaDueAt: new Date(NOW.getTime() - 1) }, NOW)).toBe(false);
  });
});
