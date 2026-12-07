import { Readable } from 'stream';
import { of } from 'rxjs';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateDynamicAgentsSettingsDto } from '../organizations/dto/update-dynamic-agents-settings.dto';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { toStreamEvent } from './stream-events';

// Phase 4's additions: the specialist catalog and selection fields through the
// real ChatService and ChatGateway (faked HTTP, database and socket), and the
// validation of an organization's disabled lists. No Mongo, no python-agent.

const CREATED = { type: 'agent_created', agent: 'Totals', agent_id: 'dyn-abc', depth: 1 };
const DONE = { type: 'done', reply: 'final answer', tools_used: [], suggestions: [] };
const CATALOG = { type: 'agent_catalog', specialists: [{ name: 'Finance Specialist', capabilities: ['Quoted values'] }] };

async function relay(frames: unknown[]) {
  const conversation = {
    _id: { toString: () => 'conv-1' }, userId: 'user-1', organizationId: 'org-1', agentId: undefined,
    messages: [] as unknown[], save: jest.fn().mockResolvedValue(undefined),
  };
  const post = jest.fn(() => of({ data: Readable.from(frames.map((f) => Buffer.from(`data: ${JSON.stringify(f)}\n\n`))) }));
  const model = { create: jest.fn().mockResolvedValue(conversation), findOne: jest.fn().mockResolvedValue(null) };
  const service = new ChatService(
    model as any, {} as any, { post } as any, { get: () => 'http://agent.invalid' } as any,
    { del: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { attach: jest.fn().mockResolvedValue([]) } as any,
  );
  const gateway = new ChatGateway(service, {} as any, { socketAccess: jest.fn().mockResolvedValue({}) } as any, { describe: jest.fn().mockResolvedValue(undefined) } as any);
  const emitted: [string, any][] = [];
  const client = {
    data: { user: { sub: 'user-1', organizationId: 'org-1', roles: ['user'] }, token: 'jwt' },
    emit: (event: string, payload: unknown) => emitted.push([event, payload]),
  };
  await gateway.onMessage(client as any, { message: 'hello' });
  return emitted.filter(([e]) => e === 'agentActivity').map(([, p]) => p);
}

describe('specialist catalog and selection events', () => {
  it('relays the catalog to the browser', async () => {
    expect(await relay([CATALOG, DONE])).toEqual([{ conversationId: 'conv-1', ...CATALOG }]);
  });

  it('rebuilds the catalog from names only, within bounds', () => {
    const relayed = toStreamEvent({
      type: 'agent_catalog', organizationId: 'org-2',
      specialists: [
        { name: 'A', capabilities: ['x', 7, ''], tools: ['crm_deal'], id: 'a' }, { capabilities: [] }, null,
        ...Array.from({ length: 60 }, (_, i) => ({ name: `s${i}` })),
      ],
    });
    expect(relayed!.specialists![0]).toEqual({ name: 'A', capabilities: ['x'] });
    expect(relayed!.specialists!.length).toBeLessThanOrEqual(30);
    expect(Object.keys(relayed!).sort()).toEqual(['specialists', 'type']);
    expect(toStreamEvent({ type: 'agent_catalog', specialists: 'all' })).toBeNull();
  });

  it('leaves events without Phase 4 fields exactly as before', () => {
    expect(toStreamEvent(CREATED)).toEqual(CREATED);
    expect(toStreamEvent({ type: 'agent_verification', completed: 1, partial: 0, failed: 0 }))
      .toEqual({ type: 'agent_verification', completed: 1, partial: 0, failed: 0 });
  });

  it('keeps only allow-listed selection fields', () => {
    expect(toStreamEvent({ ...CREATED, specialist: 'Finance Specialist', selection: 'planner', confidence: 'high', selection_reason: 'PRIVATE' }))
      .toEqual({ ...CREATED, specialist: 'Finance Specialist', selection: 'planner', confidence: 'high' });
    expect(toStreamEvent({ ...CREATED, specialist: 'X', selection: 'forced', confidence: 0.9 }))
      .toEqual({ ...CREATED, specialist: 'X' });
    expect(toStreamEvent({ ...CREATED, selection: 'planner' })).toEqual(CREATED);
  });

  it('carries the selection in the final report and the extra result counts', async () => {
    const entry = { agent: 'Totals', agent_id: 'dyn-abc', status: 'done', specialist: 'Finance Specialist', selection: 'matched' };
    const [report, summary] = await relay([
      { type: 'agent_report', agents: [entry] },
      { type: 'agent_verification', completed: 1, partial: 0, failed: 0, unresolved_conflicts: 1, approvals_pending: 2, findings: 'PRIVATE' },
      DONE,
    ]);
    expect((report as any).agents).toEqual([entry]);
    expect(summary).toEqual({
      conversationId: 'conv-1', type: 'agent_verification', completed: 1, partial: 0, failed: 0,
      unresolved_conflicts: 1, approvals_pending: 2,
    });
  });
});

describe('disabled specialists and capabilities settings', () => {
  const errorsFor = async (body: object) => validate(plainToInstance(UpdateDynamicAgentsSettingsDto, body), { whitelist: true });

  it('accepts lists of registry ids, including empty ones', async () => {
    expect(await errorsFor({ disabledSpecialists: ['finance', 'hr'], disabledCapabilities: [] })).toHaveLength(0);
    expect(await errorsFor({ enabled: true })).toHaveLength(0);
  });

  it.each([
    ['not a list', { disabledSpecialists: 'finance' }],
    ['a non-string', { disabledSpecialists: [1] }],
    ['an operator-like value', { disabledCapabilities: ['$where'] }],
    ['a path', { disabledCapabilities: ['a.b'] }],
    ['a repeat', { disabledSpecialists: ['crm', 'crm'] }],
    ['too many', { disabledSpecialists: Array.from({ length: 51 }, (_, i) => `id_${i}`) }],
  ])('rejects %s', async (_label, body) => {
    expect((await errorsFor(body)).length).toBeGreaterThan(0);
  });
});
