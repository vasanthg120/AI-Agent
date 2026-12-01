import { useQuery } from '@tanstack/react-query';
import { Drawer, SectionCard } from '@/components/ui';
import { agentMonitoringAdminService, type AgentNode, type ExecutionDetail } from '@/services/agentMonitoringAdminService';
import {
  count, credits, dateTime, DataTable, duration, Facts, humanize, NONE, QueryState, StatusBadge, TraceLink, usd,
} from './shared';
import styles from './AgentMonitoring.module.css';

export interface ExecutionRef {
  executionId: string;
  organizationId: string;
}

const WORKING = ['running', 'planning', 'delegating', 'verifying'];

export function AgentTree({ nodes }: { nodes: AgentNode[] }) {
  return (
    <ul className={styles.tree}>
      {nodes.map((node) => (
        <li key={node.agentId} className={styles.treeItem}>
          <div className={styles.treeRow}>
            <strong>{node.name}</strong>
            <StatusBadge status={node.status} />
            {node.specialist ? <span className={styles.note}>Specialist: {node.specialist}</span> : null}
            {node.attempt ? <span className={styles.note}>Retries: {node.attempt}</span> : null}
            {node.failureReason ? <span className={styles.note}>Reason: {humanize(node.failureReason)}</span> : null}
          </div>
          {node.task ? <p className={styles.note}>{node.task}</p> : null}
          {node.children.length > 0 && <AgentTree nodes={node.children} />}
        </li>
      ))}
    </ul>
  );
}

function Detail({ detail, onOpen }: { detail: ExecutionDetail; onOpen: (ref: ExecutionRef) => void }) {
  const e = detail.execution;
  const link = (executionId: string) => (
    <button type="button" className={styles.linkButton} onClick={() => onOpen({ executionId, organizationId: e.organizationId })}>
      {executionId}
    </button>
  );
  return (
    <div className={styles.stack}>
      <Facts
        items={[
          ['Status', <StatusBadge key="s" status={e.status} />],
          ['Status reason', e.stale ? 'No events received; the process may have stopped' : humanize(e.statusReason)],
          ['Type', humanize(e.executionType)],
          ['Organization', e.organizationName || e.organizationId],
          ['User', e.userName || e.userId || NONE],
          ['Agent', e.agentName],
          ['Current task', e.currentTask ?? NONE],
          // Only a counted measure is shown; there is no estimated percentage.
          ['Progress', e.progress ? `${e.progress.done} of ${e.progress.total} ${e.progress.unit}` : 'Not measured'],
          ['Started', dateTime(e.startedAt)],
          ['Ended', dateTime(e.endedAt)],
          ['Duration', duration(e.durationMs)],
          ['Provider and model', [e.provider, e.model].filter(Boolean).join(' · ') || NONE],
          ['Last tool', e.lastTool ?? NONE],
          ['Retries', count(e.retryCount)],
          ['Replans', count(e.replanCount)],
          ['Delegation depth', count(e.delegationDepth)],
          ['Approval', e.approvalStatus ? humanize(e.approvalStatus) : NONE],
          ['Approval waiting time', e.approvalWaitMs ? duration(e.approvalWaitMs) : NONE],
          ['Error', e.error ? `${humanize(e.error.category)}: ${e.error.message}` : NONE],
          ['Langfuse trace', <TraceLink key="t" url={e.langfuseTraceUrl} id={e.langfuseTraceId} />],
          ['Execution ID', e.executionId],
          ['Parent execution', detail.parent ? link(detail.parent.executionId) : NONE],
        ]}
      />

      <SectionCard title="Budget and credits">
        <Facts
          items={[
            ['Provider budget limit', usd(e.budget?.limit)],
            ['Provider budget consumed', usd(e.budget?.consumed)],
            ['Provider budget remaining', usd(e.budget?.remaining)],
            ['Billing hold', detail.credits ? humanize(detail.credits.reservationStatus) : 'No billing record'],
            ['Customer credits held', credits(detail.credits?.heldCredits)],
            ['Customer credits charged', credits(detail.credits?.chargedCredits)],
          ]}
        />
        <p className={styles.note}>The provider budget is a cost limit on this platform’s side. It isn’t what the customer pays.</p>
      </SectionCard>

      <SectionCard title="Agent tree">
        {detail.agentTree.length ? <AgentTree nodes={detail.agentTree} /> : <p className={styles.note}>No sub-agents.</p>}
      </SectionCard>

      {detail.children.length > 0 && (
        <SectionCard title="Child executions">
          <DataTable
            label="Child executions"
            rows={detail.children}
            rowKey={(r) => r.executionId}
            columns={[
              { header: 'Execution', cell: (r) => link(r.executionId) },
              { header: 'Type', cell: (r) => humanize(r.executionType) },
              { header: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
              { header: 'Duration', numeric: true, cell: (r) => duration(r.durationMs) },
            ]}
          />
        </SectionCard>
      )}

      <SectionCard title="Model usage">
        <DataTable
          label="Model usage"
          empty="No model calls are recorded under this ID."
          rows={detail.usage}
          rowKey={(r) => `${r.provider}:${r.model}`}
          columns={[
            { header: 'Provider · model', cell: (r) => `${r.provider} · ${r.model}` },
            { header: 'Calls', numeric: true, cell: (r) => count(r.calls) },
            { header: 'Failed', numeric: true, cell: (r) => count(r.failedCalls) },
            { header: 'Input tokens', numeric: true, cell: (r) => count(r.inputTokens) },
            { header: 'Output tokens', numeric: true, cell: (r) => count(r.outputTokens) },
            { header: 'Provider cost', numeric: true, cell: (r) => usd(r.providerCostUsd) },
          ]}
        />
      </SectionCard>

      {detail.approvals.length > 0 && (
        <SectionCard title="Approvals">
          <DataTable
            label="Approvals"
            rows={detail.approvals}
            rowKey={(r) => `${r.tool}:${r.createdAt}`}
            columns={[
              { header: 'Action', cell: (r) => r.tool },
              { header: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
              { header: 'Asked', cell: (r) => dateTime(r.createdAt) },
              { header: 'Decided', cell: (r) => dateTime(r.decidedAt) },
            ]}
          />
        </SectionCard>
      )}

      <SectionCard title="Failures">
        <DataTable
          label="Failures of this execution"
          empty="No failures recorded."
          rows={detail.failures}
          rowKey={(r) => r.errorId}
          columns={[
            { header: 'Category', cell: (r) => humanize(r.category) },
            { header: 'Diagnostic', cell: (r) => r.message },
            { header: 'Times', numeric: true, cell: (r) => count(r.occurrences) },
            { header: 'Recovery', cell: (r) => <StatusBadge status={r.recoveryStatus} /> },
          ]}
        />
      </SectionCard>

      <SectionCard title="Activity (newest 100)">
        <DataTable
          label="Activity"
          empty="No activity recorded."
          rows={detail.activity.map((a, index) => ({ ...a, index }))}
          rowKey={(r) => String(r.index)}
          columns={[
            { header: 'Time', cell: (r) => new Date(r.at).toLocaleTimeString() },
            { header: 'Kind', cell: (r) => humanize(r.kind) },
            { header: 'Name', cell: (r) => (r.model ? `${r.name} (${r.model})` : r.name) },
            { header: 'Result', cell: (r) => humanize(r.status) },
            { header: 'Latency', numeric: true, cell: (r) => duration(r.latencyMs) },
          ]}
        />
      </SectionCard>
    </div>
  );
}

export function ExecutionDetailDrawer({
  target, onClose, onOpen,
}: {
  target: ExecutionRef | null;
  onClose: () => void;
  onOpen: (ref: ExecutionRef) => void;
}) {
  const query = useQuery({
    queryKey: ['agent-monitoring', 'execution', target?.organizationId, target?.executionId],
    queryFn: () => agentMonitoringAdminService.execution(target!.executionId, target!.organizationId),
    enabled: !!target,
    // Refreshes only while this execution is working. React Query pauses it in a background tab.
    refetchInterval: (q) => (q.state.data && WORKING.includes(q.state.data.execution.status) ? 5000 : false),
  });
  return (
    <Drawer open={!!target} onClose={onClose} title="Execution detail" width={860}>
      {target && <QueryState query={query}>{(detail) => <Detail detail={detail} onOpen={onOpen} />}</QueryState>}
    </Drawer>
  );
}
