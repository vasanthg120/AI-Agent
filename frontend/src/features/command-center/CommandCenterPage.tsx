import { useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiAlertTriangle, FiCheckCircle, FiHome, FiRefreshCw, FiWifiOff, FiZap } from 'react-icons/fi';
import { EmptyState, PageHeader, Skeleton } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { INTELLIGENCE_QUERY, intelligenceService, type IntelligenceOverview } from '@/services/intelligenceService';
import { useAuthStore } from '@/stores/authStore';
import { extractErrorMessage } from '@/utils/errors';
import { HaiveAtWork } from './HaiveAtWork';
import { HomeView } from './HomeView';
import { MyActions } from './MyActions';
import { ago } from './format';
import { greeting, plural, sentence } from './language';
import { useIntelligenceLive, type LiveState } from './useIntelligenceLive';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

type View = 'home' | 'actions' | 'work';

function viewOf(pathname: string): View {
  if (pathname.startsWith(ROUTES.actionCenter)) return 'actions';
  if (pathname.startsWith(ROUTES.agentWorkforce)) return 'work';
  return 'home';
}

const HEADER: Record<Exclude<View, 'home'>, { title: string; subtitle: string; icon: typeof FiHome }> = {
  actions: { title: 'My Actions', subtitle: 'Decisions waiting for you, issues Haive can’t sort out on its own, and your tasks.', icon: FiCheckCircle },
  work: { title: 'Haive at Work', subtitle: 'What Haive is doing for the business, and what it has finished.', icon: FiZap },
};

/**
 * Haive's three places, one route each (Home, My Actions, Haive at Work), from
 * one overview request that the socket keeps current (and a 60-second refresh
 * when it can't). The sidebar moves between them.
 */
export function CommandCenterPage() {
  const location = useLocation();
  const queryClient = useQueryClient();
  const view = viewOf(location.pathname);
  const fullName = useAuthStore((st) => [st.user?.firstName, st.user?.lastName].filter(Boolean).join(' '));
  const live = useIntelligenceLive();

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: [INTELLIGENCE_QUERY, 'overview'],
    queryFn: () => intelligenceService.overview(),
    refetchInterval: 60_000,
  });
  const check = useMutation({
    mutationFn: () => intelligenceService.scan(),
    onSuccess: () => {
      toast.success('Haive is checking now. Anything new appears here as it’s found.');
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: [INTELLIGENCE_QUERY] }), 4000);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const showBusiness = (data?.businesses.length ?? 0) > 1;
  const header =
    view === 'home'
      ? { title: fullName ? `${greeting()}, ${fullName}` : greeting(), subtitle: 'Here’s what matters in your business today.', icon: FiHome }
      : HEADER[view];

  return (
    <div className={cc.page}>
      <PageHeader
        title={header.title}
        icon={header.icon}
        subtitle={header.subtitle}
        meta={data && <StatusLine data={data} live={live} showWork={view !== 'work'} />}
        actions={
          data?.wholeBusiness && (
            <button type="button" className={cc.secondaryAction} onClick={() => check.mutate()} disabled={check.isPending} title="Ask Haive to check everything now, instead of waiting for the next check">
              <FiRefreshCw aria-hidden className={check.isPending ? cc.spin : undefined} /> Check now
            </button>
          )
        }
      />

      {live === 'offline' && (
        <p className={s.banner} data-tone="offline" role="status">
          <FiWifiOff aria-hidden /> You’re offline. What you see may be out of date; it refreshes when you’re back online.
        </p>
      )}
      {data && !data.enabled && (
        <p className={s.banner} data-tone="paused" role="status">
          <FiAlertTriangle aria-hidden /> Haive’s automatic checks are paused, so nothing new is being found. What you see is from before they stopped.
        </p>
      )}

      {isLoading ? (
        <Loading view={view} />
      ) : isError || !data ? (
        <EmptyState
          title="Couldn’t load this page"
          description={`${sentence(extractErrorMessage(error))} Your data is safe; please try again.`}
          action={
            <button type="button" className={cc.secondaryAction} onClick={() => void refetch()} disabled={isFetching}>
              <FiRefreshCw aria-hidden className={isFetching ? cc.spin : undefined} /> Try again
            </button>
          }
        />
      ) : view === 'actions' ? (
        <MyActions data={data} showBusiness={showBusiness} />
      ) : view === 'work' ? (
        <HaiveAtWork data={data} showBusiness={showBusiness} />
      ) : (
        <HomeView data={data} showBusiness={showBusiness} />
      )}
    </div>
  );
}

/**
 * One plain line: whether Haive is working, when it last checked, and whether
 * updates are live. (Haive at Work shows what it's working on itself.)
 */
function StatusLine({ data, live, showWork }: { data: IntelligenceOverview; live: LiveState; showWork: boolean }) {
  const running = showWork ? data.runs.filter((r) => r.status === 'running').length : 0;
  const last = data.runs.find((r) => r.status !== 'running');
  return (
    <span className={cc.watching}>
      <span className={clsx(cc.pulse, running > 0 && cc.pulseBusy)} aria-hidden />
      <span>
        {running > 0 ? `Haive is working on ${plural(running, 'thing')} now` : 'Haive is keeping watch'}
        {last ? ` · last check ${ago(last.finishedAt ?? last.startedAt)}` : ''}
        {data.businesses.length > 1 ? ` · ${plural(data.businesses.length, 'business', 'businesses')}` : ''}
        {live === 'reconnecting' && <span className={s.paused}> · live updates paused, refreshing every minute</span>}
      </span>
    </span>
  );
}

function Loading({ view }: { view: View }) {
  if (view === 'home') {
    return (
      <div className={s.home} aria-busy="true" aria-label="Loading">
        <Skeleton height={260} />
        <div className={s.homeGrid}>
          <Skeleton height={320} />
          <Skeleton height={320} />
        </div>
      </div>
    );
  }
  return (
    <div className={s.stack} aria-busy="true" aria-label="Loading">
      <Skeleton height={view === 'work' ? 110 : 180} />
      <Skeleton height={240} />
    </div>
  );
}
