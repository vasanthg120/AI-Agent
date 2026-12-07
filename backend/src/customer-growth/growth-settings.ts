// Customer Growth settings — one document per organization (customer_growth_settings),
// editable by its owner/admins. Every value is clamped to a sensible range, so a
// bad value can never break the predictions or flood anyone with notifications.

export interface GrowthSettings {
  /** The reorder interval used when a customer's own history is too short to predict from. Shown as an estimate. */
  defaultReorderIntervalDays: number;
  /** How many orders (on different days) a prediction needs before it is called a prediction. */
  minOrdersForPrediction: number;
  /** A reorder this many days away or closer is "upcoming". */
  upcomingWindowDays: number;
  /** No purchase for this long: "not purchased recently". */
  notPurchasedRecentlyDays: number;
  /** An opportunity worth at least this much (customer's currency) is "high value". 0 = off. */
  highValueOpportunityAmount: number;
  /** A follow-up date this many days away or closer is "approaching". */
  followUpApproachingDays: number;
  /** A reminder for the same still-open situation is repeated no more often than this. */
  reminderRepeatDays: number;
  /** An opportunity nobody has contacted this many days after it became due is flagged "not contacted". */
  notContactedAfterDays: number;
  /** A sent quotation with no answer for this long is "awaiting response". */
  quotationAwaitingDays: number;
  /** Local hour (0-23, organization timezone) the daily run sends its notifications from. */
  dailyRunHour: number;
  notificationsEnabled: boolean;
  /** Also tell the salesperson's managers (owners/admins, and managers of the salesperson's store). */
  notifyManagers: boolean;
}

export const DEFAULT_GROWTH_SETTINGS: GrowthSettings = {
  defaultReorderIntervalDays: 90,
  minOrdersForPrediction: 3,
  upcomingWindowDays: 14,
  notPurchasedRecentlyDays: 180,
  highValueOpportunityAmount: 0,
  followUpApproachingDays: 1,
  reminderRepeatDays: 7,
  notContactedAfterDays: 3,
  quotationAwaitingDays: 7,
  dailyRunHour: 8,
  notificationsEnabled: true,
  notifyManagers: true,
};

const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const n = typeof value === 'number' ? value : Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, Math.round(n)));
};
const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);

export function resolveGrowthSettings(saved?: Partial<GrowthSettings> | null): GrowthSettings {
  const s = saved ?? {};
  const d = DEFAULT_GROWTH_SETTINGS;
  return {
    defaultReorderIntervalDays: clampInt(s.defaultReorderIntervalDays, 7, 730, d.defaultReorderIntervalDays),
    minOrdersForPrediction: clampInt(s.minOrdersForPrediction, 2, 20, d.minOrdersForPrediction),
    upcomingWindowDays: clampInt(s.upcomingWindowDays, 1, 90, d.upcomingWindowDays),
    notPurchasedRecentlyDays: clampInt(s.notPurchasedRecentlyDays, 30, 1095, d.notPurchasedRecentlyDays),
    highValueOpportunityAmount: clampInt(s.highValueOpportunityAmount, 0, 1_000_000_000, d.highValueOpportunityAmount),
    followUpApproachingDays: clampInt(s.followUpApproachingDays, 0, 14, d.followUpApproachingDays),
    reminderRepeatDays: clampInt(s.reminderRepeatDays, 1, 90, d.reminderRepeatDays),
    notContactedAfterDays: clampInt(s.notContactedAfterDays, 0, 60, d.notContactedAfterDays),
    quotationAwaitingDays: clampInt(s.quotationAwaitingDays, 1, 90, d.quotationAwaitingDays),
    dailyRunHour: clampInt(s.dailyRunHour, 0, 23, d.dailyRunHour),
    notificationsEnabled: bool(s.notificationsEnabled, d.notificationsEnabled),
    notifyManagers: bool(s.notifyManagers, d.notifyManagers),
  };
}
