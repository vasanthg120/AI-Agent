import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, Tabs } from '@/components/ui';
import { agentMonitoringAdminService, type MonitoringFilters } from '@/services/agentMonitoringAdminService';
import shared from '../adminShared.module.css';
import { CostTab } from './CostTab';
import { ExecutionMonitorTab } from './ExecutionMonitorTab';
import { FailuresTab } from './FailuresTab';
import { DEFAULT_RANGE, OrganizationFilter, RangeFilter, rangeParams, TextFilter } from './filters';
import { ObservabilityTab } from './ObservabilityTab';
import { PerformanceTab } from './PerformanceTab';
import { QueryState } from './shared';
import styles from './AgentMonitoring.module.css';

const TABS = [
  { id: 'executions', label: 'Execution Monitor' },
  { id: 'performance', label: 'Agent Performance' },
  { id: 'costs', label: 'Token & Cost Analytics' },
  { id: 'failures', label: 'Failures & Errors' },
  { id: 'langfuse', label: 'Langfuse Observability' },
] as const;
type TabId = (typeof TABS)[number]['id'];

// Which of the extra filters each tab's data can honour.
const AGENT_FILTERS: TabId[] = ['executions', 'performance', 'failures'];
const PROVIDER_FILTER: TabId[] = ['executions', 'performance', 'costs', 'failures'];

function Dashboard() {
  const [tab, setTab] = useState<TabId>('executions');
  const [range, setRange] = useState(DEFAULT_RANGE);
  const [organizationId, setOrganizationId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [specialist, setSpecialist] = useState('');
  const [provider, setProvider] = useState('');
  // Worked out when the choice changes, so a refresh doesn't make a new request key each time.
  const dates = useMemo(() => rangeParams(range), [range]);

  const filters: MonitoringFilters = {
    from: dates.from,
    to: dates.to,
    organizationId: organizationId || undefined,
    ...(AGENT_FILTERS.includes(tab) ? { agentId: agentId || undefined, specialist: specialist || undefined } : {}),
    ...(PROVIDER_FILTER.includes(tab) ? { provider: provider || undefined } : {}),
  };

  return (
    <>
      <div className={shared.tabsBar}>
        <Tabs items={TABS.map((t) => ({ ...t }))} activeId={tab} onChange={(id) => setTab(id as TabId)} />
      </div>
      <div className={styles.filters}>
        <RangeFilter range={range} onChange={setRange} />
        <OrganizationFilter value={organizationId} onChange={setOrganizationId} />
        {AGENT_FILTERS.includes(tab) && (
          <>
            <TextFilter label="Agent ID" value={agentId} onChange={setAgentId} placeholder="default" />
            <TextFilter label="Specialist" value={specialist} onChange={setSpecialist} />
          </>
        )}
        {PROVIDER_FILTER.includes(tab) && <TextFilter label="Provider" value={provider} onChange={setProvider} />}
      </div>
      {dates.error ? (
        <EmptyState compact title={dates.error} />
      ) : tab === 'executions' ? (
        <ExecutionMonitorTab filters={filters} live={!dates.to} />
      ) : tab === 'performance' ? (
        <PerformanceTab filters={filters} />
      ) : tab === 'costs' ? (
        <CostTab filters={filters} />
      ) : tab === 'failures' ? (
        <FailuresTab filters={filters} />
      ) : (
        <ObservabilityTab filters={filters} />
      )}
    </>
  );
}

export function AgentMonitoringPage() {
  const status = useQuery({ queryKey: ['agent-monitoring', 'status'], queryFn: agentMonitoringAdminService.status });
  return (
    <div className={shared.page}>
      <div>
        <h1 className={shared.pageTitle}>Agent Monitoring</h1>
        <p className={shared.pageSubtitle}>Dynamic agent executions, performance, cost, failures and tracing across organizations.</p>
      </div>
      <QueryState query={status}>
        {(data) =>
          data.enabled ? (
            <Dashboard />
          ) : (
            <EmptyState
              title="Agent monitoring isn’t enabled"
              description="Set AGENT_MONITORING_ENABLED in both the backend and the agent service, then restart them."
            />
          )
        }
      </QueryState>
    </div>
  );
}
