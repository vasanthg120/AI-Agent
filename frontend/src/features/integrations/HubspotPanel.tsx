import { useState } from 'react';
import toast from 'react-hot-toast';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiAlertTriangle, FiCheckCircle, FiRefreshCw } from 'react-icons/fi';
import { Badge, Button } from '@/components/ui';
import { hubspotService } from '@/services/hubspotService';
import { formatRelativeTime } from '@/utils/date';
import { extractErrorMessage } from '@/utils/errors';
import styles from './integrations.module.css';

const SYNC_BADGE = {
  running: { label: 'Syncing…', variant: 'accent' },
  success: { label: 'Up to date', variant: 'success' },
  partial: { label: 'Partly synced', variant: 'neutral' },
  error: { label: 'Needs attention', variant: 'danger' },
} as const;

const KIND_LABEL: Record<string, string> = {
  contacts: 'Contacts',
  companies: 'Companies',
  deals: 'Deals',
  tickets: 'Tickets',
  notes: 'Notes',
  calls: 'Calls',
  emails: 'Emails',
  meetings: 'Meetings',
  tasks: 'Tasks',
};

interface Props {
  // Opens the setup wizard again so the customer can authorize HubSpot afresh.
  onReconnect: () => void;
}

// HubSpot-specific part of the CRM manage view: the connected account, the
// supplementary sync (owners, pipelines, tickets, activities, associations),
// and reconnect when authorization has expired.
export function HubspotPanel({ onReconnect }: Props) {
  const queryClient = useQueryClient();
  const [syncing, setSyncing] = useState(false);
  const { data: status } = useQuery({ queryKey: ['hubspot-status'], queryFn: () => hubspotService.getStatus() });
  if (!status) return null;

  const sync = status.sync;
  const badge = sync?.status ? SYNC_BADGE[sync.status] : null;
  const account = status.account;
  const failedParts = Object.entries(sync?.errors ?? {});

  const syncNow = async () => {
    setSyncing(true);
    try {
      const { crm, extras } = await hubspotService.syncNow();
      if (!crm.ok && extras.status === 'error') toast.error(Object.values(extras.errors)[0] ?? crm.error ?? 'HubSpot could not be read.', { duration: 8_000 });
      else toast.success('HubSpot is up to date');
      await queryClient.invalidateQueries({ queryKey: ['hubspot-status'] });
      await queryClient.invalidateQueries({ queryKey: ['crm-integrations'] });
    } catch (err) {
      toast.error(extractErrorMessage(err), { duration: 8_000 });
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className={styles.stack}>
      {status.needsReauth && (
        <p className={styles.note}>
          <FiAlertTriangle aria-hidden /> HubSpot access has expired or was revoked. Reconnect to keep syncing.{' '}
          <Button type="button" size="sm" onClick={onReconnect}>
            Reconnect HubSpot
          </Button>
        </p>
      )}
      <dl className={styles.facts}>
        <div>
          <dt>HubSpot account</dt>
          <dd>
            {account?.hubDomain || account?.hubId ? (
              <>
                <FiCheckCircle aria-hidden /> {account.hubDomain ?? `Account ${account.hubId}`}
                {account.hubId && account.hubDomain ? ` (ID ${account.hubId})` : ''}
              </>
            ) : (
              'Connected'
            )}
          </dd>
        </div>
        {account?.userEmail && (
          <div>
            <dt>Authorized by</dt>
            <dd>{account.userEmail}</dd>
          </div>
        )}
        <div>
          <dt>Tickets, activities &amp; owners</dt>
          <dd>
            {badge ? (
              <Badge variant={badge.variant} dot>
                {badge.label}
              </Badge>
            ) : (
              'Not synced yet'
            )}
            {sync?.lastSyncAt ? ` · ${formatRelativeTime(sync.lastSyncAt)}` : ''}
          </dd>
        </div>
        {Object.entries(status.summary.records).map(([kind, count]) => (
          <div key={kind}>
            <dt>{KIND_LABEL[kind] ?? kind}</dt>
            <dd>{count.toLocaleString()}</dd>
          </div>
        ))}
        {status.summary.metadata
          .filter((m) => m.kind === 'owners' || m.kind.startsWith('pipelines:'))
          .map((m) => (
            <div key={m.kind}>
              <dt>{m.kind === 'owners' ? 'Owners' : m.kind === 'pipelines:deals' ? 'Deal pipelines' : 'Ticket pipelines'}</dt>
              <dd>{m.count.toLocaleString()}</dd>
            </div>
          ))}
      </dl>
      {failedParts.length > 0 && (
        <ul className={styles.noteList}>
          {failedParts.map(([part, message]) => (
            <li key={part}>
              {KIND_LABEL[part] ?? part}: {message}
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button type="button" size="sm" variant="secondary" leftIcon={<FiRefreshCw />} loading={syncing} onClick={() => void syncNow()}>
          Sync now
        </Button>
      </div>
    </div>
  );
}
