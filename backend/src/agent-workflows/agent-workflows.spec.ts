import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { of, throwError } from 'rxjs';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { UpdateDynamicAgentsSettingsDto } from '../organizations/dto/update-dynamic-agents-settings.dto';
import { UsersService } from '../users/users.service';
import { AgentWorkflowsController } from './agent-workflows.controller';
import { AgentWorkflowsService } from './agent-workflows.service';

// Real HTTP, routing, validation pipe, session and role guards and the real
// service. Faked: login (a header names the test user) and python-agent.
// No Mongo, no network beyond this process.

const WORKFLOW = `wf-${'a'.repeat(32)}`;
const HASH = 'b'.repeat(64);

const USERS: Record<string, Record<string, unknown>> = {
  owner: { sub: 'u-owner', roles: ['owner'], authMethod: 'session', aiAccessEnabled: true },
  member: { sub: 'u-member', roles: ['manager'], authMethod: 'session', aiAccessEnabled: true },
  noAi: { sub: 'u-noai', roles: ['owner'], authMethod: 'session', aiAccessEnabled: false },
  apiToken: { sub: 'u-owner', roles: ['owner'], authMethod: 'api_token', aiAccessEnabled: true },
  listed: { sub: 'u-listed', roles: ['agent_user'], permissions: ['ai_agent:view', 'ai_agent:create'], authMethod: 'session', assignedAgentId: 'their-role' },
};

class FakeLogin implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = USERS[String(request.headers.authorization ?? '').replace('Bearer ', '')];
    if (!user) throw new UnauthorizedException();
    request.user = { ...user };
    return true;
  }
}

describe('Agent workflow routes', () => {
  let app: INestApplication;
  let base: string;
  const request = jest.fn();
  const aiRoleUnavailable = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AgentWorkflowsController],
      providers: [
        AgentWorkflowsService,
        { provide: HttpService, useValue: { request } },
        { provide: ConfigService, useValue: { get: () => 'http://agent.invalid' } },
        { provide: UsersService, useValue: { aiRoleUnavailable } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeLogin)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    request.mockReset().mockReturnValue(of({ data: { ok: true } }));
    aiRoleUnavailable.mockReset().mockResolvedValue(false);
  });

  async function call(method: string, path: string, who: string | null = 'owner', body?: unknown) {
    const response = await fetch(`${base}/agent-workflows${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        connection: 'close',
        ...(who ? { authorization: `Bearer ${who}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  const writes: [string, unknown][] = [
    ['', { goal: 'do it' }],
    [`/${WORKFLOW}/start`, undefined],
    [`/${WORKFLOW}/answers`, { answers: [{ index: 0, answer: 'x' }] }],
    [`/${WORKFLOW}/steps/s1/decision`, { decision: 'approve', payloadHash: HASH }],
    [`/${WORKFLOW}/retry`, {}],
  ];

  it('needs a login on every route', async () => {
    for (const [path, body] of writes) expect((await call('POST', path, null, body)).status).toBe(401);
    expect((await call('GET', '', null)).status).toBe(401);
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses API tokens, so nothing can be approved without a person signed in', async () => {
    for (const [path, body] of writes) expect((await call('POST', path, 'apiToken', body)).status).toBe(403);
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses to start AI work for someone whose AI access is off, but lets them cancel', async () => {
    for (const [path, body] of writes) expect((await call('POST', path, 'noAi', body)).status).toBe(403);
    expect(request).not.toHaveBeenCalled();
    expect((await call('POST', `/${WORKFLOW}/cancel`, 'noAi')).status).toBe(200);
  });

  it("forwards an approval with the person's own token and the exact payload hash", async () => {
    await call('POST', `/${WORKFLOW}/steps/s2/decision`, 'owner', { decision: 'approve', payloadHash: HASH });
    expect(request).toHaveBeenCalledWith({
      method: 'post',
      url: `http://agent.invalid/agent-workflows/${WORKFLOW}/steps/s2/decision`,
      data: { decision: 'approve', payload_hash: HASH, allow_repeat: false },
      headers: { Authorization: 'Bearer owner' },
    });
  });

  it('keeps an account locked to one AI role on that role', async () => {
    await call('POST', '', 'listed', { goal: 'g', agentId: 'store_manager' });
    expect(request.mock.calls[0][0].data).toEqual({ goal: 'g', conversation_id: '', agent_id: 'their-role' });
    aiRoleUnavailable.mockResolvedValue(true);
    expect((await call('POST', '', 'listed', { goal: 'g' })).status).toBe(403);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps organization metrics and diagnostics for owners and admins', async () => {
    expect((await call('GET', '/metrics')).status).toBe(200);
    expect((await call('GET', `/${WORKFLOW}/diagnostics`)).status).toBe(200);
    request.mockClear();
    // A permission list that includes ai_agent doesn't open them.
    for (const who of ['member', 'listed']) {
      expect((await call('GET', '/metrics', who)).status).toBe(403);
      expect((await call('GET', `/${WORKFLOW}/diagnostics`, who)).status).toBe(403);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('only puts well-formed ids into the agent service URL', async () => {
    for (const path of ['/..%2F..%2Fchat', '/wf-short', `/${WORKFLOW}%3Fx=1`]) {
      expect((await call('GET', path)).status).toBe(400);
    }
    expect((await call('POST', `/${WORKFLOW}/steps/s1%2F..%2Fx/decision`, 'owner', { decision: 'approve', payloadHash: HASH })).status).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses unknown fields and malformed bodies', async () => {
    const bad: [string, unknown][] = [
      ['', { goal: '' }],
      ['', { goal: 'g', organizationId: 'other' }],
      ['', { goal: 'g', userId: 'someone-else' }],
      [`/${WORKFLOW}/steps/s1/decision`, { decision: 'approve' }],
      [`/${WORKFLOW}/steps/s1/decision`, { decision: 'yes', payloadHash: HASH }],
      [`/${WORKFLOW}/steps/s1/decision`, { decision: 'approve', payloadHash: HASH, input: { to: 'x' } }],
      [`/${WORKFLOW}/answers`, { answers: [] }],
      [`/${WORKFLOW}/answers`, { answers: [{ index: -1, answer: 'x' }] }],
      [`/${WORKFLOW}/feedback`, { accepted: 'yes' }],
    ];
    for (const [path, body] of bad) expect((await call('POST', path, 'owner', body)).status).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  const agentError = (status: number, detail: unknown) => throwError(() => ({ response: { status, data: { detail } } }));

  it('passes on the messages written for the person', async () => {
    for (const status of [402, 403, 404, 409, 429, 503]) {
      request.mockReturnValue(agentError(status, { code: 'c', message: 'Readable reason.' }));
      const result = await call('POST', `/${WORKFLOW}/start`);
      expect(result.status).toBe(status);
      expect(result.body).toMatchObject({ message: 'Readable reason.', code: 'c' });
    }
  });

  it('hides everything else, and never turns an agent 401 into a sign-out', async () => {
    for (const [status, detail] of [[401, 'Invalid token'], [500, 'mongodb://user:pw@host'], [409, 'raw string']] as const) {
      request.mockReturnValue(agentError(status, detail));
      const result = await call('POST', `/${WORKFLOW}/start`);
      expect(result.status).toBe(502);
      expect(JSON.stringify(result.body)).not.toMatch(/mongodb|Invalid token|raw string/);
    }
  });

  it('says workflows are off whenever it cannot get a clear yes', async () => {
    request.mockReturnValue(of({ data: { enabled: true } }));
    expect((await call('GET', '/status')).body).toEqual({ enabled: true });
    for (const reply of [of({ data: { enabled: 'yes' } }), of({ data: null }), agentError(404, {})]) {
      request.mockReturnValue(reply);
      expect((await call('GET', '/status')).body).toEqual({ enabled: false });
    }
  });
});

describe('Workflow organization settings', () => {
  const check = (value: unknown) =>
    validate(plainToInstance(UpdateDynamicAgentsSettingsDto, value), { whitelist: true, forbidNonWhitelisted: true });

  it('accepts each preference on its own', async () => {
    for (const workflow of [
      { actionsEnabled: true }, { historyLearning: false }, { requirePlanReview: true }, { retentionDays: 30 },
      { maxParallelSteps: 2 }, { preferredSpecialists: ['sales'] }, { maxCostUsd: 0.5 }, {},
    ]) {
      expect(await check({ workflow })).toHaveLength(0);
    }
  });

  it('refuses out-of-range, unknown and wrongly typed preferences', async () => {
    for (const workflow of [
      { retentionDays: 1 }, { retentionDays: 1000 }, { maxParallelSteps: 9 }, { actionsEnabled: 'yes' },
      { preferredSpecialists: ['Not An Id'] }, { maxCostUsd: 0 }, { systemPrompt: 'x' }, 'on', [],
    ]) {
      expect((await check({ workflow })).length).toBeGreaterThan(0);
    }
  });
});
