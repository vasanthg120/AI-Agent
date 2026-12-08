import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { FiCheckSquare, FiDownload, FiLink, FiUser, FiUsers } from 'react-icons/fi';
import { Badge, Button, EmptyState, PageHeader, SectionCard, Skeleton, StatTile, Tabs } from '@/components/ui';
import { hasRole } from '@/utils/roles';
import { useAuthStore } from '@/stores/authStore';
import { workAutomationService } from '@/services/workAutomationService';
import type { WorkDay, WorkTask } from '@/services/workAutomationService';
import { IntegrationsPanel } from '@/features/work/IntegrationsPanel';
import { TeamWorkPanel } from '@/features/work/TeamWorkPage';
import { WorkTaskRow } from '@/features/work/WorkTaskRow';
import { platformLabel, tasksToCsv } from '@/features/work/workUtils';
import workStyles from '@/features/work/Work.module.css';
import styles from './TodoEodPage.module.css';

// Owners, admins and managers also get the read-only team view (the server enforces who they may see).
const MANAGING_ROLES = ['owner', 'admin', 'manager'];
// The list reflects the latest reconciliation with the sources; refresh what is shown regularly.
const REFRESH_MS = 5 * 60 * 1000;

function TaskGroup({ title, tasks, viewerId, onChanged, testId }: { title: string; tasks: WorkTask[]; viewerId: string; onChanged: () => void; testId: string }) {
  if (tasks.length === 0) return null;
  return (
    <section className={workStyles.group} aria-label={title} data-testid={testId}>
      <h3 className={workStyles.groupTitle}>
        {title} <Badge>{tasks.length}</Badge>
      </h3>
      <div className={workStyles.list}>
        {tasks.map((t) => (
          <WorkTaskRow key={t.id} task={t} viewerId={viewerId} onReasonSaved={onChanged} />
        ))}
      </div>
    </section>
  );
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function ScheduleNote({ day }: { day: WorkDay }) {
  const s = day.schedule;
  if (!s) return null;
  if (!s.enabled) return <div className={workStyles.note}>Automatic To-Do is switched off for this business. An admin can turn it on in Settings → Work automation.</div>;
  return (
    <div className={workStyles.meta} data-testid="todo-schedule">
      <span>
        {s.todoGeneratedAt
          ? s.todoGeneratedBy === 'login'
            ? `Today’s To-Do was generated automatically when you signed in at ${fmtTime(s.todoGeneratedAt)}`
            : `Today’s To-Do was generated automatically at ${fmtTime(s.todoGeneratedAt)}`
          : `Today’s To-Do is generated automatically when you sign in, or at ${s.workdayStart} (${s.timezone})`}
      </span>
      <span>· Statuses update from the source platforms throughout the day</span>
      <span>{s.workingDay === false ? '· Today is not a working day, so no EOD report is generated' : `· Your EOD report is generated at ${s.eodTime}`}</span>
    </div>
  );
}

/**
 * The employee's automatic To-Do: every task assigned to them across the
 * connected platforms (CRMs, Haive tasks, Outlook, Gmail, Microsoft calendar),
 * generated at the start of the working day and reconciled with the sources
 * all day. Nothing can be added, edited, completed, deleted or re-synced by
 * hand — status and completion come only from source evidence. The one input
 * is a reason for unfinished or blocked work.
 */
export function TodoEodPage() {
  const user = useAuthStore((state) => state.user);
  const viewerId = user?.id ?? '';
  const queryClient = useQueryClient();
  const canSeeTeam = MANAGING_ROLES.some((role) => hasRole(user, role));
  const [view, setView] = useState<'mine' | 'team'>('mine');
  const [platform, setPlatform] = useState<string>('all');

  // Same 'work-day' key prefix the app-wide sync-on-open refresh invalidates.
  const day = useQuery({ queryKey: ['work-day', 'me'], queryFn: () => workAutomationService.myDay(), refetchInterval: REFRESH_MS });
  const integrations = useQuery({ queryKey: ['work-integrations', 'me'], queryFn: () => workAutomationService.myIntegrations(), refetchInterval: REFRESH_MS });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['work-day'] });

  const d = day.data;
  const all = useMemo(() => (d ? [...d.overdue, ...(d.unableToVerify ?? []), ...d.open, ...d.completed] : []), [d]);
  const platforms = useMemo(() => [...new Set(all.map((t) => t.sourcePlatform))].sort(), [all]);
  const pick = (tasks: WorkTask[]) => (platform === 'all' ? tasks : tasks.filter((t) => t.sourcePlatform === platform));

  const download = () => {
    const blob = new Blob([tasksToCsv(pick(all))], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `todo-${d?.date ?? 'today'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const problems = (integrations.data?.sources ?? []).filter((s) => s.enabled && !s.healthy && s.connection.state !== 'not_connected').length;
  const viewTabs = [
    { id: 'mine', label: 'My To-Do', icon: <FiUser /> },
    { id: 'team', label: 'Team', icon: <FiUsers /> },
  ];

  return (
    <div className={styles.page}>
      <PageHeader
        icon={FiCheckSquare}
        title="To-Do"
        subtitle="Generated automatically from your connected platforms. Tasks complete only when their source shows the work was done."
        actions={
          <>
            {canSeeTeam && <Tabs items={viewTabs} activeId={view} onChange={(id) => setView(id as 'mine' | 'team')} />}
            {view === 'mine' && (
              <Button type="button" variant="outline" leftIcon={<FiDownload />} disabled={!d || all.length === 0} onClick={download}>
                Download CSV
              </Button>
            )}
          </>
        }
      />

      <motion.div key={view} className={styles.viewArea} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}>
        {view === 'team' ? (
          <TeamWorkPanel />
        ) : day.isLoading ? (
          <Skeleton height={300} />
        ) : day.isError || !d ? (
          <EmptyState icon={FiCheckSquare} title="Couldn’t load your To-Do" description="Please try again in a moment." />
        ) : (
          <>
            <ScheduleNote day={d} />

            <div className={workStyles.tiles} data-testid="todo-counts">
              <StatTile label="Pending" value={d.counts.pending} />
              <StatTile label="In progress" value={d.counts.inProgress} />
              <StatTile label="Overdue" value={d.counts.overdue} />
              <StatTile label="Blocked" value={d.counts.blocked} />
              <StatTile label="Unable to verify" value={d.counts.unableToVerify} />
              <StatTile label="Completed today" value={d.counts.completed} />
            </div>

            {integrations.data && (
              <SectionCard title={problems ? `Connected platforms — ${problems} need attention` : 'Connected platforms'} icon={FiLink}>
                <IntegrationsPanel data={integrations.data} />
              </SectionCard>
            )}

            {platforms.length > 1 && (
              <div className={styles.toolbar}>
                <div className={styles.boardFilterRow}>
                  <Tabs
                    items={[{ id: 'all', label: 'All' }, ...platforms.map((p) => ({ id: p, label: platformLabel(p) }))]}
                    activeId={platform}
                    onChange={setPlatform}
                  />
                </div>
              </div>
            )}

            {all.length === 0 ? (
              <EmptyState
                icon={FiCheckSquare}
                title="Nothing is assigned to you right now"
                description="Work assigned to you in your connected platforms appears here on its own. If a platform above is not connected or failing, its work can’t be shown."
              />
            ) : (
              <>
                <TaskGroup testId="group-overdue" title="Overdue" tasks={pick(d.overdue)} viewerId={viewerId} onChanged={refresh} />
                <TaskGroup testId="group-unverifiable" title="Unable to verify" tasks={pick(d.unableToVerify ?? [])} viewerId={viewerId} onChanged={refresh} />
                <TaskGroup testId="group-blocked" title="Blocked" tasks={pick(d.open.filter((t) => t.effectiveStatus === 'blocked'))} viewerId={viewerId} onChanged={refresh} />
                <TaskGroup testId="group-in-progress" title="In progress" tasks={pick(d.open.filter((t) => t.effectiveStatus === 'in_progress'))} viewerId={viewerId} onChanged={refresh} />
                <TaskGroup testId="group-pending" title="Pending" tasks={pick(d.open.filter((t) => t.effectiveStatus === 'pending'))} viewerId={viewerId} onChanged={refresh} />
                <TaskGroup testId="group-completed" title="Completed today (verified)" tasks={pick(d.completed)} viewerId={viewerId} onChanged={refresh} />
              </>
            )}
          </>
        )}
      </motion.div>
    </div>
  );
}
