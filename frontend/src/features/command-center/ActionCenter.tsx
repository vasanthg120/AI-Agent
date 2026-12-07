import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiCheck, FiChevronDown, FiChevronUp, FiClock, FiEdit2, FiInbox, FiShield, FiX } from 'react-icons/fi';
import { EmptyState, Skeleton } from '@/components/ui';
import { AGENT_LABEL, INTELLIGENCE_QUERY, intelligenceService, type AiAction, type PolicyEntry } from '@/services/intelligenceService';
import { extractErrorMessage } from '@/utils/errors';
import { ago } from './format';
import styles from './CommandCenter.module.css';

const STATUS_LABEL: Record<AiAction['status'], string> = {
  proposed: 'Waiting for approval',
  executing: 'Running',
  done: 'Done',
  failed: 'Failed',
  rejected: 'Not now',
  expired: 'No longer needed',
};

const LEVEL_LABEL: Record<number, string> = {
  1: 'Level 1 · Haive does it on its own',
  2: 'Level 2 · Haive prepares, you use it',
  3: 'Level 3 · Runs only after your approval',
  4: 'Level 4 · Never done by Haive',
};

// One action Haive prepared: exactly what will happen, approved as shown (the
// title and day can be changed first), or put aside. Approving re-checks the
// approver's permission at that moment, through the app's own services.
export function ActionCard({ action, compact }: { action: AiAction; compact?: boolean }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(action.params.title ?? '');
  const [dueDate, setDueDate] = useState(action.params.dueDate ?? '');
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });
  const approve = useMutation({
    mutationFn: () => intelligenceService.approve(action.id, editing ? { title, dueDate: dueDate || undefined } : {}),
    onSuccess: (done) => {
      if (done.status === 'done') toast.success(done.result?.summary ?? 'Done.');
      else toast.error(done.error ?? 'The action couldn’t be completed.');
      refresh();
    },
    onError: (err) => {
      toast.error(extractErrorMessage(err));
      refresh();
    },
  });
  const reject = useMutation({
    mutationFn: () => intelligenceService.reject(action.id),
    onSuccess: () => {
      toast('Put aside. Haive won’t prepare this again unless the situation changes.');
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const busy = approve.isPending || reject.isPending;

  return (
    <article className={clsx(styles.action, compact && styles.actionCompact)}>
      <div className={styles.actionHead}>
        <span className={styles.levelChip}>
          <FiShield aria-hidden /> Needs approval
        </span>
        <span className={styles.muted}>
          {AGENT_LABEL[action.proposedBy.agent] ?? 'Haive'} · {ago(action.createdAt)}
        </span>
      </div>
      <h4 className={styles.actionTitle}>{action.title}</h4>
      {editing ? (
        <div className={styles.editRow}>
          <input className={styles.textInput} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} aria-label="Task title" />
          {'dueDate' in action.params || action.kind !== 'give_task' ? (
            <input className={styles.dateInput} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} aria-label="Due date" />
          ) : null}
        </div>
      ) : (
        <p className={styles.actionDetail}>
          {action.detail}
          {action.params.dueDate && (
            <span className={styles.muted}>
              {' '}
              · <FiClock aria-hidden /> due {action.params.dueDate}
            </span>
          )}
        </p>
      )}
      {!compact && action.insightTitle && <p className={styles.actionWhy}>Because: {action.insightTitle}</p>}
      <div className={styles.actionButtons}>
        <button type="button" className={styles.primaryAction} onClick={() => approve.mutate()} disabled={busy || (editing && !title.trim())}>
          <FiCheck aria-hidden /> {approve.isPending ? 'Running…' : 'Approve'}
        </button>
        {!compact && (
          <button type="button" className={styles.secondaryAction} onClick={() => setEditing((v) => !v)} disabled={busy}>
            <FiEdit2 aria-hidden /> {editing ? 'Keep as prepared' : 'Change'}
          </button>
        )}
        <button type="button" className={styles.ghostAction} onClick={() => reject.mutate()} disabled={busy}>
          <FiX aria-hidden /> Not now
        </button>
      </div>
    </article>
  );
}

function HistoryRow({ action }: { action: AiAction }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  return (
    <li className={styles.historyRow}>
      <button type="button" className={styles.historyMain} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={clsx(styles.statusChip, styles[`s_${action.status}`])}>{STATUS_LABEL[action.status]}</span>
        <span className={styles.historyTitle}>{action.title}</span>
        <span className={styles.muted}>{ago(action.decidedAt ?? action.createdAt)}</span>
        {open ? <FiChevronUp aria-hidden /> : <FiChevronDown aria-hidden />}
      </button>
      {open && (
        <div className={styles.historyDetail}>
          {action.result?.summary && <p>{action.result.summary}</p>}
          {action.error && <p className={styles.errorText}>{action.error}</p>}
          {action.decidedByName && (
            <p className={styles.muted}>
              {action.status === 'rejected' ? 'Put aside' : 'Approved'} by {action.decidedByName}
            </p>
          )}
          <ol className={styles.audit} aria-label="What happened">
            {action.audit.map((a, i) => (
              <li key={i}>
                <span className={styles.muted}>{new Date(a.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span> {a.event}
                {a.note ? ` — ${a.note}` : ''}
              </li>
            ))}
          </ol>
          {action.result?.link && (
            <button type="button" className={styles.ghostAction} onClick={() => navigate(action.result!.link!)}>
              Open
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function PolicyTable({ policy }: { policy: PolicyEntry[] }) {
  return (
    <div className={styles.policy}>
      {[1, 2, 3, 4].map((level) => (
        <div key={level} className={clsx(styles.policyLevel, styles[`level_${level}`])}>
          <h4>{LEVEL_LABEL[level]}</h4>
          <ul>
            {policy
              .filter((p) => p.level === level)
              .map((p) => (
                <li key={p.id}>
                  <strong>{p.label}</strong>
                  <span>{p.how}</span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

// The Action Center: what waits for a yes, everything Haive did (with who
// approved it and what happened), and the rules for what it may do at all.
export function ActionCenter() {
  const waiting = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'actions', 'proposed'], queryFn: () => intelligenceService.actions('proposed'), refetchInterval: 60_000 });
  const history = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'actions', 'history'], queryFn: () => intelligenceService.actions('history') });
  const policy = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'policy'], queryFn: () => intelligenceService.policy(), staleTime: Infinity });

  return (
    <div className={styles.actionCenter}>
      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Waiting for your approval</h2>
        {waiting.isLoading ? (
          <Skeleton height={120} />
        ) : waiting.data?.length ? (
          <div className={styles.actionList}>
            {waiting.data.map((a) => (
              <ActionCard key={a.id} action={a} />
            ))}
          </div>
        ) : (
          <EmptyState
            compact
            icon={FiInbox}
            title="Nothing waiting for approval"
            description="When Haive finds something important it can help with, it prepares the action here. Nothing runs until someone approves it."
          />
        )}
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>What Haive did</h2>
        {history.isLoading ? (
          <Skeleton height={80} />
        ) : history.data?.length ? (
          <ul className={styles.history}>
            {history.data.map((a) => (
              <HistoryRow key={a.id} action={a} />
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>No actions yet.</p>
        )}
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>What Haive may do</h2>
        <p className={styles.sectionHint}>Haive never goes past your own permissions. Approving an action checks again, at that moment, that you may do it.</p>
        {policy.data ? <PolicyTable policy={policy.data} /> : <Skeleton height={160} />}
      </section>
    </div>
  );
}
