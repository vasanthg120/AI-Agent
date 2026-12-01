import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, Skeleton, Tabs } from '@/components/ui';
import { agentGovernanceService as service } from '@/services/agentGovernanceService';
import { useGovernanceStatus } from '@/features/settings/useGovernanceStatus';
import { extractErrorMessage } from '@/utils/errors';
import { ApprovalsTab } from './governance/ApprovalsTab';
import { AuditTab } from './governance/AuditTab';
import { BudgetsTab } from './governance/BudgetsTab';
import { PermissionsTab } from './governance/PermissionsTab';
import { PolicyTab } from './governance/PolicyTab';
import styles from './governance/Governance.module.css';

const MANAGE_TABS = [
  { id: 'policy', label: 'Policy' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'budgets', label: 'Budgets & usage' },
  { id: 'audit', label: 'Audit history' },
];

export function AgentGovernanceSettings() {
  const { status, userKey, loading } = useGovernanceStatus();
  const [tab, setTab] = useState('approvals');
  const manage = status.enabled && status.canManage;
  const catalog = useQuery({ queryKey: ['agent-governance', userKey, 'catalog'], queryFn: () => service.catalog(), enabled: manage });
  const policy = useQuery({ queryKey: ['agent-governance', userKey, 'policy'], queryFn: () => service.policy(), enabled: manage });

  if (loading) return <Skeleton height={200} />;
  if (!status.enabled) return <EmptyState title="Agent governance isn’t enabled" />;

  const tabs = [{ id: 'approvals', label: 'Approvals' }, ...(manage ? MANAGE_TABS : [])];
  const ready = catalog.data && policy.data;

  return (
    <div className={styles.stack}>
      {!status.active && (
        <p className={styles.warning} role="status">
          Governance is off for this organization, so nothing here is enforced yet.
          {manage ? ' Turn it on under Policy.' : ''}
        </p>
      )}
      {tabs.length > 1 && <Tabs items={tabs} activeId={tab} onChange={setTab} />}
      {tab === 'approvals' && <ApprovalsTab status={status} userKey={userKey} />}
      {tab !== 'approvals' && manage && !ready && (
        catalog.isError || policy.isError ? (
          <p className={styles.warning}>{extractErrorMessage(catalog.error ?? policy.error)}</p>
        ) : (
          <Skeleton height={200} />
        )
      )}
      {manage && ready && (
        <>
          {tab === 'policy' && <PolicyTab policy={policy.data} catalog={catalog.data} userKey={userKey} />}
          {tab === 'permissions' && <PermissionsTab catalog={catalog.data} userKey={userKey} />}
          {tab === 'budgets' && <BudgetsTab catalog={catalog.data} userKey={userKey} />}
          {tab === 'audit' && <AuditTab catalog={catalog.data} userKey={userKey} />}
        </>
      )}
    </div>
  );
}
