import { Badge } from '@/components/ui';
import type { IntegrationOverview } from '@/services/workAutomationService';
import { CONNECTION_LABEL, CONNECTION_VARIANT, platformLabel } from './workUtils';
import styles from './Work.module.css';

const fmt = (iso: string) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * Which connected platforms feed this person's To-Do, discovered by the
 * server: on/off, connected or not, and how the last synchronization went.
 * Failures are shown, never hidden behind an empty list.
 */
export function IntegrationsPanel({ data, compact }: { data: IntegrationOverview; compact?: boolean }) {
  const enabled = data.sources.filter((s) => s.enabled);
  const problems = enabled.filter((s) => !s.healthy && s.connection.state !== 'not_connected');
  return (
    <div className={styles.list} data-testid="integrations-panel">
      {problems.length > 0 && (
        <div className={styles.note} role="alert">
          {problems.length === 1 ? 'One integration' : `${problems.length} integrations`} could not be read: tasks from{' '}
          {problems.map((p) => p.label).join(', ')} may be missing or show as “Unable to verify”.
        </div>
      )}
      {enabled.map((s) => (
        <div key={s.id} className={styles.row} data-testid={`integration-${s.id}`}>
          <div className={styles.rowMain}>
            <span className={styles.title}>{s.label}</span>
            <div className={styles.meta}>
              <Badge variant={CONNECTION_VARIANT[s.connection.state]}>{CONNECTION_LABEL[s.connection.state]}</Badge>
              {s.connection.platforms && s.connection.platforms.length > 0 && <span>{s.connection.platforms.map(platformLabel).join(', ')}</span>}
              {s.lastRun ? (
                <span>
                  Last sync {fmt(s.lastRun.at)}
                  {s.lastRun.status !== 'ok' && (
                    <>
                      {' '}
                      — <span className={styles.error}>{s.lastRun.status === 'failed' ? 'failed' : 'incomplete'}</span>
                    </>
                  )}
                </span>
              ) : (
                <span>Not synchronized yet</span>
              )}
            </div>
            {s.connection.detail && s.connection.state !== 'connected' && <span className={styles.evidence}>{s.connection.detail}</span>}
            {s.lastRun?.status === 'failed' && s.lastRun.error && <span className={styles.error}>{s.lastRun.error}</span>}
          </div>
        </div>
      ))}
      {!compact && data.unsupported.length > 0 && (
        <details className={styles.meta}>
          <summary>Platforms that can’t feed the To-Do yet ({data.unsupported.length})</summary>
          {data.unsupported.map((u) => (
            <p key={u.id}>
              <strong>{u.label}:</strong> {u.reason}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}
