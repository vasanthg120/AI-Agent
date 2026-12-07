import clsx from 'clsx';
import { FiAlertTriangle, FiCheckCircle, FiLoader } from 'react-icons/fi';
import { AGENT_LABEL, type AgentRun } from '@/services/intelligenceService';
import { TRIGGER_LABEL, ago, duration } from './format';
import styles from './CommandCenter.module.css';

// What Haive's agents are doing and just did: each look at a business by an
// agent, and each approved action, live (updates arrive over the socket).
export function OperationsFeed({ runs, showBusiness, limit = 8 }: { runs: AgentRun[]; showBusiness?: boolean; limit?: number }) {
  if (runs.length === 0) return <p className={styles.muted}>No agent has run yet. They look every 30 minutes and whenever something changes.</p>;
  return (
    <ul className={styles.ops}>
      {runs.slice(0, limit).map((r) => (
        <li key={r.id} className={clsx(styles.op, styles[`op_${r.status}`])}>
          <span className={styles.opIcon} aria-hidden>
            {r.status === 'running' ? <FiLoader className={styles.spin} /> : r.status === 'failed' ? <FiAlertTriangle /> : <FiCheckCircle />}
          </span>
          <div className={styles.opBody}>
            <div className={styles.opHead}>
              <strong>{AGENT_LABEL[r.agent]}</strong>
              {showBusiness && r.businessName && <span className={styles.muted}>{r.businessName}</span>}
            </div>
            <p className={styles.opSummary}>{r.status === 'running' ? 'Looking now…' : r.summary}</p>
            <span className={styles.muted}>
              {TRIGGER_LABEL[r.trigger] ?? r.trigger} · {ago(r.startedAt)}
              {r.durationMs !== undefined && r.status !== 'running' ? ` · ${duration(r.durationMs)}` : ''}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
