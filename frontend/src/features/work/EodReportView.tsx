import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Skeleton } from '@/components/ui';
import { workAutomationService } from '@/services/workAutomationService';
import type { EodReportDetail, TaskReason, TaskSnapshot } from '@/services/workAutomationService';
import { ReasonButton } from './ReasonButton';
import { assessmentSentence, DELIVERY_VARIANT, evidenceLabel, platformLabel, skipReasonLabel } from './workUtils';
import styles from './Work.module.css';

function Group({
  title,
  items,
  evidence,
  reasons,
  canExplain,
  onReasonSaved,
}: {
  title: string;
  items: TaskSnapshot[];
  evidence?: boolean;
  reasons?: Map<string, TaskReason>;
  /** The report's own employee may add a reason for unfinished items. */
  canExplain?: boolean;
  onReasonSaved?: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className={styles.group}>
      <h4 className={styles.groupTitle}>
        {title} <Badge>{items.length}</Badge>
      </h4>
      <div className={styles.list}>
        {items.map((t) => {
          const reason = reasons?.get(t.taskId);
          return (
            <div key={t.taskId} className={styles.row} data-testid="eod-item">
              <div className={styles.rowMain}>
                <span className={styles.title}>{t.title}</span>
                <div className={styles.meta}>
                  <span>{t.priority}</span>
                  <span>{platformLabel(t.sourcePlatform)}</span>
                  {t.dueDate && <span>due {new Date(t.dueDate).toLocaleDateString()}</span>}
                  {t.assignedDate && <span>assigned {t.assignedDate}</span>}
                </div>
                {evidence && t.evidence && (
                  <span className={styles.evidence}>
                    {evidenceLabel(t.evidence.type)}: {t.evidence.detail}
                  </span>
                )}
                {t.verificationNote && <span className={styles.evidence}>Can’t be verified: {t.verificationNote}</span>}
                {reason && (
                  <span className={styles.evidence} data-testid="eod-reason">
                    Reason ({new Date(reason.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}): {reason.reason}
                  </span>
                )}
              </div>
              {canExplain && (
                <div className={styles.actions}>
                  <ReasonButton taskId={t.taskId} taskTitle={t.title} sourcePlatform={t.sourcePlatform} hasReason={!!reason} onSaved={onReasonSaved} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * One automatically generated EOD report, exactly as generated (nobody can
 * edit it), with the employee's reasons for unfinished work shown beside it
 * and its delivery log. Give either the report or its id.
 */
export function EodReportView({
  reportId,
  report: given,
  viewerId,
  canResend,
  onReasonSaved,
  preview,
}: {
  reportId?: string;
  report?: EodReportDetail;
  viewerId?: string;
  canResend?: boolean;
  onReasonSaved?: () => void;
  /** A live analysis of today (not a stored report): no delivery log. */
  preview?: boolean;
}) {
  const queryClient = useQueryClient();
  const id = given?.id ?? reportId ?? '';
  const fetched = useQuery({ queryKey: ['work-eod', id], queryFn: () => workAutomationService.report(id), enabled: !given && !!id });
  const deliveries = useQuery({ queryKey: ['work-eod-deliveries', id], queryFn: () => workAutomationService.deliveries(id), enabled: !!id && !preview });

  const r = given ?? fetched.data;
  if (!r) return fetched.isLoading ? <Skeleton height={160} /> : null;
  const s = r.sections;
  const reasons = new Map<string, TaskReason>();
  for (const x of r.reasons ?? []) if (!reasons.has(x.taskId)) reasons.set(x.taskId, x);
  const canExplain = !!viewerId && viewerId === r.userId;
  const savedReason = () => {
    void queryClient.invalidateQueries({ queryKey: ['work-eod', id] });
    onReasonSaved?.();
  };
  const unfinished = (title: string, items: TaskSnapshot[]) => (
    <Group title={title} items={items} reasons={reasons} canExplain={canExplain} onReasonSaved={savedReason} />
  );
  const openCount = s ? s.counts.pending + s.counts.overdue + s.counts.blocked + (s.counts.unableToVerify ?? 0) + s.counts.awaitingVerification : 0;

  return (
    <div className={styles.report} data-testid="eod-report">
      <div className={styles.meta}>
        <strong>{r.employeeName}</strong>
        <span>
          {r.date} ({r.timezone})
        </span>
        {r.generatedAt && <span>Generated automatically {new Date(r.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
        {r.wasMissed && <Badge variant="warning">Generated late</Badge>}
      </div>
      {r.summary && (
        <div>
          <div className={styles.meta}>{r.summarySource === 'ai' ? 'AI summary of the verified records below' : 'Summary'}</div>
          <p className={styles.summary}>{r.summary}</p>
        </div>
      )}
      {s?.assessment && s.assessment.headline !== 'worked' && (
        <div className={styles.note} data-testid="assessment">
          {assessmentSentence(s.assessment, openCount)}
        </div>
      )}
      {r.dataGaps.length > 0 && <div className={styles.note}>{r.dataGaps.join(' ')}</div>}
      {s && (
        <>
          {s.platforms && s.platforms.length > 0 && (
            <div className={styles.group}>
              <h4 className={styles.groupTitle}>By platform</h4>
              <table className={styles.table} data-testid="eod-platforms">
                <thead>
                  <tr>
                    <th>Platform</th>
                    <th className={styles.num}>Completed</th>
                    <th className={styles.num}>Pending</th>
                    <th className={styles.num}>Overdue</th>
                    <th className={styles.num}>Blocked</th>
                    <th className={styles.num}>Unable to verify</th>
                    <th>Verified activity</th>
                  </tr>
                </thead>
                <tbody>
                  {s.platforms.map((p) => (
                    <tr key={p.platform}>
                      <td>{platformLabel(p.platform)}</td>
                      <td className={styles.num}>{p.completed}</td>
                      <td className={styles.num}>{p.pending}</td>
                      <td className={styles.num}>{p.overdue}</td>
                      <td className={styles.num}>{p.blocked}</td>
                      <td className={styles.num}>{p.unableToVerify}</td>
                      <td>{p.activity > 0 ? `${p.activity} ${p.activityLabel ?? ''}` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Group title="Completed (verified)" items={s.completed} evidence />
          {unfinished('Overdue', s.overdue)}
          {unfinished('Blocked', s.blocked)}
          {unfinished('Unable to verify', s.unableToVerify ?? [])}
          {unfinished('Pending', s.pending)}
          {s.awaitingVerification.length > 0 && unfinished('Awaiting verification (older report)', s.awaitingVerification)}
          {s.meetings.items.length > 0 && (
            <div className={styles.group}>
              <h4 className={styles.groupTitle}>
                Meetings <Badge>{s.meetings.items.length}</Badge>
              </h4>
              {s.meetings.items.map((m, i) => (
                <div key={i} className={styles.meta}>
                  {m.title}
                  {m.organizer ? ` — ${m.organizer}` : ''}
                </div>
              ))}
            </div>
          )}
          {s.customerFollowUps.repliesSent > 0 && <div className={styles.meta}>{s.customerFollowUps.repliesSent} customer email repl{s.customerFollowUps.repliesSent === 1 ? 'y' : 'ies'} sent (recorded in the mailbox).</div>}
          {s.crmUpdates.length > 0 && (
            <div className={styles.group}>
              <h4 className={styles.groupTitle}>
                CRM updates <Badge>{s.crmUpdates.length}</Badge>
              </h4>
              {s.crmUpdates.map((c, i) => (
                <div key={i} className={styles.meta}>
                  {c.entity} {c.kind}
                  {c.customerName ? ` — ${c.customerName}` : ''}
                </div>
              ))}
            </div>
          )}
          <Group title="Next-day priorities" items={s.nextDayPriorities} />
        </>
      )}
      {!preview && (
      <div className={styles.group}>
        <h4 className={styles.groupTitle}>Email delivery</h4>
        {(deliveries.data ?? []).length === 0 && <span className={styles.meta}>No deliveries recorded.</span>}
        {(deliveries.data ?? []).map((d) => (
          <div key={d.role} className={styles.meta}>
            <Badge variant={DELIVERY_VARIANT[d.status]}>{d.status}</Badge>
            <span>{d.role === 'manager' ? 'Manager' : d.role === 'employee' ? 'Employee' : 'Admin'}</span>
            {d.recipientEmail && <span>{d.recipientEmail}</span>}
            {d.channel && <span>via {d.channel}</span>}
            {d.attempts > 0 && <span>{d.attempts} attempt(s)</span>}
            {d.skippedReason && <span>{skipReasonLabel(d.skippedReason)}</span>}
            {d.lastError && d.status === 'failed' && <span className={styles.error}>{d.lastError}</span>}
          </div>
        ))}
        {canResend && (deliveries.data ?? []).some((d) => d.status === 'failed') && (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={async () => {
                await workAutomationService.resend(id);
                void deliveries.refetch();
              }}
            >
              Retry failed deliveries
            </Button>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
