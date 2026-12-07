import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { motion } from 'framer-motion';
import { FiCalendar, FiCheckSquare, FiColumns, FiDownload } from 'react-icons/fi';
import {
  Badge,
  Button,
  Card,
  Dropdown,
  EmptyState,
  PageHeader,
  SectionCard,
  Skeleton,
  Switch,
  Tabs,
} from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { dayjs } from '@/utils/date';
import { hasRole } from '@/utils/roles';
import { useAuthStore } from '@/stores/authStore';
import { todoEodService } from '@/services/todoEodService';
import { invalidateTaskViews, useStoreToday } from './utils/useStoreToday';
import { GivenToYou } from '@/features/team-activity/GivenToYou';
import { Board } from './components/Board';
import { DateStepper } from './components/DateStepper';
import { DayProgress } from './components/DayProgress';
import { GenerateReportEmptyState } from './components/GenerateReportEmptyState';
import { MonthCalendar } from './components/MonthCalendar';
import { PRIORITY_VARIANT } from './components/TaskCard';
import type { TaskSource } from './utils/taskSource';
import styles from './TodoEodPage.module.css';

// Whether today's board is empty because the morning to-do hasn't been
// generated yet (Board's own per-column empty state doesn't explain why, or
// offer anything to do about it) vs. genuinely no tasks for this person — a
// past date is never treated this way, since "Generate Now" can't
// retroactively backfill it. Decided from whether the day's morning report
// exists, not from the board being empty: with "My tasks only" a generated
// day can show no tasks for one person, and offering to generate it again
// there was wrong. The tasks query shares Board.tsx's own ['tasks', params]
// key, so it is the same cached fetch, never a second request. A failed
// request is never read as "not generated".
function useTodayBoardIsEmpty(params: { dateFrom: string; dateTo: string; mine?: boolean }, enabled: boolean) {
  const month = params.dateFrom.slice(0, 7);
  const tasks = useQuery({
    queryKey: ['tasks', params],
    queryFn: () => todoEodService.getTasks(params),
    enabled,
  });
  const morning = useQuery({
    queryKey: ['tasks-calendar', month, 'morning'],
    queryFn: () => todoEodService.getCalendar(month, 'morning'),
    enabled,
  });
  if (!enabled || !tasks.isSuccess || !morning.isSuccess) return false;
  const morningGenerated = morning.data.days.some((d) => d.date === params.dateFrom && d.reportCount > 0);
  return !morningGenerated && tasks.data.length === 0;
}

// The roles the server lets see the whole shared board (mine=false).
const MANAGING_ROLES = ['owner', 'admin', 'manager'];

const VIEW_TABS = [
  { id: 'board', label: 'Board', icon: <FiColumns /> },
  { id: 'calendar', label: 'Calendar', icon: <FiCalendar /> },
];

// category is freeform AI-extracted text (see utils/taskSource.ts), so this
// filter is a best-effort keyword split, not a guaranteed-accurate source
// field — "All" stays the default so nothing is ever hidden by a misclassification.
const SOURCE_TABS: { id: TaskSource | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'crm', label: 'CRM' },
  { id: 'mail', label: 'Mail' },
  { id: 'other', label: 'Other' },
];

export function TodoEodPage() {
  const [view, setView] = useState<'board' | 'calendar'>('board');
  const [sourceFilter, setSourceFilter] = useState<TaskSource | 'all'>('all');
  const user = useAuthStore((state) => state.user);
  // Only owners/admins/managers may see the whole shared board (the server
  // enforces the same rule); everyone else always sees their own tasks plus
  // the still-unassigned ones, so the toggle is only offered to them.
  const canSeeWholeBoard = MANAGING_ROLES.some((role) => hasRole(user, role));
  // Default ON — the personal view (assigned to me + still-unassigned).
  // Sent explicitly either way: the server treats a missing value as "mine",
  // so switching this off used to change nothing.
  const [mineOnlyChoice, setMineOnly] = useState(true);
  const mineOnly = mineOnlyChoice || !canSeeWholeBoard;
  // The store's own date (reports are dated in the store's time zone). The
  // board/month start there until the user picks another day or month.
  const { today, ready } = useStoreToday();
  const [pickedMonth, setMonth] = useState<string | null>(null);
  const month = pickedMonth ?? today.slice(0, 7);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  // The board is scoped to a single day (tasks are grouped per DailyReport,
  // which is per-day) — default to today, but let the user step back to
  // whichever day actually has a generated report, since "today" may not
  // have one yet (morning/EOD generation runs on a schedule).
  const [pickedBoardDate, setBoardDate] = useState<string | null>(null);
  const boardDate = pickedBoardDate ?? today;
  const queryClient = useQueryClient();
  const boardParams = { dateFrom: boardDate, dateTo: boardDate, mine: mineOnly };
  const isToday = boardDate === today;
  const todayBoardIsEmpty = useTodayBoardIsEmpty(boardParams, ready && isToday);

  const { data: calendarData } = useQuery({
    queryKey: ['tasks-calendar', month, mineOnly],
    queryFn: () => todoEodService.getCalendar(month, undefined, mineOnly),
    enabled: ready && view === 'calendar',
  });

  const dateParams = { dateFrom: selectedDate ?? undefined, dateTo: selectedDate ?? undefined, mine: mineOnly };
  const { data: dateTasks } = useQuery({
    queryKey: ['tasks', dateParams],
    queryFn: () => todoEodService.getTasks(dateParams),
    enabled: view === 'calendar' && !!selectedDate,
  });

  const handleDownload = async (format: 'pdf' | 'csv') => {
    try {
      const date = view === 'calendar' ? selectedDate : boardDate;
      const params = date ? { dateFrom: date, dateTo: date, mine: mineOnly } : { mine: mineOnly };
      await todoEodService.downloadExport(format, params);
    } catch (err) {
      toast.error(extractErrorMessage(err));
    }
  };

  return (
    <div className={styles.page}>
      <PageHeader
        icon={FiCheckSquare}
        title="To-Do"
        subtitle="Your day's tasks, generated by the AI before opening. Drag a card between columns to update its status."
        actions={
          <>
            <Tabs items={VIEW_TABS} activeId={view} onChange={(id) => setView(id as 'board' | 'calendar')} />
            <Dropdown
              align="right"
              trigger={
                <Button type="button" variant="outline" leftIcon={<FiDownload />}>
                  Download
                </Button>
              }
              items={[
                { id: 'pdf', label: 'Export as PDF', onSelect: () => void handleDownload('pdf') },
                { id: 'csv', label: 'Export as CSV', onSelect: () => void handleDownload('csv') },
              ]}
            />
          </>
        }
      />

      <motion.div
        key={view}
        className={styles.viewArea}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      >
        {view === 'board' ? (
          <>
            {/* Tasks a manager (or a customer, job or deal) gave this person — beside the AI's daily list. */}
            <GivenToYou />
            <div className={styles.toolbar}>
              <DateStepper date={boardDate} onChange={setBoardDate} />
              <div className={styles.boardFilterRow}>
                <Tabs
                  items={SOURCE_TABS}
                  activeId={sourceFilter}
                  onChange={(id) => setSourceFilter(id as TaskSource | 'all')}
                />
                {canSeeWholeBoard && <Switch label="My tasks only" checked={mineOnly} onChange={setMineOnly} />}
              </div>
            </div>
            {ready && !todayBoardIsEmpty && <DayProgress params={boardParams} />}
            {!ready ? (
              <Skeleton height={300} />
            ) : todayBoardIsEmpty ? (
              <Card>
                <GenerateReportEmptyState
                  reportType="morning"
                  title="Today's to-do list hasn't been generated yet"
                  description="It runs automatically near opening time. An admin can generate it now instead of waiting."
                  onGenerated={() => invalidateTaskViews(queryClient)}
                />
              </Card>
            ) : (
              <Board params={boardParams} sourceFilter={sourceFilter} />
            )}
          </>
        ) : (
          <div className={styles.calendarLayout}>
            <div className={styles.calendarPanel}>
              <SectionCard title="Calendar" icon={FiCalendar}>
                <MonthCalendar
                  month={month}
                  days={calendarData?.days ?? []}
                  selectedDate={selectedDate}
                  onSelectDate={setSelectedDate}
                  onMonthChange={setMonth}
                />
              </SectionCard>
            </div>
            <div className={styles.selectedDateTasks}>
              <SectionCard
                title={selectedDate ? `Tasks — ${dayjs(selectedDate).format('dddd, MMM D')}` : 'Tasks'}
                icon={FiCheckSquare}
              >
                {!selectedDate ? (
                  <EmptyState
                    compact
                    icon={FiCalendar}
                    title="Pick a day"
                    description="Days with a dot have tasks — red means something urgent."
                  />
                ) : !dateTasks || dateTasks.length === 0 ? (
                  <EmptyState compact icon={FiCheckSquare} title="No tasks that day" />
                ) : (
                  <div className={styles.taskList}>
                    {dateTasks.map((task, i) => (
                      <motion.div
                        key={task.id}
                        className={styles.taskRow}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.25, delay: Math.min(i, 10) * 0.03 }}
                      >
                        <span className={task.status === 'done' ? styles.taskDone : undefined}>{task.title}</span>
                        <Badge variant={PRIORITY_VARIANT[task.priority]}>{task.priority}</Badge>
                      </motion.div>
                    ))}
                  </div>
                )}
              </SectionCard>
            </div>
          </div>
        )}
      </motion.div>
    </div>
  );
}
