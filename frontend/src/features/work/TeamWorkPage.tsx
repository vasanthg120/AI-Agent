import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FiUsers } from 'react-icons/fi';
import { Badge, EmptyState, Modal, PageHeader, Skeleton, StatTile } from '@/components/ui';
import { workAutomationService } from '@/services/workAutomationService';
import type { TeamRow } from '@/services/workAutomationService';
import { useAuthStore } from '@/stores/authStore';
import { EodReportView } from './EodReportView';
import { IntegrationsPanel } from './IntegrationsPanel';
import { WorkTaskRow } from './WorkTaskRow';
import { REPORT_STATE_LABEL, REPORT_STATE_VARIANT } from './workUtils';
import styles from './Work.module.css';

/**
 * A manager's (or admin's) read-only view of the people they oversee: their
 * automatic To-Do state, completion, unverifiable work, reasons they gave,
 * integration problems, and whether today's EOD exists. Nothing here edits a
 * task, a status or a report — the server offers no route that would.
 */
export function TeamWorkPanel({ date }: { date?: string }) {
  const viewerId = useAuthStore((s) => s.user?.id ?? '');
  const team = useQuery({ queryKey: ['work-team', date], queryFn: () => workAutomationService.team(date) });
  const [person, setPerson] = useState<TeamRow | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);

  const personDay = useQuery({
    queryKey: ['work-user-day', person?.userId, date],
    queryFn: () => workAutomationService.userDay(person!.userId, date),
    enabled: !!person,
  });
  const personIntegrations = useQuery({
    queryKey: ['work-user-integrations', person?.userId],
    queryFn: () => workAutomationService.userIntegrations(person!.userId),
    enabled: !!person,
  });

  const t = team.data;
  if (team.isLoading) return <Skeleton height={160} />;
  if (!t || t.rows.length === 0) {
    return <EmptyState icon={FiUsers} title="No one reports to you yet" description="An admin sets each person's reporting manager under Settings → Work automation." />;
  }
  const done = t.totals.completedToday;
  const pct = done + t.totals.open === 0 ? 0 : Math.round((done / (done + t.totals.open)) * 100);

  return (
    <>
      <div className={styles.tiles}>
        <StatTile label="People" value={t.totals.people} />
        <StatTile label="Completion" value={`${pct}%`} />
        <StatTile label="Open tasks" value={t.totals.open} />
        <StatTile label="Overdue" value={t.totals.overdue} />
        <StatTile label="Blocked" value={t.totals.blocked} />
        <StatTile label="Unable to verify" value={t.totals.unableToVerify} />
        <StatTile label="Integration problems" value={t.totals.integrationIssues} />
        <StatTile label="EOD reports" value={t.totals.reportsGenerated} />
        <StatTile label="Missing reports" value={t.totals.reportsMissing} />
      </div>
      <div className={styles.meta}>
        {t.date} ({t.timezone}) · reports are generated automatically at {t.eodTime}
      </div>

      <table className={styles.table}>
        <thead>
          <tr>
            <th>Person</th>
            <th className={styles.num}>Done</th>
            <th className={styles.num}>Open</th>
            <th className={styles.num}>Overdue</th>
            <th className={styles.num}>Blocked</th>
            <th className={styles.num}>Unable to verify</th>
            <th className={styles.num}>Reasons</th>
            <th>Integrations</th>
            <th>EOD report</th>
          </tr>
        </thead>
        <tbody>
          {t.rows.map((r) => (
            <tr key={r.userId} className={styles.clickable} onClick={() => setPerson(r)} data-testid="team-row">
              <td>
                {r.name}
                <div className={styles.meta}>{r.email}</div>
              </td>
              <td className={styles.num}>
                {r.counts.completedToday} <span className={styles.meta}>({r.counts.completionPct}%)</span>
              </td>
              <td className={styles.num}>{r.counts.open}</td>
              <td className={styles.num}>{r.counts.overdue}</td>
              <td className={styles.num}>{r.counts.blocked}</td>
              <td className={styles.num}>{r.counts.unableToVerify}</td>
              <td className={styles.num}>{r.counts.reasons}</td>
              <td>
                {(r.integrationIssues ?? []).length === 0 ? (
                  <Badge variant="success">OK</Badge>
                ) : (
                  <span title={r.integrationIssues.join('\n')}>
                    <Badge variant="warning">{r.integrationIssues.length} problem(s)</Badge>
                  </span>
                )}
              </td>
              <td>
                <Badge variant={REPORT_STATE_VARIANT[r.report.state]}>{REPORT_STATE_LABEL[r.report.state]}</Badge>
                {r.report.reportId && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className={styles.link}
                      onClick={(e) => {
                        e.stopPropagation();
                        setReportId(r.report.reportId ?? null);
                      }}
                    >
                      View
                    </button>
                  </>
                )}
                {r.report.deliveries.manager && <div className={styles.meta}>Manager copy: {r.report.deliveries.manager}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <Modal open={!!person} onClose={() => setPerson(null)} title={person ? `${person.name} — ${t.date}` : undefined} maxWidth={760}>
        {personDay.isLoading && <Skeleton height={120} />}
        {personIntegrations.data && <IntegrationsPanel data={personIntegrations.data} compact />}
        {personDay.data && (
          <div className={styles.list}>
            {[...personDay.data.overdue, ...(personDay.data.unableToVerify ?? []), ...personDay.data.open, ...personDay.data.completed].length === 0 && (
              <span className={styles.meta}>No tracked work.</span>
            )}
            {[...personDay.data.overdue, ...(personDay.data.unableToVerify ?? []), ...personDay.data.open, ...personDay.data.completed].map((task) => (
              <WorkTaskRow key={task.id} task={task} viewerId={viewerId} />
            ))}
          </div>
        )}
      </Modal>

      <Modal open={!!reportId} onClose={() => setReportId(null)} title="End-of-day report" maxWidth={760}>
        {reportId && <EodReportView reportId={reportId} viewerId={viewerId} canResend={t.admin} />}
      </Modal>
    </>
  );
}

export function TeamWorkPage() {
  return (
    <div className={styles.page}>
      <PageHeader icon={FiUsers} title="Team Work" subtitle="Automatic To-Do status and daily EOD reports for the people who report to you." />
      <TeamWorkPanel />
    </div>
  );
}
