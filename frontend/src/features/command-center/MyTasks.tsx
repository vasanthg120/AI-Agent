import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FiArrowRight, FiCheckCircle, FiRefreshCw } from 'react-icons/fi';
import { Skeleton } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { workAutomationService, type WorkPriority, type WorkTask } from '@/services/workAutomationService';
import { useAuthStore } from '@/stores/authStore';
import { WorkTaskRow } from '@/features/work/WorkTaskRow';
import { extractErrorMessage } from '@/utils/errors';
import { plural, sentence } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

// The To-Do page's own refresh (TodoEodPage): statuses come from the source platforms.
const REFRESH_MS = 5 * 60 * 1000;
const RANK: Record<WorkPriority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/**
 * Your To-Do for today, still open: the To-Do page's own request and cache
 * key (['work-day', 'me']), so both pages show one answer. Overdue first, then
 * tasks the source couldn't confirm, then the rest by priority.
 */
export function useMyTasks() {
  const day = useQuery({ queryKey: ['work-day', 'me'], queryFn: () => workAutomationService.myDay(), refetchInterval: REFRESH_MS });
  const d = day.data;
  const seen = new Set<string>();
  const mine: WorkTask[] = [];
  for (const t of [...(d?.overdue ?? []), ...(d?.unableToVerify ?? []), ...[...(d?.open ?? [])].sort((a, b) => RANK[a.priority] - RANK[b.priority])]) {
    if (seen.has(t.id) || t.effectiveStatus === 'completed') continue;
    seen.add(t.id);
    mine.push(t);
  }
  return {
    mine,
    overdue: mine.filter((t) => t.effectiveStatus === 'overdue'),
    isLoading: day.isLoading,
    isError: day.isError,
    error: day.error,
    refetch: day.refetch,
    isFetching: day.isFetching,
  };
}

/**
 * My Actions' task list: what's on your To-Do today and not yet done. Each task
 * shows its status as the source platform reports it; nothing here changes a
 * task (completion is confirmed from the source). As on the To-Do page, you
 * can say why something is unfinished or blocked.
 */
export function MyTasks() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useAuthStore((st) => st.user?.id ?? '');
  const tasks = useMyTasks();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['work-day'] });

  return (
    <section id="tasks" className={s.card} aria-labelledby="tasks-title">
      <div className={s.cardHead}>
        <h2 id="tasks-title" className={s.cardTitle}>
          Your tasks {tasks.mine.length > 0 && <span className={s.count}>{tasks.mine.length}</span>}
        </h2>
        <button type="button" className={cc.linkButton} onClick={() => navigate(ROUTES.todoEod)}>
          To-Do <FiArrowRight aria-hidden />
        </button>
      </div>
      {tasks.overdue.length > 0 && <p className={s.metaLine}>{plural(tasks.overdue.length, 'task is', 'tasks are')} overdue. Tasks complete themselves once the source shows the work was done.</p>}
      {tasks.isLoading ? (
        <Skeleton height={96} />
      ) : tasks.isError ? (
        <p className={s.inlineError} role="status">
          {sentence(extractErrorMessage(tasks.error))}{' '}
          <button type="button" className={cc.linkButton} onClick={() => void tasks.refetch()} disabled={tasks.isFetching}>
            <FiRefreshCw aria-hidden /> Try again
          </button>
        </p>
      ) : tasks.mine.length ? (
        <div className={s.list}>
          {tasks.mine.map((t) => (
            <WorkTaskRow key={t.id} task={t} viewerId={me} onReasonSaved={refresh} />
          ))}
        </div>
      ) : (
        <div className={s.calm}>
          <FiCheckCircle aria-hidden />
          <div>
            <strong>Nothing open on your To-Do today.</strong>
            <span>Tasks assigned to you in your CRM, email, calendar and Haive appear here.</span>
          </div>
        </div>
      )}
    </section>
  );
}
