import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentWorkflowService } from '@/services/agentWorkflowService';
import type { Workflow, WorkflowStep } from '@/types/workflow';
import { WorkflowDetail, type WorkflowActions } from './components/WorkflowDetail';
import { WorkflowSection } from './components/WorkflowSection';
import { toExecutionView } from './workflowView';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/axiosClient', () => ({ axiosClient: http }));

const HASH = 'a'.repeat(64);

const step = (id: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `Step ${id}`,
  task: `task ${id}`,
  kind: 'read',
  status: 'completed',
  specialist: null,
  selection: null,
  tools: [],
  dependsOn: [],
  requiresApproval: false,
  completionCriteria: '',
  result: '',
  failure: null,
  attempts: 1,
  verified: true,
  action: null,
  approval: null,
  blockers: [],
  ...extra,
});

const mail = (extra: Partial<WorkflowStep> = {}, action: Partial<NonNullable<WorkflowStep['action']>> = {}) =>
  step('s2', {
    title: 'Send the summary',
    kind: 'action',
    status: 'awaiting_approval',
    requiresApproval: true,
    dependsOn: ['s1'],
    approval: { decision: null, expiresAt: 0, expired: false },
    action: {
      tool: 'send_email',
      label: 'Send an email',
      input: { to: 'boss@example.com', subject: 'Weekly', body: 'Line one\nLine two' },
      payloadHash: HASH,
      warnings: [],
      outcome: null,
      repeatRequired: false,
      ...action,
    },
    ...extra,
  });

const workflow = (extra: Partial<Workflow> = {}): Workflow => ({
  id: 'wf-1',
  goal: 'Review the deals and email a summary',
  status: 'awaiting_approval',
  statusText: '',
  progress: { done: 1, total: 2 },
  createdAt: 0,
  updatedAt: 0,
  understanding: null,
  requirements: null,
  estimate: null,
  questions: [],
  steps: [step('s1', { title: 'Review deals', specialist: 'Sales Specialist' }), mail()],
  revisions: [],
  recovery: [],
  budget: { percentUsed: 12, tokensUsed: 3400, modelCalls: 4, runsUsed: 2, runLimit: 12 },
  finalResult: '',
  feedback: null,
  cancelRequested: false,
  can: { start: false, retry: false, cancel: true, feedback: false },
  ...extra,
});

const actions = (): WorkflowActions => ({
  start: vi.fn(),
  cancel: vi.fn(),
  retry: vi.fn(),
  answer: vi.fn(),
  decide: vi.fn(),
  feedback: vi.fn(),
});

describe('workflow in the Agent Panel', () => {
  it('shows the plan, specialists, dependencies and the whole input to approve', () => {
    render(<WorkflowDetail workflow={workflow()} actions={actions()} busy={false} />);
    const panel = screen.getByRole('region', { name: 'Agent activity' });
    expect(within(panel).getByText('Execution plan')).toBeTruthy();
    expect(within(panel).getByText('Sales Specialist')).toBeTruthy();
    expect(within(panel).getByText('Uses results from Review deals')).toBeTruthy();
    expect(within(panel).getByText('Needs approval')).toBeTruthy();
    const approval = screen.getByRole('group', { name: 'Approval for Send the summary' });
    expect(within(approval).getByText('boss@example.com')).toBeTruthy();
    expect(approval.textContent).toContain('Line one\nLine two');
    expect(screen.getByText(/12% used/).textContent).toContain('2 of 12 runs');
  });

  it('approves exactly what was shown, and rejects', () => {
    const calls = actions();
    render(<WorkflowDetail workflow={workflow()} actions={calls} busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(calls.decide).toHaveBeenCalledWith('s2', 'approve', HASH, false);
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(calls.decide).toHaveBeenLastCalledWith('s2', 'reject', HASH, false);
  });

  it('needs an explicit yes before repeating a write, and shows warnings', () => {
    const calls = actions();
    const repeat = mail({}, { repeatRequired: true, warnings: ['The same action was already performed.'] });
    render(<WorkflowDetail workflow={workflow({ steps: [repeat] })} actions={calls} busy={false} />);
    expect(screen.getByText('The same action was already performed.')).toBeTruthy();
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(approve);
    expect(calls.decide).toHaveBeenCalledWith('s2', 'approve', HASH, true);
  });

  it('cannot be pressed twice while a request is in flight', () => {
    render(<WorkflowDetail workflow={workflow()} actions={actions()} busy />);
    for (const name of ['Approve', 'Reject', 'Cancel']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('never shows an unknown outcome as done, and asks before preparing it again', () => {
    const calls = actions();
    const unknown = mail({ status: 'unknown', verified: false, failure: { category: 'unknown_outcome', message: 'It may have happened.' } });
    render(<WorkflowDetail workflow={workflow({ status: 'partially_completed', steps: [unknown] })} actions={calls} busy={false} />);
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.queryByText('Completed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /I checked/ }));
    expect(calls.retry).toHaveBeenCalledWith('s2', true);
  });

  it('shows paused work with its reason and a resume button', () => {
    const calls = actions();
    const paused = workflow({
      status: 'paused',
      statusText: 'This run reached its time limit. Resume to continue.',
      steps: [step('s1'), step('s3', { status: 'pending' })],
      recovery: [{ at: 0, stepId: 's3', kind: 'requeued', detail: 'It will run again.' }],
      revisions: [{ at: 0, reason: 'replanned', detail: 'Planned another way.' }],
      can: { start: true, retry: true, cancel: true, feedback: false },
    });
    render(<WorkflowDetail workflow={paused} actions={calls} busy={false} />);
    expect(screen.getByText(/time limit/)).toBeTruthy();
    // A step that hasn't run is queued, not "not finished", while paused.
    expect(screen.getByText('Queued')).toBeTruthy();
    expect(screen.getByText('Plan changes (1)')).toBeTruthy();
    expect(screen.getByText('Recovery history (1)')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry what failed' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(calls.start).toHaveBeenCalled();
  });

  it('collects answers to every open question', () => {
    const calls = actions();
    const asking = workflow({
      status: 'needs_input',
      steps: [],
      questions: [
        { index: 0, question: 'Which region?', blocking: true, answer: null },
        { index: 1, question: 'Optional?', blocking: false, answer: null },
      ],
    });
    render(<WorkflowDetail workflow={asking} actions={calls} busy={false} />);
    expect(screen.queryByLabelText('Optional?')).toBeNull();
    const send = screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Which region?'), { target: { value: ' north ' } });
    fireEvent.click(send);
    expect(calls.answer).toHaveBeenCalledWith([{ index: 0, answer: 'north' }]);
  });

  it('does not render HTML from a result', () => {
    const done = workflow({ status: 'completed', steps: [], finalResult: '<img src=x onerror="alert(1)"> **done**' });
    const { container } = render(<WorkflowDetail workflow={done} actions={actions()} busy={false} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('done')).toBeTruthy();
  });

  it('maps every state, an unrecognised one included', () => {
    const view = toExecutionView(workflow({ steps: [step('s1', { status: 'brand_new' as never }), step('s2', { status: 'blocked' })] }));
    expect(view.agents.map((a) => a.badge?.label)).toEqual(['Unknown state', 'Blocked']);
  });
});

describe('WorkflowSection', () => {
  const mount = () =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WorkflowSection conversationId="c1" />
      </QueryClientProvider>,
    );

  beforeEach(() => {
    http.get.mockReset();
    http.post.mockReset();
  });

  it('shows nothing when workflows are off or the server does not know them', async () => {
    for (const reply of [() => Promise.resolve({ data: { enabled: false } }), () => Promise.reject(new Error('404'))]) {
      http.get.mockReset().mockImplementation(reply);
      const { container, unmount } = mount();
      await waitFor(() => expect(http.get).toHaveBeenCalledWith('/agent-workflows/status'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(container.textContent).toBe('');
      expect(http.get).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it('makes a plan from a description and opens it', async () => {
    const planned = workflow({ status: 'planned', can: { start: true, retry: false, cancel: true, feedback: false } });
    http.get.mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/status') ? { enabled: true } : url === '/agent-workflows' ? { workflows: [] } : planned,
      }),
    );
    http.post.mockResolvedValue({ data: planned });
    mount();
    fireEvent.change(await screen.findByLabelText('Describe a multi-step task'), { target: { value: ' do it ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make a plan' }));
    expect(await screen.findByRole('button', { name: 'Start' })).toBeTruthy();
    expect(http.post).toHaveBeenCalledWith('/agent-workflows', { goal: 'do it', conversationId: 'c1' });
  });

  it("shows the server's message when something is refused", () => {
    const refused = { isAxiosError: true, response: { data: { message: 'Not enough credits.' } } };
    expect(agentWorkflowService.errorMessage(refused)).toBe('Not enough credits.');
    expect(agentWorkflowService.errorMessage(new Error('internal detail'))).not.toContain('internal');
  });
});
