import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, EmptyState, SectionCard, StatTile } from '@/components/ui';
import { agentMonitoringAdminService, type MonitoringFilters, type UsageRow } from '@/services/agentMonitoringAdminService';
import { AdminLineChart } from '../components/AdminLineChart';
import { count, credits, dateTime, humanize, NONE, QueryState, TableCard, usd, type Column } from './shared';
import styles from './AgentMonitoring.module.css';

const usageColumns = <T extends UsageRow>(header: string, name: (row: T) => string): Column<T>[] => [
  { header, cell: name },
  { header: 'Calls', numeric: true, cell: (r) => count(r.calls) },
  { header: 'Input', numeric: true, cell: (r) => count(r.inputTokens) },
  { header: 'Output', numeric: true, cell: (r) => count(r.outputTokens) },
  { header: 'Cache read', numeric: true, cell: (r) => count(r.cacheReadInputTokens) },
  { header: 'Cache write', numeric: true, cell: (r) => count(r.cacheWriteInputTokens) },
  { header: 'Provider cost', numeric: true, cell: (r) => usd(r.providerCostUsd) },
];

function UsageTable<T extends UsageRow>({ title, header, rows, name, note }: { title: string; header: string; rows: T[]; name: (row: T) => string; note?: string }) {
  return <TableCard title={title} note={note} rows={rows} rowKey={(r: T) => name(r) + r.providerCostUsd + r.calls} columns={usageColumns<T>(header, name)} />;
}

function Reconciliation({ filters }: { filters: MonitoringFilters }) {
  const [asked, setAsked] = useState(false);
  const query = useQuery({
    queryKey: ['agent-monitoring', 'reconciliation', filters],
    queryFn: () => agentMonitoringAdminService.reconciliation(filters),
    // Compares every request in the range, so only when asked for.
    enabled: asked,
  });
  return (
    <SectionCard title="Billing reconciliation">
      <p className={styles.note}>Compares model usage with billing holds and the usage ledger. It reports differences and changes nothing.</p>
      {!asked ? (
        <Button variant="secondary" size="sm" onClick={() => setAsked(true)}>Run reconciliation</Button>
      ) : (
        <QueryState query={query}>
          {(data) => (
            <div className={styles.stack}>
              <p>
                {count(data.requestsCompared)} requests compared.
                {data.truncated ? ' Only the newest were compared; choose a shorter range for the rest.' : ''}
              </p>
              {data.issues.length === 0 ? (
                <EmptyState compact title="No differences found" />
              ) : (
                <>
                  <p>{Object.entries(data.counts).map(([type, n]) => `${humanize(type)}: ${count(n)}`).join(' · ')}</p>
                  <TableCard
                    title="Differences"
                    note={`Up to ${data.issuesPerTypeLimit} of each kind are listed.`}
                    rows={data.issues}
                    rowKey={(r) => `${r.type}:${r.requestId}`}
                    columns={[
                      { header: 'Kind', cell: (r) => humanize(r.type) },
                      { header: 'Request', cell: (r) => r.requestId },
                      { header: 'Detail', cell: (r) => Object.entries(r.detail).map(([k, v]) => `${k}: ${String(v)}`).join(', ') },
                    ]}
                  />
                </>
              )}
            </div>
          )}
        </QueryState>
      )}
    </SectionCard>
  );
}

export function CostTab({ filters }: { filters: MonitoringFilters }) {
  const query = useQuery({ queryKey: ['agent-monitoring', 'costs', filters], queryFn: () => agentMonitoringAdminService.costs(filters) });

  return (
    <QueryState query={query}>
      {(data) => {
        const t = data.totals;
        const c = data.customerCredits;
        return (
          <div className={styles.stack}>
            {data.notes.map((note) => <p key={note} className={styles.note}>{note}</p>)}

            <SectionCard title="A. Provider AI cost (estimate, USD)">
              {!t ? (
                <EmptyState compact title="No model calls in this range" />
              ) : (
                <div className={styles.grid}>
                  <StatTile label="Provider cost" value={usd(t.providerCostUsd)} />
                  <StatTile label="Total tokens (input + output)" value={count(t.totalTokens)} />
                  <StatTile label="Input tokens" value={count(t.inputTokens)} />
                  <StatTile label="Output tokens" value={count(t.outputTokens)} />
                  <StatTile label="Cached input read" value={count(t.cacheReadInputTokens)} />
                  <StatTile label="Model calls" value={t.calls} />
                  <StatTile label="Calls with no cost estimate" value={t.unpricedCalls} />
                  <StatTile label="Calls with no token usage" value={t.callsWithoutUsage} />
                  <StatTile label="Failed calls" value={data.failedCallUsage?.calls ?? 0} />
                  <StatTile label="Failed-call cost" value={usd(data.failedCallUsage?.providerCostUsd ?? 0)} />
                  <StatTile label="Retried calls (delegated and workflow runs)" value={data.retryUsage.retriedCalls} />
                  <StatTile label="Retried-call cost" value={usd(data.retryUsage.costOfRetriedCallsUsd)} />
                </div>
              )}
              {t && (t.unpricedCalls > 0 || t.callsWithoutUsage > 0) && (
                <p className={styles.note} role="note">Totals are incomplete: some calls reported no usage or have no price.</p>
              )}
            </SectionCard>

            <div className={styles.charts}>
              <SectionCard title="B. Customer credits charged">
                <div className={styles.grid}>
                  <StatTile label="Credits charged" value={credits(c.charged.credits)} />
                  <StatTile label="Usage ledger entries" value={c.charged.transactions} />
                </div>
              </SectionCard>
              <SectionCard title="C. Reserved credits (held, not charged)">
                <div className={styles.grid}>
                  <StatTile label="Held now" value={credits(c.reserved.openHeldCredits)} />
                  <StatTile label="Open holds" value={c.reserved.openHolds} />
                </div>
              </SectionCard>
              <SectionCard title="D. Released holds (not charged)">
                <div className={styles.grid}>
                  <StatTile label="Credits released" value={credits(c.released.releasedHeldCredits)} />
                  <StatTile label="Released holds" value={c.released.reservations} />
                </div>
              </SectionCard>
            </div>
            <p className={styles.note}>
              Credit figures follow the date, organization and user filters only; billing doesn’t record a provider or model per hold.
              Provider cost and customer credits are different units and aren’t added together.
            </p>

            <TableCard
              title="E. Provider cost by billing outcome (including unbilled and unmetered use)"
              rows={data.billingCoverage}
              rowKey={(r) => r.bucket}
              columns={[
                { header: 'Outcome', cell: (r) => r.label },
                { header: 'Billing', cell: (r) => humanize(r.billed) },
                { header: 'Requests', numeric: true, cell: (r) => (r.requests === null ? NONE : count(r.requests)) },
                { header: 'Calls', numeric: true, cell: (r) => count(r.calls) },
                { header: 'Tokens', numeric: true, cell: (r) => count(r.totalTokens) },
                { header: 'Provider cost', numeric: true, cell: (r) => usd(r.providerCostUsd) },
              ]}
            />

            <div className={styles.charts}>
              <SectionCard title="Provider cost per day (USD, UTC)">
                <AdminLineChart data={data.daily.map((d) => ({ date: d.date, value: d.providerCostUsd }))} valueFormatter={usd} />
              </SectionCard>
              <SectionCard title="Tokens per day (input + output, UTC)">
                <AdminLineChart data={data.daily.map((d) => ({ date: d.date, value: d.totalTokens }))} />
              </SectionCard>
              <SectionCard title="Customer credits charged per day (UTC)">
                <AdminLineChart data={c.chargedDaily.map((d) => ({ date: d.date, value: d.credits }))} />
              </SectionCard>
            </div>

            <UsageTable title="Daily usage" header="Date" rows={data.daily} name={(r) => r.date} />
            <UsageTable title="Monthly usage" header="Month" rows={data.monthly} name={(r) => r.month} />
            <UsageTable title="Cost by provider" header="Provider" rows={data.byProvider} name={(r) => r.provider} />
            <UsageTable title="Cost by model" header="Model" rows={data.byModel} name={(r) => `${r.provider} · ${r.model}`} />
            <UsageTable title="Cost by agent" header="Agent" rows={data.byAgent} name={(r) => r.agentName} />
            <UsageTable title="Cost by specialist" header="Specialist" rows={data.bySpecialist} name={(r) => r.specialist} />
            <UsageTable title="Cost by workflow" header="Workflow" rows={data.byWorkflow} name={(r) => r.workflowId} />
            <UsageTable title="Cost by organization" header="Organization" rows={data.byOrganization} name={(r) => r.organizationName || r.organizationId || 'None'} />
            <UsageTable title="Cost by user" header="User" rows={data.byUser} name={(r) => r.userName || r.userId || 'None'} />
            <UsageTable
              title="Parent and sub-agent usage"
              header="Level"
              note="Each call is counted once, in one of these two rows."
              rows={data.byExecutionLevel}
              name={(r) => (r.level === 'sub_agent' ? 'Sub-agents' : 'Parent execution')}
            />

            {data.providerCostComparison ? (
              <TableCard
                title="Estimated and provider-reported cost (this month, all organizations)"
                note="A provider-reported figure exists only where its usage-cost sync works. It can’t be split by organization, model or agent."
                rows={data.providerCostComparison.providers}
                rowKey={(r) => r.provider}
                columns={[
                  { header: 'Provider', cell: (r) => r.provider },
                  { header: 'Estimated', numeric: true, cell: (r) => usd(r.estimatedCostUsd) },
                  { header: 'Provider-reported', numeric: true, cell: (r) => (r.actualCostUsd === null ? 'Not available' : usd(r.actualCostUsd)) },
                  { header: 'Difference', numeric: true, cell: (r) => usd(r.differenceUsd) },
                  { header: 'Reported as of', cell: (r) => dateTime(r.actualAsOf) },
                ]}
              />
            ) : (
              <p className={styles.note}>Provider-reported cost is only available platform-wide. Clear the organization filter to see it.</p>
            )}

            <Reconciliation filters={filters} />
          </div>
        );
      }}
    </QueryState>
  );
}
