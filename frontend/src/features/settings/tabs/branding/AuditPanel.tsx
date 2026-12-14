import { useInfiniteQuery } from '@tanstack/react-query';
import { FiActivity } from 'react-icons/fi';
import { Button, EmptyState } from '@/components/ui';
import { useBrandingApi } from '@/features/branding/BrandingApiContext';
import type { AuditEntry } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { formatWhen } from './shared';
import styles from './Branding.module.css';

const ACTIONS: Record<string, string> = {
  'branding.draft_saved': 'Saved the branding draft',
  'branding.draft_discarded': 'Discarded the branding draft',
  'branding.published': 'Published branding',
  'branding.rolled_back': 'Restored an earlier branding version',
  'branding.asset_uploaded': 'Uploaded an image',
  'branding.asset_deleted': 'Deleted an image',
  'industry.updated': 'Updated the industry setup',
  'industry.template_applied': 'Applied an industry template',
  'ai_config.updated': 'Updated the AI configuration',
  'domain.added': 'Added a custom domain',
  'domain.verified': 'Verified a custom domain',
  'domain.verification_failed': 'Domain verification failed',
  'domain.ssl_checked': 'Checked a domain’s certificate',
  'domain.ssl_retried': 'Retried a domain’s certificate',
  'domain.primary_set': 'Changed the primary domain',
  'domain.removed': 'Removed a custom domain',
  'domain.released_by_platform': 'A domain was released by the platform',
};

function describe(entry: AuditEntry): string {
  const d = entry.details;
  const parts: string[] = [];
  if (typeof d.version === 'number') parts.push(`version ${d.version}`);
  if (typeof d.restoredFrom === 'number') parts.push(`from version ${d.restoredFrom}`);
  if (typeof d.domain === 'string') parts.push(d.domain);
  if (typeof d.industryId === 'string') parts.push(d.industryId.replace(/_/g, ' '));
  if (typeof d.kind === 'string') parts.push(d.kind.replace(/_/g, ' '));
  if (typeof d.sslStatus === 'string') parts.push(`certificate ${d.sslStatus}`);
  if (Array.isArray(d.createdAgents) && d.createdAgents.length) parts.push(`${d.createdAgents.length} agent role${d.createdAgents.length === 1 ? '' : 's'} created`);
  if (d.planReviewEnabled === true) parts.push('plan review turned on');
  if (Array.isArray(d.changed) && d.changed.length) parts.push(`changed: ${d.changed.join(', ')}`);
  return parts.join(' · ');
}

export function AuditPanel() {
  const api = useBrandingApi();
  const audit = useInfiniteQuery({
    queryKey: [api.queryRoot, 'audit'],
    queryFn: ({ pageParam }) => api.audit(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.length >= 50 ? last[last.length - 1].at : undefined),
  });
  const entries = audit.data?.pages.flat() ?? [];
  return (
    <SettingsSection icon={<FiActivity />} title="Audit history" description="Every change to branding, industry, AI configuration and domains — who made it and when.">
      {entries.length === 0 ? (
        <EmptyState compact icon={FiActivity} title={audit.isLoading ? 'Loading…' : 'No changes yet'} description="Changes appear here as soon as they’re made." />
      ) : (
        <ul className={styles.list}>
          {entries.map((e) => (
            <li key={e.id} className={styles.row}>
              <div className={styles.rowMain}>
                <span className={styles.rowTitle}>{ACTIONS[e.action] ?? e.action}</span>
                <span className={styles.rowMeta}>
                  {formatWhen(e.at)} · {e.actor?.name ?? e.actor?.email ?? (e.actor?.id.startsWith('platform:') ? 'Platform administrator' : 'Someone')}
                  {describe(e) ? ` · ${describe(e)}` : ''}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {audit.hasNextPage && (
        <Button variant="secondary" loading={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>
          Show earlier changes
        </Button>
      )}
    </SettingsSection>
  );
}
