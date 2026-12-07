import { useQuery, type QueryClient } from '@tanstack/react-query';
import { todoEodService } from '@/services/todoEodService';
import { todayUtc } from '@/utils/date';

// Morning/EOD reports are dated in the store's own time zone (see the
// backend's StoreSettingsService), so "today" on the To-Do and EOD pages is
// the store's date, not the browser's or UTC's — those differ from the
// store's for part of every day almost everywhere. Falls back to the UTC
// date (the old behavior) only if the store's date can't be read, so the
// pages still work. `ready` stays false until one or the other is known,
// so nothing is fetched for a date that is about to change.
export function useStoreToday(): { today: string; ready: boolean } {
  const { data, isError } = useQuery({
    queryKey: ['tasks-today'],
    queryFn: () => todoEodService.getToday(),
    staleTime: 5 * 60_000,
    refetchInterval: 15 * 60_000,
  });
  if (data) return { today: data.date, ready: true };
  return { today: todayUtc(), ready: isError };
}

// What a task status change can affect, other than the board it was made on:
// the EOD summary, both calendars and any other day/filter of the task list.
export function invalidateTaskViews(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: ['tasks'] });
  void queryClient.invalidateQueries({ queryKey: ['tasks-calendar'] });
  void queryClient.invalidateQueries({ queryKey: ['eod-summary'] });
  void queryClient.invalidateQueries({ queryKey: ['eod-calendar'] });
}
