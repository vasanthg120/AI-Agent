import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiArrowUpRight, FiCheck, FiChevronDown, FiClock, FiEdit2, FiShield, FiX } from 'react-icons/fi';
import { INTELLIGENCE_QUERY, intelligenceService, type AiAction, type Insight } from '@/services/intelligenceService';
import { extractErrorMessage } from '@/utils/errors';
import { ago } from './format';
import { AREA, LEVEL_WHY } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

function dueLabel(date: string | undefined): string {
  if (!date) return '';
  const d = new Date(`${date}T00:00:00`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/** The server's policy table (what Haive may do, and how): fetched once. */
export function usePolicy(enabled = true) {
  return useQuery({ queryKey: [INTELLIGENCE_QUERY, 'policy'], queryFn: () => intelligenceService.policy(), staleTime: Infinity, enabled });
}

/**
 * One action Haive has prepared and may not carry out without a person: what
 * happened, why it matters, what Haive recommends and why it needs you.
 * Approve it as prepared, change it first, or dismiss it. Approving re-checks,
 * at that moment, that you may do it. `compact` (Home) starts as a summary;
 * Review opens the whole explanation in place.
 */
export function DecisionCard({ action, insight, showBusiness, compact, tag }: { action: AiAction; insight?: Insight; showBusiness?: boolean; compact?: boolean; tag?: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [reviewing, setReviewing] = useState(!compact);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(action.params.title ?? '');
  const [dueDate, setDueDate] = useState(action.params.dueDate ?? '');
  const policy = usePolicy();
  const entry = policy.data?.find((p) => p.id === action.kind);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });

  const approve = useMutation({
    mutationFn: () => intelligenceService.approve(action.id, editing ? { title, dueDate: dueDate || undefined } : {}),
    onSuccess: (done) => {
      if (done.status === 'done') toast.success(done.result?.summary ?? 'Done.');
      else toast.error(done.error ?? 'Haive couldn’t complete this. Nothing was changed.');
      refresh();
    },
    onError: (err) => {
      toast.error(extractErrorMessage(err));
      refresh();
    },
  });
  const dismiss = useMutation({
    mutationFn: () => intelligenceService.reject(action.id),
    onSuccess: () => {
      toast('Dismissed. Haive won’t prepare this again unless the situation changes.');
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const busy = approve.isPending || dismiss.isPending || action.status === 'executing';
  const why = `${LEVEL_WHY[entry?.level ?? action.level] ?? ''} ${entry?.how ?? ''}`.trim();
  const happened = action.insightTitle ?? insight?.title;

  return (
    <article className={clsx(s.decision, compact && s.decisionCompact)} aria-busy={busy}>
      <header className={s.decisionHead}>
        {tag && <span className={s.tag}>{tag}</span>}
        <span className={s.decisionChip}>
          <FiShield aria-hidden /> Your decision
        </span>
        <span className={s.metaLine}>
          {AREA[action.proposedBy.agent] ?? 'Haive'}
          {showBusiness && action.businessName ? ` · ${action.businessName}` : ''} · prepared {ago(action.createdAt)}
        </span>
      </header>
      <h3 className={s.decisionTitle}>{action.title}</h3>

      {editing ? (
        <div className={s.editGrid}>
          <label>
            <span>Task</span>
            <input className={cc.textInput} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} autoFocus />
          </label>
          {'dueDate' in action.params || action.kind !== 'give_task' ? (
            <label>
              <span>Due</span>
              <input className={cc.dateInput} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </label>
          ) : null}
        </div>
      ) : (
        <dl className={s.facts}>
          {happened && (
            <div>
              <dt>What happened</dt>
              <dd>{happened}</dd>
            </div>
          )}
          {reviewing && insight?.whyItMatters && (
            <div>
              <dt>Why it matters</dt>
              <dd>{insight.whyItMatters}</dd>
            </div>
          )}
          {(action.detail || action.params.dueDate) && (
            <div>
              <dt>Haive recommends</dt>
              <dd>
                {action.detail}
                {action.params.dueDate && (
                  <span className={s.due}>
                    <FiClock aria-hidden /> due {dueLabel(action.params.dueDate)}
                  </span>
                )}
              </dd>
            </div>
          )}
          {reviewing && why && (
            <div>
              <dt>Why it needs you</dt>
              <dd>{why}</dd>
            </div>
          )}
        </dl>
      )}

      <div className={s.decisionButtons}>
        <button type="button" className={cc.primaryAction} onClick={() => approve.mutate()} disabled={busy || (editing && !title.trim())}>
          <FiCheck aria-hidden /> {approve.isPending || action.status === 'executing' ? 'Working…' : editing ? 'Approve with changes' : 'Approve'}
        </button>
        {reviewing ? (
          <button type="button" className={cc.secondaryAction} onClick={() => setEditing((v) => !v)} disabled={busy}>
            <FiEdit2 aria-hidden /> {editing ? 'Keep as prepared' : 'Edit'}
          </button>
        ) : (
          <button type="button" className={cc.secondaryAction} onClick={() => setReviewing(true)} disabled={busy} aria-expanded={false}>
            Review <FiChevronDown aria-hidden />
          </button>
        )}
        <button type="button" className={cc.ghostAction} onClick={() => dismiss.mutate()} disabled={busy} title="Don’t do this. Haive won’t prepare it again unless the situation changes.">
          <FiX aria-hidden /> Dismiss
        </button>
        {reviewing && insight?.link && (
          <button type="button" className={cc.ghostAction} onClick={() => navigate(insight.link!)} disabled={busy}>
            Open <FiArrowUpRight aria-hidden />
          </button>
        )}
      </div>
      {reviewing && <p className={s.fineprint}>Nothing happens until you approve. Haive checks again, at that moment, that you’re allowed to do it.</p>}
    </article>
  );
}
