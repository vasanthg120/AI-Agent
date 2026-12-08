import { DEFAULT_AUTOMATION_CONFIG } from '../task-types';
import { matches } from '../testing/fake-model';
import { CalendarTaskAdapter, graphInstant } from './calendar-task.adapter';
import { HaiveTaskAdapter } from './haive-task.adapter';
import { RecordReader } from './task-source-adapter';

const NOW = new Date('2026-11-24T10:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

class FakeReader extends RecordReader {
  data: Record<string, Record<string, unknown>[]> = {};
  async find(collection: string, filter: Record<string, unknown>) {
    return (this.data[collection] ?? []).filter((d) => matches(d, filter)) as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}

const ctx = (userId?: string) => ({ organizationId: 'org1', userId, now: NOW, config: { ...DEFAULT_AUTOMATION_CONFIG }, timezone: 'UTC' });
const BOSS = 'b'.repeat(24);

describe('HaiveTaskAdapter (Haive CRM tasks)', () => {
  let reader: FakeReader;
  beforeEach(() => {
    reader = new FakeReader();
    reader.data.customer_tasks = [
      { _id: 't1', organizationId: 'org1', assigneeId: 'u1', title: 'Prepare price list', status: 'open', priority: 'high', createdBy: BOSS, createdByName: 'Boss', dueDate: new Date('2026-11-24T18:00:00Z'), customerKeys: [] },
      { _id: 't2', organizationId: 'org1', assigneeId: 'u1', title: 'Started work', status: 'open', priority: 'normal', startedAt: ago(3600_000), customerKeys: ['c1'] },
      { _id: 't3', organizationId: 'org1', assigneeId: 'u1', title: 'Closed by manager', status: 'done', completedBy: BOSS, completedAt: ago(1000) },
      { _id: 't4', organizationId: 'org1', assigneeId: 'u1', title: 'Ticked off by self', status: 'done', completedBy: 'u1', completedAt: ago(1000) },
      { _id: 't5', organizationId: 'org1', assigneeId: 'u1', title: 'Closed by automation', status: 'done', completedBy: 'system:follow-up', completedAt: ago(1000), automation: { closedReason: 'customer replied' } },
      { _id: 't6', organizationId: 'org1', assigneeId: 'u2', title: 'Someone else', status: 'open' },
      { _id: 't7', organizationId: 'org2', assigneeId: 'u1', title: 'Other org', status: 'open' },
      { _id: 't8', organizationId: 'org1', title: 'Unassigned customer task', status: 'open' },
      { _id: 't9', organizationId: 'org1', assigneeId: 'u1', title: 'Old done', status: 'done', completedBy: BOSS, completedAt: ago(10 * 86400_000) },
    ];
  });

  it('collects only this employee\'s tasks of this organization, with the source\'s own state', async () => {
    const res = await new HaiveTaskAdapter(reader).collect(ctx('u1'));
    const byId = new Map(res.tasks.map((t) => [t.sourceRecordId, t]));
    expect([...byId.keys()].sort()).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(byId.get('t1')).toMatchObject({ state: 'open', workState: 'pending', priority: 'high', sourcePlatform: 'haive', assignedTo: 'u1' });
    expect(byId.get('t1')!.description).toContain('Given by Boss');
    expect(byId.get('t2')).toMatchObject({ state: 'open', workState: 'in_progress', priority: 'medium', sourceUrl: '/customers' });
  });

  it('accepts completion from someone else or the system, never the assignee\'s own tick', async () => {
    const res = await new HaiveTaskAdapter(reader).collect(ctx('u1'));
    const byId = new Map(res.tasks.map((t) => [t.sourceRecordId, t]));
    expect(byId.get('t3')).toMatchObject({ state: 'closed', closure: { kind: 'completed', evidence: { type: 'source_status', verifiedBy: BOSS } } });
    expect(byId.get('t5')).toMatchObject({ state: 'closed', closure: { kind: 'completed', evidence: { detail: 'Closed by Haive automation: customer replied.' } } });
    expect(byId.get('t4')).toMatchObject({ state: 'open' });
    expect(byId.get('t4')!.unverifiable).toMatch(/no independent evidence/);
  });

  it('organization-wide it covers every assignee but never unassigned tasks', async () => {
    const res = await new HaiveTaskAdapter(reader).collect(ctx());
    expect(res.tasks.map((t) => t.sourceRecordId).sort()).toEqual(['t1', 't2', 't3', 't4', 't5', 't6']);
  });
});

describe('CalendarTaskAdapter (Microsoft calendar)', () => {
  let reader: FakeReader;
  let ai: { meetings: jest.Mock };
  beforeEach(() => {
    reader = new FakeReader();
    reader.data.users = [
      { _id: 'u1', organizationId: 'org1', active: true },
      { _id: 'u2', organizationId: 'org1', active: true },
      { _id: 'u3', organizationId: 'org1', active: true },
      { _id: 'x1', organizationId: 'org2', active: true },
    ];
    reader.data.outlook_connections = [
      { userId: 'u1', isActive: true, status: 'connected', email: 'u1@x.io' },
      { userId: 'u2', isActive: true, status: 'needs_reauth', email: 'u2@x.io' },
      { userId: 'x1', isActive: true, status: 'connected' },
    ];
    ai = {
      meetings: jest.fn(async () => ({
        connected: true,
        meetings: [
          { id: 'e1', title: 'Past standup', start: '2026-11-24T05:00:00.0000000', end: '2026-11-24T05:15:00.0000000', response: 'accepted' },
          { id: 'e2', title: 'Now', start: '2026-11-24T09:30:00.0000000', end: '2026-11-24T10:30:00.0000000', response: 'organizer' },
          { id: 'e3', title: 'Later', start: '2026-11-24T14:00:00.0000000', end: '2026-11-24T15:00:00.0000000', response: 'tentativelyAccepted' },
          { id: 'e4', title: 'Declined', start: '2026-11-24T16:00:00.0000000', end: '2026-11-24T17:00:00.0000000', response: 'declined' },
        ],
      })),
    };
  });

  it('reads Graph times as UTC', () => {
    expect(graphInstant('2026-11-24T05:00:00.0000000')?.toISOString()).toBe('2026-11-24T05:00:00.000Z');
    expect(graphInstant('2026-11-24T05:00:00+05:30')?.toISOString()).toBe('2026-11-23T23:30:00.000Z');
    expect(graphInstant('junk')).toBeUndefined();
  });

  it('turns today\'s meetings into tasks; an ended meeting is unable to verify, never completed; a declined one is withdrawn', async () => {
    const res = await new CalendarTaskAdapter(reader, ai as never).collect(ctx());
    // Only u1's calendar is read: u2 must reconnect, x1 is another organization, u3 has none.
    expect(ai.meetings).toHaveBeenCalledTimes(1);
    expect(ai.meetings.mock.calls[0][1]).toBe('u1');
    const byId = new Map(res.tasks.map((t) => [t.sourceRecordId, t]));
    expect(byId.get('u1:e1')).toMatchObject({ state: 'open', title: 'Meeting: Past standup' });
    expect(byId.get('u1:e1')!.unverifiable).toMatch(/does not record attendance/);
    expect(byId.get('u1:e2')).toMatchObject({ state: 'open', workState: 'in_progress' });
    expect(byId.get('u1:e3')).toMatchObject({ state: 'open', workState: 'pending' });
    expect(byId.get('u1:e4')).toMatchObject({ state: 'closed', closure: { kind: 'withdrawn' } });
    expect(res.tasks.some((t) => t.state === 'closed' && t.closure?.kind === 'completed')).toBe(false);
    expect(res.unverified).toEqual([expect.objectContaining({ userId: 'u2' })]);
  });

  it('a calendar that fails to read is reported, not silently empty', async () => {
    ai.meetings.mockRejectedValueOnce(new Error('Graph 503'));
    const res = await new CalendarTaskAdapter(reader, ai as never).collect(ctx('u1'));
    expect(res.complete).toBe(false);
    expect(res.unverified).toEqual([expect.objectContaining({ userId: 'u1' })]);
  });

  it('reports each person\'s calendar connection', async () => {
    const a = new CalendarTaskAdapter(reader, ai as never);
    expect((await a.connection('org1', 'u1')).state).toBe('connected');
    expect((await a.connection('org1', 'u2')).state).toBe('needs_reauth');
    expect((await a.connection('org1', 'u3')).state).toBe('not_connected');
  });
});
