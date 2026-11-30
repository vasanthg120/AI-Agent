import { useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiArrowRight, FiCheckCircle, FiCpu, FiGrid, FiRefreshCw, FiSend, FiShield, FiSun, FiTrendingUp, FiZap } from 'react-icons/fi';
import { EmptyState, PageHeader, Skeleton, Tabs } from '@/components/ui';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { BriefingCard } from '@/components/assistant/AssistantBriefing';
import { assistantVoice } from '@/components/assistant/AssistantVoice';
import { useAssistantStore } from '@/stores/assistantStore';
import { INTELLIGENCE_QUERY, intelligenceService, type AgentId, type Insight } from '@/services/intelligenceService';
import { extractErrorMessage } from '@/utils/errors';
import { ActionCard, ActionCenter } from './ActionCenter';
import { AgentWorkforce } from './AgentWorkforce';
import { InsightCard } from './InsightCard';
import { OperationsFeed } from './OperationsFeed';
import { askHaive } from './askHaive';
import { AGENT_SHORT, ago } from './format';
import { useIntelligenceLive } from './useIntelligenceLive';
import styles from './CommandCenter.module.css';

type Tab = 'overview' | 'actions' | 'agents';
const TAB_PATH: Record<Tab, string> = { overview: '/command-center', actions: '/command-center/actions', agents: '/command-center/agents' };
const STARTERS = ['What needs my attention today?', 'Why did sales change this month?', 'Which customers should we follow up first?', 'How is the team doing on calls?'];
const FILTERS: (AgentId | 'all')[] = ['all', 'sales', 'customer', 'calls', 'employee', 'business', 'finance', 'orchestrator'];

function tabOf(pathname: string): Tab {
  if (pathname.startsWith(TAB_PATH.actions)) return 'actions';
  if (pathname.startsWith(TAB_PATH.agents)) return 'agents';
  return 'overview';
}

// The AI Command Center — Haive's home: what it found on its own (and why it
// matters), what it has prepared for approval, what its agents are doing right
// now, and a place to ask it anything. Everything here is counted by the
// background agents (no AI is spent to show it); the AI is used when you
// discuss something or ask.
export function CommandCenterPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tab = tabOf(location.pathname);
  // A phone gets short tab names, so all three fit.
  const phone = useMediaQuery('(max-width: 640px)');
  useIntelligenceLive();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: [INTELLIGENCE_QUERY, 'overview'],
    queryFn: () => intelligenceService.overview(),
    refetchInterval: 60_000,
  });
  const scan = useMutation({
    mutationFn: () => intelligenceService.scan(),
    onSuccess: () => {
      toast.success('Haive’s agents are looking now. New findings appear here as they come in.');
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] }), 4000);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const showBusiness = (data?.businesses.length ?? 0) > 1;
  const lastRun = data?.runs.find((r) => r.status !== 'running');
  const running = data?.runs.filter((r) => r.status === 'running').length ?? 0;

  return (
    <div className={styles.page}>
      <PageHeader
        title="AI Command Center"
        icon={FiGrid}
        subtitle="What Haive found on its own, what it has prepared for you, and what its agents are doing right now."
        meta={
          data && (
            <span className={styles.watching}>
              <span className={clsx(styles.pulse, running > 0 && styles.pulseBusy)} aria-hidden />
              {running > 0 ? `${running} agent${running === 1 ? '' : 's'} looking now` : 'Haive is watching'}
              {lastRun ? ` · last look ${ago(lastRun.startedAt)}` : ''}
              {data.businesses.length > 1 ? ` · ${data.businesses.length} businesses` : ''}
            </span>
          )
        }
        actions={
          data?.wholeBusiness && (
            <button type="button" className={styles.secondaryAction} onClick={() => scan.mutate()} disabled={scan.isPending}>
              <FiRefreshCw aria-hidden className={scan.isPending ? styles.spin : undefined} /> Look now
            </button>
          )
        }
      />

      <Tabs
        items={[
          { id: 'overview', label: 'Overview', icon: <FiGrid /> },
          { id: 'actions', label: `${phone ? 'Actions' : 'Action Center'}${data?.counts.actionsWaiting ? ` (${data.counts.actionsWaiting})` : ''}`, icon: <FiShield /> },
          { id: 'agents', label: phone ? 'Agents' : 'Agent Workforce', icon: <FiCpu /> },
        ]}
        activeId={tab}
        onChange={(id) => navigate(TAB_PATH[id as Tab])}
      />

      {tab === 'actions' && <ActionCenter />}
      {tab === 'agents' && <AgentWorkforce showBusiness={showBusiness} />}
      {tab === 'overview' &&
        (isLoading ? (
          <div className={styles.grid}>
            <Skeleton height={420} />
            <Skeleton height={420} />
          </div>
        ) : isError || !data ? (
          <EmptyState
            title="Couldn’t load the Command Center"
            description="Please try again in a moment."
            action={
              <button type="button" className={styles.secondaryAction} onClick={() => void refetch()}>
                Try again
              </button>
            }
          />
        ) : (
          <Overview data={data} showBusiness={showBusiness} />
        ))}
    </div>
  );
}

function Overview({ data, showBusiness }: { data: NonNullable<Awaited<ReturnType<typeof intelligenceService.overview>>>; showBusiness: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const briefing = useAssistantStore((s) => s.briefing);
  const [filter, setFilter] = useState<AgentId | 'all'>('all');
  const [question, setQuestion] = useState('');
  const [preparing, setPreparing] = useState(false);

  const { attention, good } = useMemo(() => {
    const shown = data.insights.filter((i) => filter === 'all' || i.agent === filter);
    return {
      attention: shown.filter((i) => i.tone !== 'positive' && i.priority !== 'low'),
      good: shown.filter((i) => i.tone === 'positive' || i.priority === 'low'),
    };
  }, [data.insights, filter]);
  const filters = FILTERS.filter((f) => f === 'all' || data.counts.byAgent[f]);
  const urgent = (data.counts.byPriority.critical ?? 0) + (data.counts.byPriority.high ?? 0);

  const briefMe = async () => {
    setPreparing(true);
    try {
      await assistantVoice.briefMe(queryClient);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setPreparing(false);
    }
  };

  return (
    <div className={styles.grid}>
      <div className={styles.main}>
        <section className={styles.briefing}>
          <div className={styles.briefingHead}>
            <FiSun aria-hidden />
            <div>
              <h2>{urgent ? `${urgent} thing${urgent === 1 ? '' : 's'} need${urgent === 1 ? 's' : ''} your attention` : data.counts.open ? 'Nothing urgent right now' : 'All clear'}</h2>
              <p>
                {data.counts.open} open finding{data.counts.open === 1 ? '' : 's'} · {data.counts.resolvedThisWeek} resolved this week
                {data.counts.actionsWaiting ? ` · ${data.counts.actionsWaiting} action${data.counts.actionsWaiting === 1 ? '' : 's'} waiting for approval` : ''}
              </p>
            </div>
          </div>
          {briefing ? (
            <BriefingCard briefing={briefing} compact />
          ) : (
            <button type="button" className={styles.briefMe} onClick={() => void briefMe()} disabled={preparing}>
              <FiSun aria-hidden /> {preparing ? 'Preparing your briefing…' : 'Brief me on today'}
            </button>
          )}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>Needs your attention</h2>
            {filters.length > 2 && (
              <div className={styles.filters} role="group" aria-label="Show findings from">
                {filters.map((f) => (
                  <button key={f} type="button" className={clsx(styles.filter, filter === f && styles.filterOn)} onClick={() => setFilter(f)}>
                    {f === 'all' ? 'All' : AGENT_SHORT[f]}
                    {f !== 'all' && <span>{data.counts.byAgent[f]}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          {attention.length ? (
            <div className={styles.insights}>
              {attention.map((i) => (
                <InsightCard key={i.id} insight={i} showBusiness={showBusiness} />
              ))}
            </div>
          ) : (
            <EmptyState
              compact
              icon={FiCheckCircle}
              title="Nothing needs your attention right now"
              description="Haive’s agents look again every 30 minutes and whenever a call, an email, a CRM change or a task comes in."
            />
          )}
        </section>

        {good.length > 0 && (
          <section className={styles.section}>
            <h2 className={styles.sectionTitle}>
              <FiTrendingUp aria-hidden /> Good news and opportunities
            </h2>
            <div className={styles.insights}>
              {good.map((i) => (
                <InsightCard key={i.id} insight={i} showBusiness={showBusiness} />
              ))}
            </div>
          </section>
        )}
      </div>

      <aside className={styles.aside}>
        <section className={clsx(styles.panel, styles.askPanel)}>
          <h2 className={styles.panelTitle}>Ask Haive</h2>
          <form
            className={styles.askForm}
            onSubmit={(e) => {
              e.preventDefault();
              askHaive(question, null);
              setQuestion('');
            }}
          >
            <input className={styles.textInput} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Ask about anything in the business…" maxLength={2000} />
            <button type="submit" className={styles.sendButton} disabled={!question.trim()} aria-label="Ask">
              <FiSend aria-hidden />
            </button>
          </form>
          <div className={styles.starters}>
            {STARTERS.map((q) => (
              <button key={q} type="button" className={styles.starter} onClick={() => askHaive(q, null)}>
                {q}
              </button>
            ))}
          </div>
        </section>

        <section className={styles.panel}>
          <div className={styles.panelHead}>
            <h2 className={styles.panelTitle}>
              <FiZap aria-hidden /> Waiting for your approval
            </h2>
            {data.counts.actionsWaiting > 0 && (
              <button type="button" className={styles.linkButton} onClick={() => navigate(TAB_PATH.actions)}>
                All {data.counts.actionsWaiting} <FiArrowRight aria-hidden />
              </button>
            )}
          </div>
          {data.actions.length ? (
            <div className={styles.actionList}>
              {data.actions.slice(0, 3).map((a) => (
                <ActionCard key={a.id} action={a} compact />
              ))}
            </div>
          ) : (
            <p className={styles.muted}>Nothing to approve. Haive prepares actions here when it finds something important it can help with.</p>
          )}
        </section>

        <section className={styles.panel}>
          <div className={styles.panelHead}>
            <h2 className={styles.panelTitle}>
              <FiCpu aria-hidden /> Active AI operations
            </h2>
            <button type="button" className={styles.linkButton} onClick={() => navigate(TAB_PATH.agents)}>
              Agents <FiArrowRight aria-hidden />
            </button>
          </div>
          <OperationsFeed runs={data.runs} showBusiness={showBusiness} limit={6} />
        </section>

        <section className={styles.panel}>
          <h2 className={styles.panelTitle}>Recent intelligence</h2>
          <RecentList items={data.recent} />
        </section>
      </aside>
    </div>
  );
}

function RecentList({ items }: { items: Insight[] }) {
  if (items.length === 0) return <p className={styles.muted}>Nothing new this week.</p>;
  return (
    <ul className={styles.recent}>
      {items.slice(0, 8).map((i) => (
        <li key={i.id}>
          <span className={clsx(styles.recentDot, i.status === 'resolved' ? styles.recentResolved : i.tone === 'positive' ? styles.recentGood : styles.recentNew)} aria-hidden />
          <div>
            <p>{i.title}</p>
            <span className={styles.muted}>
              {i.status === 'resolved' ? `Cleared ${ago(i.resolvedAt)}` : i.status === 'dismissed' ? `Dismissed ${ago(i.dismissedAt)}` : `Found ${ago(i.firstSeenAt)}`} · {AGENT_SHORT[i.agent]}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
