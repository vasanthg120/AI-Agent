// The cost view's figures on a real MongoDB, checked against the same sums done
// here in plain code: the database groups the calls once and adds the groups up,
// and that must give what grouping the calls directly would. Also: one
// organization never sees another's calls, late and corrected rows appear in the
// next read, and the shared cache and join limit behave.
//
// Uses its own database on the server MONGO_URI names, and drops it. Skipped
// when no MongoDB answers.

import mongoose, { Connection, Types } from 'mongoose';
import { mongoReachable } from '../../test/mongo-reachable';
import { CostAnalyticsService } from './cost-analytics.service';
import { cacheKey, MonitoringData, round } from './monitoring.data';

/* eslint-disable @typescript-eslint/no-explicit-any */
const server = (process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/agent').replace(/\/[^/?]*(\?.*)?$/, '');
const DB_NAME = `haive_cost_breakdown_test_${process.pid}`;

const orgA = String(new Types.ObjectId());
const orgB = String(new Types.ObjectId());
const FROM = '2026-09-20T00:00:00.000Z';
const TO = '2026-11-20T00:00:00.000Z';

/** Rows of every awkward shape the collection holds. */
function calls(count: number) {
  let s = 12345;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const pick = <T>(items: T[]) => items[Math.floor(rnd() * items.length)];
  return Array.from({ length: count }, (_, i) => {
    const row: Record<string, any> = {
      kind: 'llm',
      requestId: `r${Math.floor(i / 3)}`,
      organizationId: pick([orgA, orgA, orgB]),
      userId: pick(['u1', 'u2', 'u3', '', null]),
      provider: pick(['anthropic', 'anthropic', 'groq', null]),
      model: pick(['claude-sonnet-4-6', 'claude-haiku-4-5', null]),
      inputTokens: Math.floor(rnd() * 4000),
      outputTokens: Math.floor(rnd() * 400),
      cacheReadInputTokens: pick([0, 100, undefined]),
      cacheCreationInputTokens: pick([0, 50, undefined]),
      reasoningTokens: pick([null, 12]),
      costUsd: pick([null, Math.round(rnd() * 1e5) / 1e6]),
      success: pick([true, true, true, false, undefined]),
      delegationDepth: pick([null, 0, 1, 2, undefined]),
      // Straddles two month ends.
      occurredAt: new Date(Date.parse(FROM) + Math.floor(rnd() * (Date.parse(TO) - Date.parse(FROM)))),
    };
    if (i % 11 === 0) row.inputTokens = row.outputTokens = 0;
    for (const key of Object.keys(row)) if (row[key] === undefined) delete row[key];
    return row;
  });
}

function expected(rows: any[], key: (r: any) => string) {
  const groups = new Map<string, any>();
  for (const r of rows) {
    const g = groups.get(key(r)) ?? {
      calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0,
      reasoningTokens: 0, providerCostUsd: 0, unpricedCalls: 0, callsWithoutUsage: 0,
    };
    g.calls += 1;
    g.failedCalls += r.success === false ? 1 : 0;
    g.inputTokens += r.inputTokens ?? 0;
    g.outputTokens += r.outputTokens ?? 0;
    g.cacheReadInputTokens += r.cacheReadInputTokens ?? 0;
    g.cacheWriteInputTokens += r.cacheCreationInputTokens ?? 0;
    g.reasoningTokens += r.reasoningTokens ?? 0;
    g.providerCostUsd += r.costUsd ?? 0;
    g.unpricedCalls += (r.costUsd ?? null) === null ? 1 : 0;
    g.callsWithoutUsage += (r.inputTokens ?? 0) + (r.outputTokens ?? 0) === 0 ? 1 : 0;
    groups.set(key(r), g);
  }
  return Object.fromEntries(
    [...groups].map(([k, g]) => [k, { ...g, providerCostUsd: round(g.providerCostUsd), totalTokens: g.inputTokens + g.outputTokens }]),
  );
}

/** The service's rows, keyed and without their labels. */
function actual(items: any[], key: (r: any) => string, labels: string[]) {
  return Object.fromEntries(
    items.map((item) => {
      const figures = { ...item };
      for (const label of [...labels, '_id']) delete figures[label];
      return [key(item), figures];
    }),
  );
}

const suite = mongoReachable(server) ? describe : describe.skip;

suite('cost view figures (real MongoDB)', () => {
  let db: Connection;
  let rows: any[];
  const service = () => new CostAnalyticsService(new MonitoringData(db));
  const view = (extra: Record<string, unknown> = {}) => service().summary({ from: FROM, to: TO, ...extra } as never) as Promise<any>;

  beforeAll(async () => {
    db = await mongoose.createConnection(`${server}/${DB_NAME}`).asPromise();
    await db.dropDatabase();
    rows = calls(3000);
    await db.collection('agent_executions').insertMany(rows.map((r) => ({ ...r })));
    await db.collection('agent_executions').insertOne({ kind: 'tool', organizationId: orgA, occurredAt: new Date(FROM) });
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await db?.close();
  });

  const day = (r: any) => r.occurredAt.toISOString().slice(0, 10);
  const level = (r: any) => ((r.delegationDepth ?? 0) > 0 ? 'sub_agent' : 'parent');

  it.each([
    ['across the platform', {}],
    ['for one organization', { organizationId: orgB }],
  ])('every breakdown matches the sums done directly, %s', async (_label, filter: Record<string, string>) => {
    const mine = rows.filter((r) => !filter.organizationId || r.organizationId === filter.organizationId);
    const body = await view(filter);

    const { key: _key, ...totals } = body.totals;
    expect(totals).toEqual(expected(mine, () => 'all').all);
    const cases: [any[], (item: any) => string, (r: any) => string, string[]][] = [
      [body.byProvider, (i) => i.provider, (r) => r.provider ?? 'unknown', ['provider']],
      [body.byModel, (i) => `${i.provider}/${i.model}`, (r) => `${r.provider ?? 'unknown'}/${r.model ?? 'unknown'}`, ['provider', 'model']],
      [body.byOrganization, (i) => i.organizationId, (r) => r.organizationId ?? '', ['organizationId', 'organizationName']],
      [body.byUser, (i) => i.userId, (r) => r.userId ?? '', ['userId', 'userName']],
      [body.daily, (i) => i.date, day, ['date']],
      [body.monthly, (i) => i.month, (r) => day(r).slice(0, 7), ['month']],
      [body.byExecutionLevel, (i) => i.level, level, ['level']],
    ];
    for (const [items, itemKey, rowKey, labels] of cases) {
      // A missing user and a null one are shown as one empty key by the view.
      if (labels[0] === 'userId') {
        expect(items.reduce((sum, i) => sum + i.calls, 0)).toBe(mine.length);
        const named = (list: Record<string, unknown>) => Object.fromEntries(Object.entries(list).filter(([k]) => k));
        expect(named(actual(items, itemKey, labels))).toEqual(named(expected(mine, rowKey)));
        continue;
      }
      expect(actual(items, itemKey, labels)).toEqual(expected(mine, rowKey));
    }
    const { key: _failedKey, ...failed } = body.failedCallUsage;
    expect(failed).toEqual(expected(mine.filter((r) => r.success === false), () => 'all').all);
    // Parent and sub-agent calls are each counted once: the levels add up to the total.
    expect(body.byExecutionLevel.reduce((sum: number, i: any) => sum + i.calls, 0)).toBe(totals.calls);
    expect(body.monthly.length).toBe(3);
    if (filter.organizationId) expect(body.byOrganization.map((o: any) => o.organizationId)).toEqual([orgB]);
  });

  it('answers an empty range with no figures', async () => {
    const body = await service().summary({ from: '2020-01-01T00:00:00Z', to: '2020-01-02T00:00:00Z' } as never) as any;
    expect([body.totals, body.failedCallUsage, body.byProvider, body.daily]).toEqual([null, null, [], []]);
  });

  it('includes a late row and a correction in the next read, once each', async () => {
    const before = (await view({ organizationId: orgA })).totals;
    const late = { kind: 'llm', requestId: 'late', organizationId: orgA, provider: 'anthropic', inputTokens: 1000, outputTokens: 10, costUsd: 0.5, success: true, occurredAt: new Date('2026-09-21T00:00:00Z') };
    const { insertedId } = await db.collection('agent_executions').insertOne(late);
    const withLate = (await view({ organizationId: orgA })).totals;
    expect(withLate.calls).toBe(before.calls + 1);
    expect(withLate.providerCostUsd).toBeCloseTo(before.providerCostUsd + 0.5, 6);
    // A correction, then a reversal.
    await db.collection('agent_executions').updateOne({ _id: insertedId }, { $set: { costUsd: 0.2 } });
    expect((await view({ organizationId: orgA })).totals.providerCostUsd).toBeCloseTo(before.providerCostUsd + 0.2, 6);
    await db.collection('agent_executions').deleteOne({ _id: insertedId });
    expect((await view({ organizationId: orgA })).totals).toEqual(before);
  });

  it('runs only a few per-request joins at once, and runs every one', async () => {
    const data = new MonitoringData(db);
    let running = 0;
    let most = 0;
    jest.spyOn(data, 'aggregate').mockImplementation(async (name: string) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      if (name === 'broken') throw new Error('broken');
      return [];
    });
    const all = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => data.heavy(i % 6 === 0 ? 'broken' : 'ok', [])));
    expect(most).toBe(4);
    expect(all.filter((r) => r.status === 'rejected')).toHaveLength(5);
    // A failure gives its turn back.
    await expect(Promise.all(Array.from({ length: 8 }, () => data.heavy('ok', [])))).resolves.toHaveLength(8);
  });
});

describe('the monitoring cache key', () => {
  const at = (ms: number) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + ms).toISOString();

  it('shares one answer between relative ranges asked moments apart', () => {
    expect(cacheKey('cost', { from: at(1) })).toBe(cacheKey('cost', { from: at(29_000) }));
    expect(cacheKey('cost', { from: at(1) })).not.toBe(cacheKey('cost', { from: at(31_000) }));
  });

  it('keys a range with an end exactly', () => {
    const to = '2026-11-30T00:00:00.000Z';
    expect(cacheKey('cost', { from: at(1), to })).not.toBe(cacheKey('cost', { from: at(2), to }));
  });

  it('never shares between organizations or views', () => {
    expect(cacheKey('cost', { from: at(1), organizationId: orgA })).not.toBe(cacheKey('cost', { from: at(1), organizationId: orgB }));
    expect(cacheKey('cost', { from: at(1) })).not.toBe(cacheKey('performance', { from: at(1) }));
    expect(cacheKey('cost', { organizationId: orgA, from: at(1) })).toBe(cacheKey('cost', { from: at(1), organizationId: orgA }));
  });
});
