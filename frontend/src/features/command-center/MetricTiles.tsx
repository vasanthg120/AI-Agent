import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { FiRefreshCw } from 'react-icons/fi';
import { Skeleton } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { analyticsDashboardService, type AnalyticsDashboardOverview } from '@/services/analyticsDashboardService';
import { useAuthStore } from '@/stores/authStore';
import { canViewAny } from '@/utils/access';
import { formatINR as money } from '@/utils/currency';
import { plural } from './language';
import cc from './CommandCenter.module.css';
import s from './Views.module.css';

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const forbidden = (err: unknown) => isAxiosError(err) && (err.response?.status === 403 || err.response?.status === 401);

/**
 * This month so far, from the Dashboard's own overview: the same request, cache
 * key and default range (start of the month to today), so the two pages share
 * one answer and one refresh, with the server's own permission and role
 * scoping. `hidden` when the person may not see the Dashboard's figures.
 */
export function useMonthFigures() {
  const user = useAuthStore((st) => st.user);
  const allowed = canViewAny(user, ['analytics', 'dashboard']);
  const now = new Date();
  const dateFrom = localDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const dateTo = localDate(now);
  const query = useQuery({
    queryKey: ['analytics-dashboard-overview', dateFrom, dateTo, undefined],
    queryFn: () => analyticsDashboardService.getOverview(dateFrom, dateTo),
    enabled: allowed,
    refetchInterval: 60_000,
    retry: (count, err) => !forbidden(err) && count < 2,
  });
  return { ...query, hidden: !allowed || (query.isError && forbidden(query.error)) };
}

export type MonthFigures = ReturnType<typeof useMonthFigures>;

export function scopeLabel(data: AnalyticsDashboardOverview): string {
  return data.scope.level === 'user' ? 'Your figures' : data.scope.level === 'store' ? (data.scope.storeName ?? 'Your store') : 'Whole business';
}

/** Days left in this month, today included. */
export function daysLeftInMonth(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
}

/** One sentence from the recorded figures, for when no AI briefing has been written today. */
export function figuresHeadline(data: AnalyticsDashboardOverview): string {
  const r = data.revenue;
  const left = daysLeftInMonth();
  if (r.targetAmount) return `${money(r.achieved)} won so far this month — ${Math.round(r.achievementPct ?? 0)}% of the ${money(r.targetAmount)} target, with ${plural(left, 'day')} to go.`;
  return `${money(r.achieved)} won so far this month from ${plural(data.deals.wonCount, 'deal')}, with ${plural(data.deals.openCount, 'open deal')} still due to close.`;
}

/**
 * Four figures for the month: what was won (recorded), where the month is
 * heading (a forecast, and labelled one), what could still close, and what
 * customers owe. Each opens the Dashboard, where the detail lives.
 */
export function MetricTiles({ figures }: { figures: MonthFigures }) {
  const navigate = useNavigate();
  const { data, isLoading, isError, refetch, isFetching, hidden } = figures;
  if (hidden) return null;

  if (isLoading) {
    return (
      <div className={s.figures} aria-busy="true" aria-label="Loading this month’s figures">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} height={96} />
        ))}
      </div>
    );
  }

  if (isError || !data) {
    return (
      <p className={s.inlineError} role="status">
        This month’s figures couldn’t load.{' '}
        <button type="button" className={cc.linkButton} onClick={() => void refetch()} disabled={isFetching}>
          <FiRefreshCw aria-hidden className={isFetching ? cc.spin : undefined} /> Try again
        </button>
      </p>
    );
  }

  const r = data.revenue;
  const monthGone = Math.round(r.forecastConfidence * 100);
  const projected = monthGone < 100 && r.predictedMonthEnd > 0;
  const open = () => navigate(ROUTES.dashboard);

  return (
    <div className={s.figures}>
      <button type="button" className={s.figure} onClick={open}>
        <span className={s.figureLabel}>Won this month</span>
        <span className={s.figureValue}>{money(r.achieved)}</span>
        <span className={s.figureSub}>{r.targetAmount ? `${Math.round(r.achievementPct ?? 0)}% of the ${money(r.targetAmount)} target` : plural(data.deals.wonCount, 'deal won', 'deals won')}</span>
        {r.targetAmount ? (
          <span className={s.meter} aria-hidden>
            <span style={{ width: `${Math.min(100, Math.max(0, r.achievementPct ?? 0))}%` }} />
          </span>
        ) : null}
      </button>

      <button type="button" className={s.figure} onClick={open} title={`A projection, not a result: where the month ends if the rest of it goes like the first ${monthGone}%.`}>
        <span className={s.figureLabel}>
          Month‑end <span className={s.forecastTag}>Forecast</span>
        </span>
        <span className={s.figureValue}>{projected ? money(r.predictedMonthEnd) : '—'}</span>
        <span className={s.figureSub}>
          {projected ? (r.targetAmount ? `${r.predictedMonthEnd >= r.targetAmount ? 'On pace to reach' : 'Short of'} the target at today’s pace` : 'At today’s pace') : monthGone >= 100 ? 'The month is complete' : 'Not enough sales yet to project'}
        </span>
      </button>

      <button type="button" className={s.figure} onClick={open}>
        <span className={s.figureLabel}>Open deals due this month</span>
        <span className={s.figureValue}>{money(data.deals.openValue)}</span>
        <span className={s.figureSub}>{plural(data.deals.openCount, 'deal')} still open</span>
      </button>

      <button type="button" className={s.figure} onClick={open}>
        <span className={s.figureLabel}>Owed by customers</span>
        <span className={s.figureValue}>{money(data.outstanding.total)}</span>
        <span className={s.figureSub}>Unpaid on quotations, as of now</span>
      </button>
    </div>
  );
}
