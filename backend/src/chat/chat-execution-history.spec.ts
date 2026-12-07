import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { ChatExecutionHistoryService, MAX_EXECUTION_LIMIT } from './chat-execution-history.service';

// Phase 8.1: the read-only execution history, through the real service over a
// faked conversation model and a small in-memory `delegated_executions` that
// applies the query's filter, sort and limit, so isolation is tested by what the
// query returns, not by reading the query. No Mongo, no network.

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const CONV = new Types.ObjectId().toString();
const OTHER_CONV = new Types.ObjectId().toString();
const T0 = new Date('2026-01-01T10:00:00.000Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);

type Doc = Record<string, any>;

function task(id: string, parent: string | null, extra: Doc = {}): Doc {
  return {
    taskId: id, parentTaskId: parent, agentRole: `Agent ${id}`, dependencies: [], status: 'done', failureReason: null,
    retryCount: 0, startedAt: at(1), completedAt: at(4),
    // Everything below must never leave the service.
    task: 'SECRET TASK TEXT', result: 'SECRET RESULT', prompt: 'SECRET PROMPT', toolInput: { q: 'SECRET' },
    costUsd: 1.23, inputTokens: 9, selection: { reason: 'SECRET REASON' },
    ...extra,
  };
}

let seq = 0;
function execution(extra: Doc = {}): Doc {
  seq += 1;
  return {
    _id: new Types.ObjectId(seq.toString(16).padStart(24, '0')),
    requestId: `req-${seq}`, organizationId: ORG_A, userId: 'user-1', conversationId: CONV, status: 'completed',
    startedAt: at(0), completedAt: at(10), durationMs: 10000,
    budget: { spentCostUsd: 9.99 }, calls: [{ costUsd: 1, providerKey: 'SECRET KEY' }],
    tasks: [task('root', null), task('dyn-a', 'root'), task('dyn-b', 'dyn-a', { startedAt: at(2), completedAt: at(3) })],
    ...extra,
  };
}

function harness(executions: Doc[], conversations: Doc[] = [{ _id: CONV, userId: 'user-1', organizationId: ORG_A }]) {
  const queries: Doc[] = [];
  const model = {
    findOne: jest.fn((filter: Doc) => {
      const found = conversations.find((c) => String(c._id) === String(filter._id) && c.userId === filter.userId);
      return { lean: () => ({ exec: async () => found ?? null }) };
    }),
  };
  const connection = {
    collection: (name: string) => {
      if (name !== 'delegated_executions') throw new Error(`unexpected collection ${name}`);
      return {
        find: (filter: Doc, options: Doc) => {
          queries.push({ filter, options });
          let rows = executions.filter(
            (d) =>
              d.organizationId === filter.organizationId && d.userId === filter.userId && d.conversationId === filter.conversationId &&
              (!filter._id || String(d._id) < String(filter._id.$lt)),
          );
          const cursor = {
            sort: () => ((rows = [...rows].sort((a, b) => (String(a._id) < String(b._id) ? 1 : -1))), cursor),
            limit: (n: number) => ((rows = rows.slice(0, n)), cursor),
            // A real projection returns only the listed fields; mimic that so a missing one fails a test.
            toArray: async () => rows.map((d) => {
              const keep = options.projection as Doc;
              const out: Doc = { _id: d._id };
              for (const key of Object.keys(keep)) {
                if (!key.includes('.')) out[key] = d[key];
              }
              const fields = Object.keys(keep).filter((k) => k.startsWith('tasks.')).map((k) => k.slice(6));
              if (fields.length) out.tasks = (d.tasks ?? []).map((t: any) => (t && typeof t === 'object' ? Object.fromEntries(fields.map((f) => [f, t[f]])) : t));
              return out;
            }),
          };
          return cursor;
        },
      };
    },
  };
  const service = new ChatExecutionHistoryService(model as any, connection as any);
  return { service, queries, model };
}

const user = (over: Partial<{ sub: string; organizationId: string }> = {}) =>
  ({ sub: 'user-1', organizationId: ORG_A, email: 'a@b.c', roles: ['user'], ...over }) as any;

describe('ChatExecutionHistoryService', () => {
  beforeEach(() => { seq = 0; });

  it('returns an authorized user their own execution history (1)', async () => {
    const { service } = harness([execution()]);
    const page = await service.list(user(), CONV);
    expect(page.conversationId).toBe(CONV);
    expect(page.executions).toHaveLength(1);
    expect(page.executions[0].requestId).toBe('req-1');
    expect(page.nextCursor).toBeNull();
  });

  it("does not return another organization's executions (2)", async () => {
    const { service } = harness([execution({ organizationId: ORG_B })]);
    expect((await service.list(user(), CONV)).executions).toEqual([]);
  });

  it('ignores an organization or user the caller tries to pass: only the token counts (2, 3)', async () => {
    const { service, queries } = harness([execution({ organizationId: ORG_B, userId: 'user-9' })]);
    // The service signature has no way to take them; the query uses the token's.
    await service.list(user(), CONV);
    expect(queries[0].filter).toMatchObject({ organizationId: ORG_A, userId: 'user-1', conversationId: CONV });
  });

  it("does not return another user's executions in the same organization (3)", async () => {
    const { service } = harness([execution({ userId: 'user-2' })]);
    expect((await service.list(user(), CONV)).executions).toEqual([]);
  });

  it("refuses a conversation that belongs to another user, the same as one that does not exist (3)", async () => {
    const { service } = harness([execution()], [{ _id: CONV, userId: 'user-2', organizationId: ORG_A }]);
    await expect(service.list(user(), CONV)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.list(user(), OTHER_CONV)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("refuses a conversation recorded under a different organization than the token's (2)", async () => {
    const { service } = harness([execution()], [{ _id: CONV, userId: 'user-1', organizationId: ORG_B }]);
    await expect(service.list(user(), CONV)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps one conversation from reading another conversation of the same user (2, 3)', async () => {
    const { service } = harness([execution({ conversationId: OTHER_CONV })]);
    expect((await service.list(user(), CONV)).executions).toEqual([]);
  });

  it('rejects malformed conversation ids and cursors safely, before any query (4)', async () => {
    const { service, queries, model } = harness([execution()]);
    for (const bad of ['', 'abc', '../../etc', '{"$ne":null}', `${CONV}x`, '123', 'zzzzzzzzzzzzzzzzzzzzzzzz']) {
      await expect(service.list(user(), bad)).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(service.list(user(), { $ne: null } as any)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.list(user(), CONV, 5, 'not-a-cursor')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.list(user(), CONV, 5, { $gt: '' } as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(model.findOne).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  it('needs an organization and a user on the token (2)', async () => {
    const { service } = harness([execution()]);
    await expect(service.list(user({ organizationId: '' }), CONV)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.list(user({ sub: '' }), CONV)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns the parent-child hierarchy without a row for the master agent (5)', async () => {
    const { service } = harness([execution()]);
    const [item] = (await service.list(user(), CONV)).executions;
    expect(item.agents.map((a) => [a.id, a.parentId])).toEqual([['dyn-a', null], ['dyn-b', 'dyn-a']]);
  });

  it('pages newest-first by cursor and oldest-first within a page, and caps the limit (6)', async () => {
    const all = Array.from({ length: 5 }, () => execution());
    const { service } = harness(all);
    const first = await service.list(user(), CONV, 2);
    expect(first.executions.map((e) => e.requestId)).toEqual(['req-4', 'req-5']);
    expect(first.nextCursor).toBeTruthy();
    const second = await service.list(user(), CONV, 2, first.nextCursor!);
    expect(second.executions.map((e) => e.requestId)).toEqual(['req-2', 'req-3']);
    const last = await service.list(user(), CONV, 2, second.nextCursor!);
    expect(last.executions.map((e) => e.requestId)).toEqual(['req-1']);
    expect(last.nextCursor).toBeNull();

    const many = harness(Array.from({ length: MAX_EXECUTION_LIMIT + 5 }, () => execution()));
    expect((await many.service.list(user(), CONV, 10_000)).executions).toHaveLength(MAX_EXECUTION_LIMIT);
    expect((await many.service.list(user(), CONV, -3)).executions).toHaveLength(1);
    expect((await many.service.list(user(), CONV, Number.NaN)).executions.length).toBeGreaterThan(0);
  });

  it('caps the agents of one execution and says so (6)', async () => {
    const tasks = [task('root', null), ...Array.from({ length: 150 }, (_, i) => task(`dyn-${i}`, 'root'))];
    const { service } = harness([execution({ tasks })]);
    const [item] = (await service.list(user(), CONV)).executions;
    expect(item.agents).toHaveLength(100);
    expect(item.truncated).toBe(true);
  });

  it('never returns task text, results, prompts, tool input, costs or keys (7)', async () => {
    const { service, queries } = harness([execution()]);
    const body = JSON.stringify(await service.list(user(), CONV));
    for (const secret of ['SECRET', 'costUsd', 'budget', 'calls', 'prompt', 'toolInput', 'inputTokens', 'result']) {
      expect(body).not.toContain(secret);
    }
    expect(Object.keys(queries[0].options.projection).filter((k) => /task$|result|prompt|cost|calls|budget/i.test(k))).toEqual([]);
  });

  it('gives a running agent no fabricated end time or duration (8)', async () => {
    const tasks = [task('root', null), task('dyn-run', 'root', { status: 'running', completedAt: null })];
    const { service } = harness([execution({ tasks, completedAt: null, status: 'running' })]);
    const [item] = (await service.list(user(), CONV)).executions;
    expect(item.agents[0]).toMatchObject({ status: 'pending', startedAt: at(1).toISOString(), completedAt: null, durationMs: null });
    expect(item.completedAt).toBeNull();
    expect(item.durationMs).toBeNull();
  });

  it('does not trust an end time stored on an agent that never finished (8)', async () => {
    const tasks = [task('root', null), task('dyn-x', 'root', { status: 'waiting', completedAt: at(9) })];
    const { service } = harness([execution({ tasks })]);
    expect((await service.list(user(), CONV)).executions[0].agents[0]).toMatchObject({ completedAt: null, durationMs: null });
  });

  it('returns accurate timestamps and a duration worked out from them for a completed agent (9)', async () => {
    const { service } = harness([execution()]);
    const [item] = (await service.list(user(), CONV)).executions;
    expect(item.agents[0]).toMatchObject({
      status: 'completed', startedAt: at(1).toISOString(), completedAt: at(4).toISOString(), durationMs: 3000,
    });
    expect(item.agents[1].durationMs).toBe(1000);
    // Worked out from the timestamps, not copied from the stored total.
    expect(item.durationMs).toBe(10000);
    const stale = harness([execution({ durationMs: 1 })]);
    expect((await stale.service.list(user(), CONV)).executions[0].durationMs).toBe(10000);
  });

  it('keeps the end time of failed and cancelled agents, with their reasons (10)', async () => {
    const tasks = [
      task('root', null),
      task('dyn-f', 'root', { status: 'failed', failureReason: 'tool_error', completedAt: at(5) }),
      task('dyn-c', 'root', { status: 'failed', failureReason: 'cancelled', completedAt: at(6) }),
      task('dyn-t', 'root', { status: 'failed', failureReason: 'timed_out', completedAt: at(7) }),
      task('dyn-b', 'root', { status: 'failed', failureReason: 'budget_exhausted', completedAt: at(8) }),
    ];
    const { service } = harness([execution({ tasks, status: 'cancelled' })]);
    const agents = (await service.list(user(), CONV)).executions[0].agents;
    expect(agents.map((a) => [a.id, a.status, a.reason, a.completedAt])).toEqual([
      ['dyn-f', 'failed', null, at(5).toISOString()],
      ['dyn-c', 'failed', 'cancelled', at(6).toISOString()],
      ['dyn-t', 'failed', 'timed_out', at(7).toISOString()],
      ['dyn-b', 'failed', 'budget_exceeded', at(8).toISOString()],
    ]);
    expect(agents[1].durationMs).toBe(5000);
  });

  it('survives legacy and malformed records: no timestamps, no tasks, bad values (11)', async () => {
    const legacy = [
      execution({ startedAt: undefined, completedAt: undefined, tasks: [task('root', null), task('dyn-a', 'root', { startedAt: undefined, completedAt: undefined })] }),
      execution({ tasks: undefined }),
      execution({ tasks: [null, 'x', 7, { taskId: 5 }, task('root', null), task('dyn-q', 'root', { startedAt: 'garbage', completedAt: {}, retryCount: 'many', dependencies: 'nope' })] }),
      execution({ startedAt: at(9), completedAt: at(1) }), // ends before it starts
      execution({ requestId: undefined, status: undefined }),
    ];
    const { service } = harness(legacy);
    const items = (await service.list(user(), CONV)).executions;
    expect(items).toHaveLength(5);
    const noTimes = items.find((i) => i.agents.some((a) => a.id === 'dyn-a'))!;
    expect(noTimes).toMatchObject({ startedAt: null, completedAt: null, durationMs: null });
    expect(noTimes.agents[0]).toMatchObject({ startedAt: null, completedAt: null, durationMs: null });
    const junk = items.find((i) => i.agents.some((a) => a.id === 'dyn-q'))!;
    expect(junk.agents).toHaveLength(1);
    expect(junk.agents[0]).toMatchObject({ startedAt: null, completedAt: null, durationMs: null, attempt: 0, dependsOn: [] });
    expect(items.some((i) => i.startedAt && i.durationMs === null)).toBe(true); // out-of-order pair
    expect(items.find((i) => i.agents.length === 0)).toBeDefined();
  });
});
