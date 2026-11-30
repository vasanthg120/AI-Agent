import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { FiActivity, FiAlertTriangle, FiCpu, FiEye, FiInbox, FiTool } from 'react-icons/fi';
import { Skeleton } from '@/components/ui';
import { INTELLIGENCE_QUERY, intelligenceService, type AgentProfile } from '@/services/intelligenceService';
import { OperationsFeed } from './OperationsFeed';
import { ago, duration } from './format';
import styles from './CommandCenter.module.css';

function AgentCard({ agent }: { agent: AgentProfile }) {
  const s = agent.stats;
  return (
    <article className={styles.agent}>
      <header className={styles.agentHead}>
        <span className={styles.agentIcon} aria-hidden>
          <FiCpu />
        </span>
        <div>
          <h3>{agent.name}</h3>
          <span className={clsx(styles.agentState, s?.lastStatus === 'failed' && styles.agentFailed)}>
            {s?.lastRunAt ? `${s.lastStatus === 'failed' ? 'Last look failed' : 'Last looked'} ${ago(s.lastRunAt)}` : agent.id === 'action' ? 'Runs when you approve' : 'Not run yet'}
          </span>
        </div>
      </header>
      <p className={styles.agentRole}>{agent.role}</p>
      <dl className={styles.agentStats}>
        <div>
          <dt>Open</dt>
          <dd>{agent.open}</dd>
        </div>
        <div>
          <dt>Runs (7d)</dt>
          <dd>{s?.runs ?? 0}</dd>
        </div>
        <div>
          <dt>Failed</dt>
          <dd className={s?.failed ? styles.errorText : undefined}>{s?.failed ?? 0}</dd>
        </div>
        <div>
          <dt>Avg. time</dt>
          <dd>{duration(s?.avgMs) || '—'}</dd>
        </div>
      </dl>
      <div className={styles.agentLists}>
        <p>
          <FiEye aria-hidden /> <span>{agent.watches.join(' · ')}</span>
        </p>
        <p>
          <FiTool aria-hidden /> <span>{agent.canDo.join(' · ')}</span>
        </p>
        <p className={styles.muted}>AI: {agent.usesAi}</p>
      </div>
    </article>
  );
}

// Agent Workforce: Haive's agents, what each watches and may do, how their
// recent work went, and the state of the event inbox they work from.
export function AgentWorkforce({ showBusiness }: { showBusiness?: boolean }) {
  const { data, isLoading } = useQuery({ queryKey: [INTELLIGENCE_QUERY, 'agents'], queryFn: () => intelligenceService.agents(), refetchInterval: 60_000 });
  if (isLoading || !data) return <Skeleton height={320} />;
  const e = data.events;
  return (
    <div className={styles.workforce}>
      {!data.enabled && (
        <p className={styles.notice}>
          <FiAlertTriangle aria-hidden /> Background agents are switched off on this server (INTELLIGENCE_ENABLED=false). Findings shown are from before.
        </p>
      )}
      <div className={styles.inboxStrip}>
        <span>
          <FiInbox aria-hidden /> <strong>{e.pending}</strong> event{e.pending === 1 ? '' : 's'} waiting
        </span>
        <span>
          <FiActivity aria-hidden /> <strong>{e.processedToday}</strong> handled in the last 24 h{e.lastProcessedAt ? ` (last ${ago(e.lastProcessedAt)})` : ''}
        </span>
        <span className={e.dead ? styles.errorText : undefined}>
          <FiAlertTriangle aria-hidden /> <strong>{e.dead}</strong> set aside after repeated failures
        </span>
      </div>
      <div className={styles.agentGrid}>
        {data.agents.map((a) => (
          <AgentCard key={a.id} agent={a} />
        ))}
      </div>
      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Recent runs</h2>
        <OperationsFeed runs={data.runs} showBusiness={showBusiness} limit={20} />
      </section>
    </div>
  );
}
