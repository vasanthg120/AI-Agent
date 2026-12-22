import { useState } from 'react';
import toast from 'react-hot-toast';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiAlertTriangle, FiCheckCircle, FiClock, FiKey, FiRefreshCw, FiStar, FiTrash2 } from 'react-icons/fi';
import { Badge, Button, CopyableText, EmptyState, Modal, Skeleton, Tabs } from '@/components/ui';
import { crmIntegrationsService, type CrmIntegration } from '@/services/crmIntegrationsService';
import { hubspotService } from '@/services/hubspotService';
import { formatRelativeTime } from '@/utils/date';
import { extractErrorMessage } from '@/utils/errors';
import { ErrorNotice, isLocalAddress, nextRunText, webhookAddress } from './CrmSetupWizard';
import { HubspotPanel } from './HubspotPanel';
import { MappingEditor } from './MappingEditor';
import styles from './integrations.module.css';

const MODULE_TERM: Record<string, string> = { deals: 'deal', quotes: 'quote', contacts: 'contact', accounts: 'account' };
const plural = (word: string) => (/(s|x|ch|sh)$/i.test(word) ? `${word}es` : /[^aeiou]y$/i.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`);
// live: a page showing its data was opened (only what changed is read).
const TRIGGER: Record<string, string> = { live: 'Page opened', scheduled: 'Automatic', manual: 'By hand', push: 'Received' };

const when = (iso?: string) =>
  iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—';
// Records deleted in the CRM that a read moved out of HaiVE's live data (kept in crm_archived_records).
const removedCount = (run_: { removed?: Record<string, number> }) => Object.values(run_.removed ?? {}).reduce((a, b) => a + b, 0);
const dateOnly = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export const HEALTH: Record<string, { label: string; variant: 'success' | 'danger' | 'neutral' | 'accent' }> = {
  healthy: { label: 'Healthy', variant: 'success' },
  failing: { label: 'Needs attention', variant: 'danger' },
  not_synced: { label: 'Not read yet', variant: 'neutral' },
  syncing: { label: 'Reading…', variant: 'accent' },
};

interface Props {
  integration: CrmIntegration | null;
  onClose: () => void;
  // Opens the setup wizard again (new sign-in details).
  onReconnect: (integration: CrmIntegration) => void;
}

// Everything about one connected CRM: how it's doing, its sync history, its
// field mapping, and — for a CRM that sends records to HaiVE — the address
// and key it sends to.
export function CrmManageModal({ integration, onClose, onReconnect }: Props) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('overview');
  const [busy, setBusy] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const provider = integration?.id ?? '';
  const { data: history, isLoading: historyLoading } = useQuery({
    queryKey: ['crm-integrations', 'history', provider],
    queryFn: () => crmIntegrationsService.history(provider),
    enabled: !!integration && tab === 'history',
  });

  if (!integration?.source) return null;
  const { source, label } = integration;
  const push = integration.connection === 'push';
  const termOf = (module: string) => plural(source.terminology[MODULE_TERM[module]] ?? module);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['crm-integrations'] });

  const close = () => {
    setTab('overview');
    setNewKey(null);
    onClose();
  };

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    try {
      await fn();
      await refresh();
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setBusy(null);
    }
  };

  const syncNow = () =>
    run('sync', async () => {
      const { result } = await crmIntegrationsService.syncNow(provider);
      if (result.status === 'error') toast.error(result.error ?? 'The read didn’t finish.', { duration: 8_000 });
      else if (result.status === 'deferred') toast(result.message ?? 'Not now — the next read runs by itself.', { duration: 8_000 });
      else toast.success(`${label} is up to date`);
      await queryClient.invalidateQueries({ queryKey: ['crm-integrations', 'history', provider] });
    });

  const disconnect = () => {
    if (
      !window.confirm(
        `Disconnect ${label}? Its records stop ${push ? 'arriving' : 'syncing'}. What’s already here stays viewable, and you can reconnect at any time.`,
      )
    )
      return;
    void run('disconnect', async () => {
      // HubSpot keeps the organisation's own app (Client ID/Secret) so reconnecting is one click,
      // and clears its supplementary data; every other CRM uses the shared route.
      if (provider === 'hubspot') await hubspotService.disconnect();
      else await crmIntegrationsService.disconnect(provider);
      toast.success(`${label} disconnected`);
      close();
    });
  };

  const replaceKey = () => {
    if (!window.confirm(`Create a new key for ${label}? The current key stops working until you update it in your automation.`)) return;
    void run('key', async () => setNewKey((await crmIntegrationsService.rotateKey(provider)).webhookKey ?? null));
  };

  const health = HEALTH[source.health] ?? HEALTH.not_synced;
  // A CRM read once a night (Hoops): "Try again" only inside its window, once.
  const schedule = source.schedule;
  const canSyncNow = !schedule || schedule.canSyncNow;
  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'mapping', label: 'Field mapping' },
    { id: 'history', label: push ? 'Activity' : 'Read history' },
    ...(push ? [{ id: 'address', label: 'Address & key' }] : []),
  ];

  return (
    <Modal open onClose={close} title={label} description={integration.description} maxWidth={tab === 'mapping' ? 860 : 680}>
      <div className={styles.stack}>
        <Tabs items={tabs} activeId={tab} onChange={setTab} />

        {tab === 'overview' && (
          <>
            <div className={styles.statusRow}>
              <Badge variant={health.variant} dot>
                {integration.status === 'waiting' ? 'Waiting for first record' : health.label}
              </Badge>
              {source.isDefault && (
                <Badge variant="accent">
                  <FiStar aria-hidden /> Shown on dashboards
                </Badge>
              )}
            </div>

            {source.error && (
              <ErrorNotice error={source.error}>
                {source.error.kind === 'auth' && (
                  <Button type="button" size="sm" onClick={() => onReconnect(integration)}>
                    Reconnect
                  </Button>
                )}
                {source.error.kind === 'mapping' && (
                  <Button type="button" size="sm" onClick={() => setTab('mapping')}>
                    Review mapping
                  </Button>
                )}
                {/* A failure only: a working CRM is read whenever a page needs it. */}
                {!push && source.error.kind !== 'auth' && canSyncNow && (
                  <Button type="button" size="sm" variant="secondary" loading={busy === 'sync'} onClick={() => void syncNow()}>
                    Try again
                  </Button>
                )}
              </ErrorNotice>
            )}

            <dl className={styles.facts}>
              <div>
                <dt>{push ? 'Last record received' : 'Last read'}</dt>
                <dd>{source.lastSyncAt ? `${when(source.lastSyncAt)} (${formatRelativeTime(source.lastSyncAt)})` : 'Not yet'}</dd>
              </div>
              {!push && (
                <div>
                  <dt>Last successful read</dt>
                  <dd>{source.lastSuccessAt ? when(source.lastSuccessAt) : 'Not yet'}</dd>
                </div>
              )}
              {Object.entries(source.records).map(([module, count]) => (
                <div key={module}>
                  <dt>{termOf(module)}</dt>
                  <dd>{count.toLocaleString()}</dd>
                </div>
              ))}
              <div>
                <dt>How it stays up to date</dt>
                <dd>
                  {push
                    ? `${label} sends each new record`
                    : schedule
                      ? `Once a night, after ${schedule.windowLabel} — next ${nextRunText(schedule.nextRunAt)}`
                      : 'Live — what changed is read whenever a page showing its data opens'}
                </dd>
              </div>
              {source.history && (
                <div>
                  <dt>History</dt>
                  <dd>
                    {source.history.complete
                      ? `All in — ${source.history.from ? `back to ${dateOnly(source.history.from)}` : 'everything'}`
                      : source.history.importedBackTo
                        ? `Back to ${dateOnly(source.history.importedBackTo)} so far — more each night until ${source.history.from ? dateOnly(source.history.from) : 'the beginning'}`
                        : `From ${source.history.from ? dateOnly(source.history.from) : 'the beginning'} — starts with the first read`}
                  </dd>
                </div>
              )}
            </dl>

            {provider === 'hubspot' && <HubspotPanel onReconnect={() => onReconnect(integration)} />}

            {schedule && !schedule.canSyncNow && schedule.reason && (
              <p className={styles.note}>
                <FiClock aria-hidden /> {schedule.reason}
              </p>
            )}

            {integration.setup.limitations.length > 0 && (
              <ul className={styles.noteList}>
                {integration.setup.limitations.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}

            <div className={styles.footer}>
              <Button type="button" variant="ghost" leftIcon={<FiTrash2 />} loading={busy === 'disconnect'} onClick={disconnect}>
                Disconnect
              </Button>
              {!source.isDefault && (
                <Button
                  type="button"
                  variant="ghost"
                  leftIcon={<FiStar />}
                  loading={busy === 'default'}
                  title="Dashboards show one CRM’s records — this one"
                  onClick={() =>
                    void run('default', async () => {
                      await crmIntegrationsService.makeDefault(provider);
                      // Its currency becomes the one amounts are shown in (AppLayout reads this).
                      await queryClient.invalidateQueries({ queryKey: ['data-sources'] });
                      toast.success(`Dashboards now show ${label}`);
                    })
                  }
                >
                  Show on dashboards
                </Button>
              )}
              {!push && (
                <>
                  <Button type="button" variant="secondary" onClick={() => onReconnect(integration)}>
                    Reconnect
                  </Button>
                </>
              )}
            </div>
          </>
        )}

        {tab === 'mapping' && <MappingEditor sourceId={source.id} crmLabel={label} terminology={source.terminology} />}

        {tab === 'history' &&
          (historyLoading ? (
            <Skeleton height={160} />
          ) : !history || history.length === 0 ? (
            <EmptyState
              compact
              icon={FiRefreshCw}
              title={push ? 'Nothing received yet' : 'No reads yet'}
              description={push ? `Records appear here as ${label} sends them.` : 'Each read is listed here with what it brought in.'}
            />
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Type</th>
                    <th>Records</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((run_) => (
                    <tr key={run_.id}>
                      <td>{when(run_.startedAt)}</td>
                      <td>{TRIGGER[run_.trigger] ?? run_.trigger}</td>
                      <td>
                        {run_.processed.toLocaleString()} processed
                        {removedCount(run_) > 0 && <span className={styles.muted}> · {removedCount(run_)} deleted in {label}</span>}
                        {run_.failed > 0 &&
                          (run_.failures && run_.failures.length > 0 ? (
                            <details className={styles.details}>
                              <summary className={styles.muted}>· {run_.failed} skipped</summary>
                              <ul className={styles.technical}>
                                {run_.failures.map((f, i) => (
                                  <li key={i}>
                                    {f.module}
                                    {f.record ? ` “${f.record}”` : ''}: {f.reason}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          ) : (
                            <span className={styles.muted}> · {run_.failed} skipped</span>
                          ))}
                        {run_.notes?.map((note, i) => (
                          <div key={i} className={styles.muted}>
                            {note}
                          </div>
                        ))}
                      </td>
                      <td>
                        {run_.status === 'ok' ? (
                          <span className={styles.okText}>
                            <FiCheckCircle aria-hidden /> Completed
                          </span>
                        ) : (
                          <details className={styles.details}>
                            <summary className={styles.failText}>
                              <FiAlertTriangle aria-hidden /> {run_.error ?? 'Didn’t finish'}
                            </summary>
                            {run_.errorDetail && <code className={styles.technical}>{run_.errorDetail}</code>}
                          </details>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {tab === 'address' && source.webhook && (
          <>
            {newKey ? (
              <div className={styles.secretBox}>
                <strong>
                  <FiKey aria-hidden /> New key — copy it now, it won’t be shown again
                </strong>
                <CopyableText value={newKey} />
              </div>
            ) : (
              <p className={styles.note}>
                <FiKey aria-hidden /> Key {source.webhook.keyHint ? <code>{source.webhook.keyHint}</code> : 'created'} — only shown when it is
                created.
              </p>
            )}
            <div className={styles.addresses}>
              {Object.keys(source.webhook.paths).map((module) => (
                <div key={module}>
                  <span>Address for {termOf(module).toLowerCase()}</span>
                  <CopyableText value={webhookAddress(source.webhook!, module)} />
                </div>
              ))}
            </div>
            {Object.keys(source.webhook.paths).some((m) => isLocalAddress(webhookAddress(source.webhook!, m))) && (
              <p className={styles.problem}>
                <FiAlertTriangle aria-hidden /> This address only works on your own network, so {label} can’t reach it yet.
              </p>
            )}
            <ol className={styles.steps}>
              {(integration.setup.steps ?? []).map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ol>
            <div className={styles.footer}>
              <Button type="button" variant="secondary" leftIcon={<FiKey />} loading={busy === 'key'} onClick={replaceKey}>
                Replace key
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
