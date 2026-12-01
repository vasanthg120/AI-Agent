import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Badge, Button, EmptyState, Skeleton, Tabs, type BadgeVariant } from '@/components/ui';
import { agentGovernanceService as service, type ApprovalRequest, type GovernanceStatus } from '@/services/agentGovernanceService';
import { extractErrorMessage } from '@/utils/errors';
import { when, words } from './shared';
import styles from './Governance.module.css';

type View = 'to_decide' | 'mine' | 'all';

const BADGE: Record<string, BadgeVariant> = {
  pending: 'warning', approved: 'success', consumed: 'success', rejected: 'danger', invalidated: 'danger',
  changes_requested: 'info', cancelled: 'neutral', expired: 'neutral',
};
const STATUS_TEXT: Record<string, string> = { consumed: 'approved and used' };

function ApprovalCard({ approval, userKey }: { approval: ApprovalRequest; userKey: string }) {
  const [comment, setComment] = useState('');
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onError: (error) => toast.error(extractErrorMessage(error)),
    // Also after a refusal: what is on screen may be out of date.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['agent-governance', userKey, 'approvals'] }),
  });
  const decide = (decision: 'approve' | 'reject' | 'request_changes') =>
    change.mutate(() => service.decide(approval.id, decision, comment.trim()));

  return (
    <li className={styles.card}>
      <div className={`${styles.row} ${styles.between}`}>
        <span className={styles.title}>
          {words(approval.tool)} · {words(approval.category)}
        </span>
        <Badge variant={BADGE[approval.status] ?? 'neutral'}>{STATUS_TEXT[approval.status] ?? words(approval.status)}</Badge>
      </div>
      <span className={styles.muted}>
        Asked by {approval.requestedByName} on {when(approval.createdAt)}
        {approval.workflowId ? ' in a workflow' : ' in chat'} · needs {approval.approverLevel === 'admin' ? 'an admin' : 'a manager or admin'}
        {['pending', 'approved'].includes(approval.status) ? ` · expires ${when(approval.expiresAt)}` : ''}
        {approval.decidedByName ? ` · decided by ${approval.decidedByName}` : ''}
      </span>
      <pre className={styles.payload} aria-label="Exact input">
        {JSON.stringify(approval.payload, null, 2)}
      </pre>
      {approval.comment && <span className={styles.muted}>Note: {approval.comment}</span>}
      {approval.canDecide && (
        <>
          <label className={styles.field}>
            Note (needed to request changes)
            <textarea rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
          </label>
          <div className={styles.row}>
            <Button size="sm" disabled={change.isPending} onClick={() => decide('approve')}>
              Approve
            </Button>
            <Button size="sm" variant="danger" disabled={change.isPending} onClick={() => decide('reject')}>
              Reject
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={change.isPending || !comment.trim()}
              onClick={() => decide('request_changes')}
            >
              Request changes
            </Button>
          </div>
        </>
      )}
      {approval.canCancel && (
        <div className={styles.row}>
          <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => change.mutate(() => service.cancelApproval(approval.id))}>
            Cancel request
          </Button>
        </div>
      )}
    </li>
  );
}

export function ApprovalsTab({ status, userKey }: { status: GovernanceStatus; userKey: string }) {
  const views: { id: View; label: string }[] = [
    ...(status.canDecide ? [{ id: 'to_decide' as const, label: 'Waiting for me' }] : []),
    { id: 'mine', label: 'My requests' },
    ...(status.canManage ? [{ id: 'all' as const, label: 'Everyone' }] : []),
  ];
  const [view, setView] = useState<View>(views[0].id);
  const list = useQuery({
    queryKey: ['agent-governance', userKey, 'approvals', view],
    queryFn: () => service.approvals(view),
    refetchInterval: 15_000,
  });

  return (
    <div className={styles.stack}>
      <Tabs items={views} activeId={view} onChange={(id) => setView(id as View)} />
      <span className={styles.muted}>
        Approving doesn’t send or change anything by itself. In a workflow, its owner approves the step afterwards. In
        chat, the person asks again with the same details. An approval works once, within 24 hours.
      </span>
      {list.isLoading && <Skeleton height={120} />}
      {list.isError && <p className={styles.warning}>{extractErrorMessage(list.error)}</p>}
      {list.data?.length === 0 && <EmptyState compact title="No approval requests here" />}
      <ul className={styles.stack}>
        {list.data?.map((approval) => <ApprovalCard key={approval.id} approval={approval} userKey={userKey} />)}
      </ul>
    </div>
  );
}
