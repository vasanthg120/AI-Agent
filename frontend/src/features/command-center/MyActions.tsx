import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FiCheckCircle, FiChevronDown, FiInbox, FiRefreshCw } from 'react-icons/fi';
import clsx from 'clsx';
import { Skeleton } from '@/components/ui';
import { INTELLIGENCE_QUERY, intelligenceService, type Insight, type IntelligenceOverview } from '@/services/intelligenceService';
import { extractErrorMessage } from '@/utils/errors';
import { HistoryRow, PolicyTable } from './ActionHistory';
import { DecisionCard, usePolicy } from './DecisionCard';
import { FindingRow } from './FindingRow';
import { MyTasks } from './MyTasks';
import { AREA, PRIORITY_RANK, isConnectionProblem, sentence, splitFindings } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

/** Issues grouped by the part of the business they're about, the most pressing group first. */
function groupByArea(items: Insight[]) {
  const groups = new Map<string, Insight[]>();
  for (const i of items) groups.set(AREA[i.agent], [...(groups.get(AREA[i.agent]) ?? []), i]);
  return [...groups.entries()]
    .map(([area, list]) => ({ area, list, rank: Math.min(...list.map((i) => (isConnectionProblem(i) ? -1 : PRIORITY_RANK[i.priority]))) }))
    .sort((a, b) => a.rank - b.rank || b.list.length - a.list.length);
}

/**
 * My Actions: only what needs a person. Decisions Haive prepared (approve,
 * edit or dismiss), issues it can't sort out on its own, and tasks assigned to
 * you. Trends and opportunities are on Home; what was already decided, and
 * what Haive may do at all, are folded away at the bottom.
 */
export function MyActions({ data, showBusiness }: { data: IntelligenceOverview; showBusiness: boolean }) {
  const { hash } = useLocation();
  const waiting = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'actions', 'proposed'], queryFn: () => intelligenceService.actions('proposed'), refetchInterval: 60_000 });
  const decisions = useMemo(() => waiting.data ?? data.actions.filter((a) => a.status === 'proposed'), [waiting.data, data.actions]);
  const { issues } = useMemo(() => splitFindings(data.insights, decisions), [data.insights, decisions]);
  const insightById = useMemo(() => new Map(data.insights.map((i) => [i.id, i])), [data.insights]);
  const groups = useMemo(() => groupByArea(issues), [issues]);

  // Arriving from Home's "See tasks": straight to them.
  useEffect(() => {
    if (hash === '#tasks') document.getElementById('tasks')?.scrollIntoView({ block: 'start' });
  }, [hash]);

  return (
    <div className={s.stack}>
      <section id="decisions" className={s.card} aria-labelledby="decisions-title">
        <div className={s.cardHead}>
          <h2 id="decisions-title" className={s.cardTitle}>
            Your decisions {decisions.length > 0 && <span className={s.count}>{decisions.length}</span>}
          </h2>
          <span className={s.metaLine}>Haive prepared these. Nothing runs until you approve.</span>
        </div>
        {waiting.isLoading && !data.actions.length ? (
          <Skeleton height={140} />
        ) : waiting.isError && !decisions.length ? (
          <p className={s.inlineError} role="status">
            {sentence(extractErrorMessage(waiting.error))}{' '}
            <button type="button" className={cc.linkButton} onClick={() => void waiting.refetch()}>
              <FiRefreshCw aria-hidden /> Try again
            </button>
          </p>
        ) : decisions.length ? (
          <div className={s.list}>
            {decisions.map((a) => (
              <DecisionCard key={a.id} action={a} insight={a.insightId ? insightById.get(a.insightId) : undefined} showBusiness={showBusiness} />
            ))}
          </div>
        ) : (
          <div className={s.calm}>
            <FiInbox aria-hidden />
            <div>
              <strong>No decisions waiting.</strong>
              <span>When Haive prepares something it may not do on its own, it waits here for your yes.</span>
            </div>
          </div>
        )}
      </section>

      <section id="attention" className={s.card} aria-labelledby="attention-title">
        <div className={s.cardHead}>
          <h2 id="attention-title" className={s.cardTitle}>
            Needs attention {issues.length > 0 && <span className={s.count}>{issues.length}</span>}
          </h2>
          <span className={s.metaLine}>What Haive can’t sort out on its own. Open one to see why, what Haive saw and what it recommends.</span>
        </div>
        {groups.length && groups.some((g) => g.list.length > 1) ? (
          <div className={s.groups}>
            {groups.map((g) => (
              <div key={g.area} className={s.group}>
                <h3 className={s.groupTitle}>
                  {g.area} <span>{g.list.length}</span>
                </h3>
                <div className={s.list}>
                  {g.list.map((i) => (
                    <FindingRow key={i.id} insight={i} showBusiness={showBusiness} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : groups.length ? (
          // One issue per area: each line names its area already, so no headings.
          <div className={s.list}>
            {groups.map((g) => (
              <FindingRow key={g.list[0].id} insight={g.list[0]} showBusiness={showBusiness} />
            ))}
          </div>
        ) : (
          <div className={s.calm}>
            <FiCheckCircle aria-hidden />
            <div>
              <strong>Nothing needs attention right now.</strong>
              <span>Haive keeps watching and adds anything it can’t sort out here.</span>
            </div>
          </div>
        )}
      </section>

      <MyTasks />

      <Fold id="history" title="What Haive did" hint="Every decision: who made it, and what happened">
        <History />
      </Fold>
      <Fold id="policy" title="What Haive may do" hint="Haive never goes past your own permissions">
        <Policy />
      </Fold>
    </div>
  );
}

/** A section that loads and shows its content only when opened. */
function Fold({ id, title, hint, children }: { id: string; title: string; hint: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={clsx(s.card, s.fold)}>
      <button type="button" className={s.foldHead} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={`fold-${id}`}>
        <span className={s.cardTitle}>{title}</span>
        <span className={s.metaLine}>{hint}</span>
        <FiChevronDown aria-hidden className={clsx(s.chevron, open && s.chevronUp)} />
      </button>
      {open && (
        <div id={`fold-${id}`} className={s.foldBody}>
          {children}
        </div>
      )}
    </section>
  );
}

function History() {
  const history = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'actions', 'history'], queryFn: () => intelligenceService.actions('history') });
  if (history.isLoading) return <Skeleton height={80} />;
  if (history.isError)
    return (
      <p className={s.inlineError} role="status">
        {sentence(extractErrorMessage(history.error))}{' '}
        <button type="button" className={cc.linkButton} onClick={() => void history.refetch()}>
          <FiRefreshCw aria-hidden /> Try again
        </button>
      </p>
    );
  if (!history.data?.length) return <p className={s.metaLine}>Nothing decided yet.</p>;
  return (
    <ul className={cc.history}>
      {history.data.map((a) => (
        <HistoryRow key={a.id} action={a} />
      ))}
    </ul>
  );
}

function Policy() {
  const policy = usePolicy();
  if (policy.isLoading) return <Skeleton height={160} />;
  if (policy.isError || !policy.data)
    return (
      <p className={s.inlineError} role="status">
        {sentence(extractErrorMessage(policy.error))}{' '}
        <button type="button" className={cc.linkButton} onClick={() => void policy.refetch()}>
          <FiRefreshCw aria-hidden /> Try again
        </button>
      </p>
    );
  return (
    <>
      <p className={s.metaLine}>Approving checks again, at that moment, that you’re allowed to do it yourself.</p>
      <PolicyTable policy={policy.data} />
    </>
  );
}
