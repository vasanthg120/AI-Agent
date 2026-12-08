import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { FiAlertTriangle, FiArrowRight, FiCheckCircle, FiChevronDown, FiClock, FiLoader, FiRefreshCw, FiShield } from 'react-icons/fi';
import { Skeleton } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { INTELLIGENCE_QUERY, intelligenceService, type AgentId, type AgentProfile, type AgentRun, type IntelligenceOverview } from '@/services/intelligenceService';
import { useAuthStore } from '@/stores/authStore';
import { extractErrorMessage } from '@/utils/errors';
import { hasRole } from '@/utils/roles';
import { AgentDetails } from './AgentWorkforce';
import { ago } from './format';
import { AREA, WORK, isChange, isConnectionProblem, plural, sentence } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

const SHOWN_WORK = 8;
const DAY = 24 * 60 * 60 * 1000;

/** What a finished check was, as a sentence about the business. */
const CHECKED: Record<AgentId, string> = {
  orchestrator: 'Checked your mailbox and CRM connections',
  business: 'Compared revenue with last month',
  sales: 'Checked open deals',
  customer: 'Checked customer emails, enquiries and quotations',
  calls: 'Reviewed new sales calls',
  employee: 'Checked the team’s follow-ups and call scores',
  finance: 'Checked quotations awaiting a decision',
  action: 'Carried out an approved action',
};

type Status = 'running' | 'auto' | 'approved' | 'failed';
const STATUS_WORD: Record<Status, string> = { running: 'In progress', auto: 'Done automatically', approved: 'Done after your approval', failed: 'Failed — needs attention' };

const statusOf = (r: AgentRun): Status => (r.status === 'running' ? 'running' : r.status === 'failed' ? 'failed' : r.trigger === 'approval' ? 'approved' : 'auto');

/** Something changed (an issue raised or cleared), an approved action ran, or it failed: worth its own line. */
const notable = (r: AgentRun) => r.status !== 'succeeded' || r.trigger === 'approval' || !!r.created || !!r.resolved;

function sentenceOf(r: AgentRun): { what: string; outcome?: string } {
  if (r.agent === 'action') {
    // The action's own result ("Task given to Priya: …"), as the server recorded it.
    return { what: r.status === 'running' ? r.summary.replace(/^Running:\s*/, 'Carrying out: ') : r.summary || CHECKED.action };
  }
  if (r.status === 'running') return { what: CHECKED[r.agent].replace(/^Checked/, 'Checking').replace(/^Compared/, 'Comparing').replace(/^Reviewed/, 'Reviewing') };
  if (r.status === 'failed') return { what: CHECKED[r.agent], outcome: 'Couldn’t finish this time. Earlier results are kept, and Haive tries again at the next check.' };
  const parts = [r.created ? plural(r.created, 'new thing') + ' raised' : '', r.resolved ? plural(r.resolved, 'issue') + ' cleared up' : ''].filter(Boolean);
  return { what: CHECKED[r.agent], outcome: parts.length ? `${parts.join(', ')}.` : 'Nothing new.' };
}

/** One area's state, in words. */
function areaState(a: AgentProfile, running: Set<AgentId>): { text: string; tone: 'ok' | 'busy' | 'bad' | 'idle' } {
  if (running.has(a.id)) return { text: 'Working on it now', tone: 'busy' };
  if (a.stats?.lastStatus === 'failed') return { text: 'Last check didn’t finish — retrying', tone: 'bad' };
  if (a.stats?.lastRunAt) return { text: `Checked ${ago(a.stats.lastRunAt)}`, tone: 'ok' };
  return { text: a.id === 'action' ? 'Runs when you approve something' : 'Not started yet', tone: 'idle' };
}

/**
 * Haive at Work: what Haive is doing for the business, in plain words. What
 * it's working on now, what it finished on its own, what waits for a person,
 * what failed, and the latest finished work. The technical detail (agents,
 * run log, event inbox) is kept for owners and admins under Advanced details.
 */
export function HaiveAtWork({ data, showBusiness }: { data: IntelligenceOverview; showBusiness: boolean }) {
  const navigate = useNavigate();
  const user = useAuthStore((st) => st.user);
  const admin = hasRole(user, 'owner') || hasRole(user, 'admin');
  const [allWork, setAllWork] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const agents = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'agents'], queryFn: () => intelligenceService.agents(), refetchInterval: 60_000 });

  const runs = useMemo(() => agents.data?.runs ?? data.runs, [agents.data, data.runs]);
  const running = useMemo(() => new Set(runs.filter((r) => r.status === 'running').map((r) => r.agent)), [runs]);
  const recentFailures = runs.filter((r) => r.status === 'failed' && Date.now() - new Date(r.startedAt).getTime() < DAY);
  const connections = data.insights.filter((i) => i.status === 'open' && isConnectionProblem(i));
  const lastDone = runs.find((r) => r.status === 'succeeded');
  const checks7d = (agents.data?.agents ?? []).filter((a) => a.id !== 'action').reduce((n, a) => n + Math.max(0, (a.stats?.runs ?? 0) - (a.stats?.failed ?? 0)), 0);
  const actions7d = agents.data?.agents.find((a) => a.id === 'action')?.stats;
  const failedAreas = new Set(recentFailures.map((r) => r.agent)).size;
  const needsFixing = connections.length + failedAreas;
  // Where each area's open items are: problems in My Actions, changes and opportunities on Home.
  const openByArea = useMemo(() => {
    const m = new Map<AgentId, { actions: number; home: number }>();
    for (const i of data.insights) {
      if (i.status !== 'open') continue;
      const e = m.get(i.agent) ?? { actions: 0, home: 0 };
      if (isChange(i)) e.home += 1;
      else e.actions += 1;
      m.set(i.agent, e);
    }
    return m;
  }, [data.insights]);

  // Recent work: what changed gets a line each; routine checks that found nothing new are folded into one.
  const work = runs.filter(notable);
  const routine = runs.filter((r) => !notable(r));
  const shownWork = allWork ? work : work.slice(0, SHOWN_WORK);

  return (
    <div className={s.stack}>
      <div className={s.stats}>
        <div className={s.stat} data-tone={running.size ? 'busy' : 'idle'}>
          <span className={s.statLabel}>
            <FiLoader aria-hidden /> Working on now
          </span>
          <span className={s.statValue}>{running.size ? plural(running.size, 'thing') : 'Nothing'}</span>
          <span className={s.statSub}>{running.size ? [...running].map((a) => AREA[a]).join(', ') : 'Checks run every 30 minutes and whenever something changes'}</span>
        </div>
        <div className={s.stat} data-tone="ok">
          <span className={s.statLabel}>
            <FiCheckCircle aria-hidden /> Done automatically · 7 days
          </span>
          <span className={s.statValue}>{agents.data ? `${checks7d.toLocaleString()} ${checks7d === 1 ? 'check' : 'checks'}` : '—'}</span>
          <span className={s.statSub}>
            {plural(data.counts.resolvedThisWeek, 'issue')} confirmed cleared up
            {actions7d?.runs ? ` · ${plural(actions7d.runs - actions7d.failed, 'approved action')} carried out` : ''}
          </span>
        </div>
        <button type="button" className={clsx(s.stat, s.statButton)} data-tone={data.counts.actionsWaiting ? 'wait' : 'idle'} onClick={() => navigate(ROUTES.actionCenter)}>
          <span className={s.statLabel}>
            <FiShield aria-hidden /> Waiting for your approval
          </span>
          <span className={s.statValue}>{data.counts.actionsWaiting ? plural(data.counts.actionsWaiting, 'decision') : 'None'}</span>
          <span className={s.statSub}>
            {data.counts.actionsWaiting ? 'Open My Actions' : 'Nothing runs without a yes'} <FiArrowRight aria-hidden />
          </span>
        </button>
        <div className={s.stat} data-tone={needsFixing ? 'bad' : 'ok'}>
          <span className={s.statLabel}>
            <FiAlertTriangle aria-hidden /> Needs fixing
          </span>
          <span className={s.statValue}>{needsFixing ? plural(needsFixing, 'problem') : 'Nothing'}</span>
          <span className={s.statSub}>
            {needsFixing
              ? [connections.length ? `${plural(connections.length, 'connection')} stopped working` : '', failedAreas ? `${plural(failedAreas, 'check')} didn’t finish — retrying` : '']
                  .filter(Boolean)
                  .join(' · ')
              : 'Everything is running smoothly'}
          </span>
        </div>
      </div>

      {lastDone && (
        <p className={s.lastDone}>
          <FiClock aria-hidden /> Last finished {ago(lastDone.finishedAt ?? lastDone.startedAt)}: <strong>{sentenceOf(lastDone).what}</strong>
          {sentenceOf(lastDone).outcome ? ` — ${sentenceOf(lastDone).outcome}` : ''}
        </p>
      )}

      <section className={s.card} aria-labelledby="areas-title">
        <div className={s.cardHead}>
          <h2 id="areas-title" className={s.cardTitle}>
            What Haive looks after
          </h2>
        </div>
        {agents.isLoading ? (
          <Skeleton height={220} />
        ) : agents.isError || !agents.data ? (
          <p className={s.inlineError} role="status">
            {sentence(extractErrorMessage(agents.error))}{' '}
            <button type="button" className={cc.linkButton} onClick={() => void agents.refetch()}>
              <FiRefreshCw aria-hidden /> Try again
            </button>
          </p>
        ) : (
          <ul className={s.areas}>
            {agents.data.agents.map((a) => {
              const state = areaState(a, running);
              const open = openByArea.get(a.id);
              return (
                <li key={a.id} className={s.area}>
                  <span className={s.areaDot} data-tone={state.tone} aria-hidden />
                  <div className={s.areaText}>
                    <strong>{AREA[a.id]}</strong>
                    <span>{WORK[a.id]}</span>
                  </div>
                  <div className={s.areaState}>
                    <span>{state.text}</span>
                    {!!open?.actions && (
                      <button type="button" className={cc.linkButton} onClick={() => navigate(ROUTES.actionCenter)}>
                        {plural(open.actions, 'thing')} to look at
                      </button>
                    )}
                    {!!open?.home && (
                      <button type="button" className={cc.linkButton} onClick={() => navigate(ROUTES.commandCenter)}>
                        {plural(open.home, 'update')} on Home
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={s.card} aria-labelledby="work-title">
        <div className={s.cardHead}>
          <h2 id="work-title" className={s.cardTitle}>
            Recent work
          </h2>
          <span className={s.metaLine}>What Haive did lately, newest first.</span>
        </div>
        {runs.length === 0 ? (
          <p className={s.metaLine}>Haive hasn’t started yet. Its first checks run within 30 minutes of connecting your mailbox or CRM.</p>
        ) : (
          <ul className={s.feed}>
            {shownWork.map((r) => {
              const st = statusOf(r);
              const line = sentenceOf(r);
              return (
                <li key={r.id} className={s.feedItem} data-status={st}>
                  <span className={s.feedStatus}>{STATUS_WORD[st]}</span>
                  <div className={s.feedText}>
                    <span>
                      <strong>{line.what}</strong>
                      {line.outcome ? ` — ${line.outcome}` : ''}
                    </span>
                    <span className={s.metaLine}>
                      {AREA[r.agent]}
                      {showBusiness && r.businessName ? ` · ${r.businessName}` : ''} · {ago(r.finishedAt ?? r.startedAt)}
                    </span>
                  </div>
                </li>
              );
            })}
            {routine.length > 0 && (
              <li className={s.feedItem} data-status="auto">
                <span className={s.feedStatus}>{STATUS_WORD.auto}</span>
                <div className={s.feedText}>
                  <span>
                    <strong>{plural(routine.length, 'routine check')}</strong> — nothing new found.
                  </span>
                  <span className={s.metaLine}>Latest {ago(routine[0].finishedAt ?? routine[0].startedAt)}</span>
                </div>
              </li>
            )}
          </ul>
        )}
        {work.length > SHOWN_WORK && (
          <button type="button" className={cc.linkButton} onClick={() => setAllWork((v) => !v)}>
            {allWork ? 'Show less' : `Show ${work.length - SHOWN_WORK} more`}
          </button>
        )}
      </section>

      {admin && agents.data && (
        <section className={clsx(s.card, s.fold)}>
          <button type="button" className={s.foldHead} onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced} aria-controls="advanced-details">
            <span className={s.cardTitle}>Advanced details</span>
            <span className={s.metaLine}>Agents, run log and event inbox — for admins</span>
            <FiChevronDown aria-hidden className={clsx(s.chevron, advanced && s.chevronUp)} />
          </button>
          {advanced && (
            <div id="advanced-details" className={s.foldBody}>
              <AgentDetails data={agents.data} showBusiness={showBusiness} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
