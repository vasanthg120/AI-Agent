import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiArrowUpRight, FiCheck, FiChevronDown, FiChevronUp, FiMessageCircle, FiThumbsDown, FiThumbsUp, FiX, FiZap } from 'react-icons/fi';
import { INTELLIGENCE_QUERY, intelligenceService, type Evidence, type Insight } from '@/services/intelligenceService';
import { openDealDrawer } from '@/stores/dealDrawerStore';
import { useAuthStore } from '@/stores/authStore';
import { extractErrorMessage } from '@/utils/errors';
import { askHaive } from './askHaive';
import { AGENT_SHORT, PRIORITY_LABEL, ago } from './format';
import styles from './CommandCenter.module.css';

const SHOWN_EVIDENCE = 3;

// One of Haive's findings: what it found, why it matters, the records it rests
// on, and what can be done — discuss it with Haive, open the records, prepare
// an action for approval, or dismiss it (it comes back if the situation changes).
export function InsightCard({ insight, showBusiness }: { insight: Insight; showBusiness?: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useAuthStore((s) => s.user?.id);
  const [allEvidence, setAllEvidence] = useState(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] });

  const dismiss = useMutation({
    mutationFn: () => intelligenceService.dismiss(insight.id),
    onSuccess: () => {
      toast.success('Dismissed. Haive brings it back if the situation changes.');
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const prepare = useMutation({
    mutationFn: (index: number) => intelligenceService.prepare(insight.id, index),
    onSuccess: (action) => {
      toast.success(action.status === 'proposed' ? 'Prepared: waiting for your approval in the Action Center.' : `This action was already ${action.status}.`);
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const feedback = useMutation({
    mutationFn: (useful: boolean) => intelligenceService.feedback(insight.id, useful),
    onSuccess: () => {
      toast.success('Thanks: this helps Haive tune what it raises.');
      refresh();
    },
  });
  const myFeedback = insight.feedback?.find((f) => f.by === me);

  const openEvidence = (e: Evidence) => {
    if (e.source === 'deals' && e.ref) openDealDrawer(e.ref);
    else if (e.source === 'quotes' && e.ref) openDealDrawer(e.ref);
    else if (e.link) navigate(e.link);
  };
  const clickable = (e: Evidence) => !!(((e.source === 'deals' || e.source === 'quotes') && e.ref) || e.link);
  const evidence = allEvidence ? insight.evidence : insight.evidence.slice(0, SHOWN_EVIDENCE);

  return (
    <article className={clsx(styles.insight, styles[`tone_${insight.tone}`])}>
      <header className={styles.insightHead}>
        <span className={clsx(styles.priority, styles[`p_${insight.priority}`])}>{insight.tone === 'positive' ? 'Good news' : PRIORITY_LABEL[insight.priority]}</span>
        <span className={styles.agentChip}>{AGENT_SHORT[insight.agent]}</span>
        {showBusiness && <span className={styles.muted}>{insight.businessName}</span>}
        <span className={styles.spacer} />
        <span className={styles.muted} title="How sure Haive is that this is real, from how much evidence it has">
          {Math.round(insight.confidence * 100)}% sure
        </span>
        <span className={styles.muted}>· {ago(insight.firstSeenAt)}</span>
      </header>

      <h3 className={styles.insightTitle}>{insight.title}</h3>
      <p className={styles.why}>{insight.whyItMatters}</p>

      {insight.evidence.length > 0 && (
        <ul className={styles.evidence} aria-label="Evidence">
          {evidence.map((e, i) => (
            <li key={`${e.label}-${i}`}>
              {clickable(e) ? (
                <button type="button" className={styles.evidenceRow} onClick={() => openEvidence(e)}>
                  <span className={styles.evidenceLabel}>{e.label}</span>
                  <span className={styles.evidenceValue}>{e.value}</span>
                  <FiArrowUpRight aria-hidden className={styles.evidenceIcon} />
                </button>
              ) : (
                <div className={styles.evidenceRow}>
                  <span className={styles.evidenceLabel}>{e.label}</span>
                  <span className={styles.evidenceValue}>{e.value}</span>
                </div>
              )}
            </li>
          ))}
          {insight.evidence.length > SHOWN_EVIDENCE && (
            <li>
              <button type="button" className={styles.more} onClick={() => setAllEvidence((v) => !v)}>
                {allEvidence ? <FiChevronUp aria-hidden /> : <FiChevronDown aria-hidden />}
                {allEvidence ? 'Show less' : `Show all ${insight.evidence.length}`}
              </button>
            </li>
          )}
        </ul>
      )}

      {insight.lastAction && (
        <p className={styles.actioned}>
          <FiCheck aria-hidden /> {insight.lastAction.summary} · {ago(insight.lastAction.at)}
        </p>
      )}

      <footer className={styles.insightActions}>
        <button type="button" className={styles.primaryAction} onClick={() => askHaive(insight.discussPrompt, { kind: 'insight', id: insight.id, label: insight.title })}>
          <FiMessageCircle aria-hidden /> Discuss with Haive
        </button>
        {insight.suggestedActions.map((a, i) => (
          <button key={`${a.kind}-${i}`} type="button" className={styles.secondaryAction} onClick={() => prepare.mutate(i)} disabled={prepare.isPending} title="Prepares it for your approval; nothing runs yet">
            <FiZap aria-hidden /> {a.label}
          </button>
        ))}
        {insight.link && (
          <button type="button" className={styles.ghostAction} onClick={() => navigate(insight.link!)}>
            Open <FiArrowUpRight aria-hidden />
          </button>
        )}
        <span className={styles.spacer} />
        <span className={styles.feedback} aria-label="Was this useful?">
          <button
            type="button"
            className={clsx(styles.iconAction, myFeedback?.useful === true && styles.iconOn)}
            onClick={() => feedback.mutate(true)}
            aria-label="Useful"
            title="Useful"
          >
            <FiThumbsUp aria-hidden />
          </button>
          <button
            type="button"
            className={clsx(styles.iconAction, myFeedback?.useful === false && styles.iconOn)}
            onClick={() => feedback.mutate(false)}
            aria-label="Not useful"
            title="Not useful"
          >
            <FiThumbsDown aria-hidden />
          </button>
        </span>
        {insight.status === 'open' && (
          <button type="button" className={styles.iconAction} onClick={() => dismiss.mutate()} disabled={dismiss.isPending} aria-label="Dismiss" title="Dismiss">
            <FiX aria-hidden />
          </button>
        )}
      </footer>
    </article>
  );
}
