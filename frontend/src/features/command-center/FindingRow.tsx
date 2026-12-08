import { useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiArrowUpRight, FiCheck, FiChevronDown, FiMessageCircle, FiThumbsDown, FiThumbsUp, FiX } from 'react-icons/fi';
import { INTELLIGENCE_QUERY, intelligenceService, type Evidence, type Insight } from '@/services/intelligenceService';
import { openDealDrawer } from '@/stores/dealDrawerStore';
import { useAuthStore } from '@/stores/authStore';
import { extractErrorMessage } from '@/utils/errors';
import { askHaive } from './askHaive';
import { ago } from './format';
import { AREA, findingWord, isChange, isConnectionProblem } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

const SHOWN_EVIDENCE = 3;
const EASE = [0.16, 1, 0.3, 1] as const;

function toneOf(i: Insight): string {
  if (isConnectionProblem(i)) return 'connection';
  if (i.tone === 'positive') return 'positive';
  if (i.tone === 'opportunity') return 'opportunity';
  if (i.priority === 'critical') return 'urgent';
  if (i.priority === 'high') return 'important';
  return 'normal';
}

/**
 * One thing Haive noticed, as a single line: what it is, how pressing, and the
 * one next step. Opened, it explains why it matters, what Haive saw (each
 * record opens), what was already done and what Haive recommends: a
 * recommendation is only prepared for your decision, never done from here.
 */
export function FindingRow({ insight, showBusiness, quickAction = true, tag }: { insight: Insight; showBusiness?: boolean; quickAction?: boolean; tag?: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useAuthStore((st) => st.user?.id);
  const [open, setOpen] = useState(false);
  const [allEvidence, setAllEvidence] = useState(false);
  const bodyId = useId();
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
      toast.success(action.status === 'proposed' ? 'Prepared. It’s waiting for your decision — nothing runs until you approve it.' : `This was already ${action.status === 'done' ? 'done' : 'decided'}.`);
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const feedback = useMutation({
    mutationFn: (useful: boolean) => intelligenceService.feedback(insight.id, useful),
    onSuccess: () => {
      toast.success('Thanks — this helps Haive decide what to raise.');
      refresh();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const myFeedback = insight.feedback?.find((f) => f.by === me);
  const discuss = () => askHaive(insight.discussPrompt, { kind: 'insight', id: insight.id, label: insight.title });

  const openEvidence = (e: Evidence) => {
    if ((e.source === 'deals' || e.source === 'quotes') && e.ref) openDealDrawer(e.ref);
    else if (e.link) navigate(e.link);
  };
  const clickable = (e: Evidence) => !!(((e.source === 'deals' || e.source === 'quotes') && e.ref) || e.link);
  const evidence = allEvidence ? insight.evidence : insight.evidence.slice(0, SHOWN_EVIDENCE);

  // The one next step shown on the line itself.
  const first = insight.suggestedActions[0];
  const quick = !quickAction
    ? null
    : isConnectionProblem(insight) && insight.link
      ? { label: 'Fix connection', run: () => navigate(insight.link!), hint: 'Open the connection to reconnect it' }
      : first
        ? { label: first.label, run: () => prepare.mutate(0), hint: 'Prepares it for your decision; nothing runs until you approve it' }
        : insight.link
          ? { label: 'Open', run: () => navigate(insight.link!), hint: 'Open the records behind this' }
          : { label: 'Ask Haive', run: discuss, hint: 'Talk it through with Haive' };

  return (
    <article className={clsx(s.row, open && s.rowOpen)} data-tone={toneOf(insight)}>
      <div className={s.rowHead}>
        <button type="button" className={s.rowToggle} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={bodyId}>
          <span className={s.mark} aria-hidden />
          <span className={s.rowText}>
            <span className={s.rowTitle}>{insight.title}</span>
            <span className={s.rowMeta}>
              {tag && <span className={s.tag}>{tag}</span>}
              <span className={s.word}>{findingWord(insight)}</span>
              <span>{AREA[insight.agent]}</span>
              {showBusiness && <span>{insight.businessName}</span>}
              <span>Noticed {ago(insight.firstSeenAt)}</span>
              {insight.lastAction && (
                <span className={s.doneWord}>
                  <FiCheck aria-hidden /> Haive took a step
                </span>
              )}
            </span>
          </span>
        </button>
        {quick && (
          <button type="button" className={clsx(cc.secondaryAction, s.rowAction)} onClick={quick.run} disabled={prepare.isPending} title={quick.hint}>
            {prepare.isPending && first ? 'Preparing…' : quick.label}
          </button>
        )}
        <button type="button" className={s.chevronButton} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={bodyId} aria-label={open ? 'Hide details' : 'Show details'}>
          <FiChevronDown className={s.chevron} aria-hidden />
        </button>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            id={bodyId}
            className={s.rowBodyWrap}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: EASE }}
          >
            <div className={s.rowBody}>
              <section className={s.block}>
                <h4 className={s.blockLabel}>Why it matters</h4>
                <p>{insight.whyItMatters}</p>
              </section>

              {insight.evidence.length > 0 && (
                <section className={s.block}>
                  <h4 className={s.blockLabel}>What Haive saw</h4>
                  <ul className={s.evidence}>
                    {evidence.map((e, i) => (
                      <li key={`${e.label}-${i}`}>
                        {clickable(e) ? (
                          <button type="button" className={s.evidenceRow} onClick={() => openEvidence(e)}>
                            <span className={s.evidenceLabel}>{e.label}</span>
                            <span className={s.evidenceValue}>{e.value}</span>
                            <FiArrowUpRight aria-hidden className={s.evidenceIcon} />
                          </button>
                        ) : (
                          <div className={s.evidenceRow}>
                            <span className={s.evidenceLabel}>{e.label}</span>
                            <span className={s.evidenceValue}>{e.value}</span>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                  {insight.evidence.length > SHOWN_EVIDENCE && (
                    <button type="button" className={cc.linkButton} onClick={() => setAllEvidence((v) => !v)}>
                      {allEvidence ? 'Show less' : `Show all ${insight.evidence.length}`}
                    </button>
                  )}
                </section>
              )}

              {insight.lastAction && (
                <section className={s.block}>
                  <h4 className={s.blockLabel}>Already done</h4>
                  <p className={s.doneLine}>
                    <FiCheck aria-hidden /> {insight.lastAction.summary} · {ago(insight.lastAction.at)}
                  </p>
                </section>
              )}

              {insight.suggestedActions.length > 0 && (
                <section className={s.block}>
                  <h4 className={s.blockLabel}>Haive recommends</h4>
                  <div className={s.recommend}>
                    {insight.suggestedActions.map((a, i) => (
                      <button key={`${a.kind}-${i}`} type="button" className={cc.secondaryAction} onClick={() => prepare.mutate(i)} disabled={prepare.isPending}>
                        {a.label}
                      </button>
                    ))}
                  </div>
                  <p className={s.fineprint}>Choosing one prepares it for your decision. Nothing runs until you approve it.</p>
                </section>
              )}

              <footer className={s.rowFooter}>
                <button type="button" className={cc.ghostAction} onClick={discuss}>
                  <FiMessageCircle aria-hidden /> Ask Haive about this
                </button>
                {insight.link && (
                  <button type="button" className={cc.ghostAction} onClick={() => navigate(insight.link!)}>
                    Open <FiArrowUpRight aria-hidden />
                  </button>
                )}
                <span className={cc.spacer} />
                <span className={s.feedback} role="group" aria-label="Was this useful?">
                  <button type="button" className={clsx(cc.iconAction, myFeedback?.useful === true && cc.iconOn)} onClick={() => feedback.mutate(true)} aria-label="Useful" title="Useful" aria-pressed={myFeedback?.useful === true}>
                    <FiThumbsUp aria-hidden />
                  </button>
                  <button type="button" className={clsx(cc.iconAction, myFeedback?.useful === false && cc.iconOn)} onClick={() => feedback.mutate(false)} aria-label="Not useful" title="Not useful" aria-pressed={myFeedback?.useful === false}>
                    <FiThumbsDown aria-hidden />
                  </button>
                </span>
                {insight.status === 'open' && (
                  <button type="button" className={cc.ghostAction} onClick={() => dismiss.mutate()} disabled={dismiss.isPending}>
                    <FiX aria-hidden /> Dismiss
                  </button>
                )}
              </footer>
              {!isChange(insight) && <p className={s.fineprint}>Haive keeps checking and clears this on its own once it’s sorted.</p>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </article>
  );
}
