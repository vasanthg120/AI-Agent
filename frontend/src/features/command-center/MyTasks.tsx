import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiArrowRight, FiCheck, FiCheckCircle, FiRefreshCw } from 'react-icons/fi';
import { Skeleton } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { todoEodService, type TodoTask } from '@/services/todoEodService';
import { useAuthStore } from '@/stores/authStore';
import { invalidateTaskViews, useStoreToday } from '@/features/todo-eod/utils/useStoreToday';
import { extractErrorMessage } from '@/utils/errors';
import { plural } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

const DAYS_BACK = 14;
const RANK: Record<TodoTask['priority'], number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const PRIORITY: Record<TodoTask['priority'], string> = { urgent: 'Urgent', high: 'High priority', medium: 'Normal', low: 'Low priority' };

function minusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function dayLabel(date: string, today: string): string {
  if (date === today) return 'today';
  if (date === minusDays(today, 1)) return 'yesterday';
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/**
 * To-Do tasks assigned to you and not done, from the last two weeks, overdue
 * first. The To-Do board's own request, cache key and "today" (the store's
 * date), so a change on either page shows on both.
 */
export function useMyTasks() {
  const me = useAuthStore((st) => st.user?.id);
  const { today, ready } = useStoreToday();
  const params = { dateFrom: minusDays(today, DAYS_BACK), dateTo: today, mine: true };
  const query = useQuery({
    queryKey: ['tasks', params],
    queryFn: () => todoEodService.getTasks(params),
    enabled: ready,
    refetchInterval: 60_000,
  });
  const mine = (query.data ?? [])
    .filter((t) => t.status !== 'done' && t.assignedUserId === me)
    .sort((a, b) => Number(b.isOverdue) - Number(a.isOverdue) || RANK[a.priority] - RANK[b.priority] || a.date.localeCompare(b.date));
  return { today, mine, isLoading: !ready || query.isLoading, isError: query.isError, refetch: query.refetch, isFetching: query.isFetching };
}

/** Marks a task done (the board's own update), refreshing every view that shows it. */
export function useMarkTaskDone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => todoEodService.updateTaskStatus(id, 'done'),
    onSuccess: () => {
      toast.success('Marked done.');
      invalidateTaskViews(queryClient);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
}

/** My Actions' task list: what you were given to do, overdue first. */
export function MyTasks() {
  const navigate = useNavigate();
  const tasks = useMyTasks();
  const done = useMarkTaskDone();
  const overdue = tasks.mine.filter((t) => t.isOverdue).length;

  return (
    <section id="tasks" className={s.card} aria-labelledby="tasks-title">
      <div className={s.cardHead}>
        <h2 id="tasks-title" className={s.cardTitle}>
          Your tasks {tasks.mine.length > 0 && <span className={s.count}>{tasks.mine.length}</span>}
        </h2>
        <button type="button" className={cc.linkButton} onClick={() => navigate(ROUTES.todoEod)}>
          To-Do board <FiArrowRight aria-hidden />
        </button>
      </div>
      {overdue > 0 && <p className={s.metaLine}>{plural(overdue, 'task is', 'tasks are')} past the day {overdue === 1 ? 'it was' : 'they were'} due.</p>}
      {tasks.isLoading ? (
        <Skeleton height={96} />
      ) : tasks.isError ? (
        <p className={s.inlineError} role="status">
          Your tasks couldn’t load.{' '}
          <button type="button" className={cc.linkButton} onClick={() => void tasks.refetch()} disabled={tasks.isFetching}>
            <FiRefreshCw aria-hidden /> Try again
          </button>
        </p>
      ) : tasks.mine.length ? (
        <ul className={s.tasks}>
          {tasks.mine.map((t) => (
            <li key={t.id} className={s.task}>
              <button
                type="button"
                className={s.taskCheck}
                onClick={() => done.mutate(t.id)}
                disabled={done.isPending && done.variables === t.id}
                aria-label={`Mark “${t.title}” done`}
                title="Mark done"
              >
                <FiCheck aria-hidden />
              </button>
              <div className={s.taskText}>
                <span className={s.taskTitle}>{t.title}</span>
                <span className={s.rowMeta}>
                  {t.isOverdue && <span className={clsx(s.word, s.late)}>Overdue</span>}
                  <span>{PRIORITY[t.priority]}</span>
                  <span>from {dayLabel(t.date, tasks.today)}</span>
                  {t.status === 'in_progress' && <span>in progress</span>}
                </span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className={s.calm}>
          <FiCheckCircle aria-hidden />
          <div>
            <strong>No open tasks assigned to you.</strong>
            <span>Tasks from your morning report and anything a manager gives you appear here.</span>
          </div>
        </div>
      )}
    </section>
  );
}
