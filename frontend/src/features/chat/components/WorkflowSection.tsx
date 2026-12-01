import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui';
import { agentWorkflowService as service } from '@/services/agentWorkflowService';
import { useAuthStore } from '@/stores/authStore';
import type { Workflow } from '@/types/workflow';
import { isMoving, WORKFLOW_STATUS } from '../workflowView';
import { WorkflowDetail } from './WorkflowDetail';
import styles from './Workflow.module.css';

const POLL_MS = 2000;

/** Multi-step workflows, in the chat's side panel. Renders nothing unless the
 * server says they're turned on for this organization. */
export function WorkflowSection({ conversationId }: { conversationId: string }) {
  // In the key: one person's workflows must never be shown to the next.
  const userId = useAuthStore((state) => state.user?.id);
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [goal, setGoal] = useState('');

  const enabled = useQuery({
    queryKey: ['agent-workflows', userId, 'enabled'],
    queryFn: () => service.isEnabled(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const on = enabled.data === true;
  const list = useQuery({
    queryKey: ['agent-workflows', userId, 'list'],
    queryFn: () => service.list(),
    enabled: on,
  });
  const detail = useQuery({
    queryKey: ['agent-workflows', userId, 'detail', selected],
    queryFn: () => service.get(selected!),
    enabled: on && !!selected,
    // The run continues on the server, so a reload or a dropped connection loses nothing.
    refetchInterval: (query) => (isMoving(query.state.data?.status) ? POLL_MS : false),
  });

  const apply = (workflow: Workflow) => {
    queryClient.setQueryData(['agent-workflows', userId, 'detail', workflow.id], workflow);
    void queryClient.invalidateQueries({ queryKey: ['agent-workflows', userId, 'list'] });
  };
  const change = useMutation({
    mutationFn: (operation: () => Promise<Workflow>) => operation(),
    onSuccess: apply,
    onError: (error) => {
      toast.error(service.errorMessage(error));
      // What is on screen may be out of date: that is often why it was refused.
      void queryClient.invalidateQueries({ queryKey: ['agent-workflows', userId] });
    },
  });

  if (!on) return null;
  const busy = change.isPending;
  const workflow = selected ? detail.data : undefined;
  const run = (operation: () => Promise<Workflow>) => change.mutate(operation);

  return (
    <div className={styles.section}>
      <span className={styles.heading}>Workflows</span>

      <form
        className={styles.block}
        onSubmit={(event) => {
          event.preventDefault();
          const text = goal.trim();
          if (!text || busy) return;
          change.mutate(() => service.create(text, conversationId), {
            onSuccess: (created) => {
              setSelected(created.id);
              setGoal('');
            },
          });
        }}
      >
        <label className={styles.question}>
          Describe a multi-step task
          <textarea rows={3} maxLength={4000} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <Button size="sm" type="submit" disabled={busy || !goal.trim()} loading={busy && !selected}>
          Make a plan
        </Button>
      </form>

      {list.isError && <p className={styles.warning}>Your workflows couldn’t be loaded.</p>}
      {!!list.data?.length && (
        <ul className={styles.list}>
          {list.data.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={styles.item}
                aria-pressed={item.id === selected}
                onClick={() => setSelected(item.id === selected ? null : item.id)}
              >
                <span className={styles.itemGoal}>{item.goal}</span>
                <span className={styles.muted}>{WORKFLOW_STATUS[item.status]?.label ?? item.status}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && detail.isError && <p className={styles.warning}>This workflow couldn’t be loaded.</p>}
      {workflow && (
        <WorkflowDetail
          key={workflow.id}
          workflow={workflow}
          busy={busy}
          actions={{
            start: () => run(() => service.start(workflow.id)),
            cancel: () => run(() => service.cancel(workflow.id)),
            retry: (stepId, confirm) => run(() => service.retry(workflow.id, stepId, confirm)),
            answer: (answers) => run(() => service.answer(workflow.id, answers)),
            decide: (stepId, decision, hash, repeat) =>
              run(() => service.decide(workflow.id, stepId, decision, hash, repeat)),
            feedback: (accepted) => run(() => service.feedback(workflow.id, accepted)),
          }}
        />
      )}
    </div>
  );
}
