import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FiCalendar, FiCheckSquare } from 'react-icons/fi';
import { Badge, Button, SectionCard } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { workAutomationService } from '@/services/workAutomationService';
import { platformLabel, PRIORITY_VARIANT, STATUS_LABEL, STATUS_VARIANT } from '@/features/work/workUtils';
import { dayjs } from '@/utils/date';
import styles from '../business-dashboard.module.css';

export interface CompactCalendarEvent {
  id: string;
  title: string;
  start: string;
  userName?: string;
}

function eventTime(start: string): string {
  return start ? dayjs(start).format('h:mm A') : '';
}

// Tier 3 — the signed-in person's automatic To-Do (the same query and cache as
// the /todo-eod page, so both always agree): the 5 most urgent open items,
// overdue first, with their system-determined status. Read-only. Confirmed with the user: Today's Meetings stays alongside
// this tier as a small add-on rather than being dropped (no dedicated
// calendar page exists yet to send it to).
export function TodaysTasksSection({
  calendarEvents,
  calendarMessage,
}: {
  calendarEvents?: CompactCalendarEvent[];
  calendarMessage?: string;
}) {
  const navigate = useNavigate();
  const { data: day, isLoading } = useQuery({
    queryKey: ['work-day', 'me'],
    queryFn: () => workAutomationService.myDay(),
    refetchInterval: 5 * 60_000,
  });
  // The server already orders each group by urgency.
  const tasks = day ? [...day.overdue, ...(day.unableToVerify ?? []), ...day.open] : undefined;
  const topTasks = (tasks ?? []).slice(0, 5);

  return (
    <div className={styles.twoColumn}>
      <SectionCard
        title="Today's Tasks"
        icon={FiCheckSquare}
        action={
          <Button type="button" variant="ghost" size="sm" onClick={() => navigate(ROUTES.todoEod)}>
            View full board →
          </Button>
        }
      >
        {isLoading || !tasks ? (
          <div className={styles.emptyState}>Loading…</div>
        ) : topTasks.length === 0 ? (
          <div className={styles.emptyState}>Nothing is assigned to you in your connected platforms right now.</div>
        ) : (
          topTasks.map((t) => (
            <div key={t.id} className={styles.listItem}>
              <div className={styles.listItemMain}>
                <span className={styles.listItemTitle}>{t.title}</span>
                <span className={styles.listItemMeta}>{platformLabel(t.sourcePlatform)}</span>
              </div>
              <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
                <Badge variant={STATUS_VARIANT[t.effectiveStatus]}>{STATUS_LABEL[t.effectiveStatus]}</Badge>
                <Badge variant={PRIORITY_VARIANT[t.priority]}>{t.priority}</Badge>
              </div>
            </div>
          ))
        )}
      </SectionCard>

      <SectionCard title="Today's Meetings" icon={FiCalendar}>
        {calendarMessage ? (
          <div className={styles.emptyState}>{calendarMessage}</div>
        ) : !calendarEvents || calendarEvents.length === 0 ? (
          <div className={styles.emptyState}>No meetings today.</div>
        ) : (
          calendarEvents.map((e) => (
            <div key={e.id} className={styles.listItem}>
              <div className={styles.listItemMain}>
                <span className={styles.listItemTitle}>{e.title || 'Untitled event'}</span>
                <span className={styles.listItemMeta}>
                  {e.userName ? `${e.userName} — ` : ''}
                  {eventTime(e.start)}
                </span>
              </div>
            </div>
          ))
        )}
      </SectionCard>
    </div>
  );
}
