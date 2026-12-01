import { useQuery } from '@tanstack/react-query';
import { billingAdminService } from '@/services/billingAdminService';
import styles from './AgentMonitoring.module.css';

export const RANGE_PRESETS = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: '90d', label: 'Last 90 days' },
  { id: 'custom', label: 'Custom range' },
] as const;
export type RangeId = (typeof RANGE_PRESETS)[number]['id'];

export const MAX_CUSTOM_DAYS = 92;
const DAY = 86_400_000;

export interface RangeState {
  preset: RangeId;
  start: string;
  end: string;
}

export const DEFAULT_RANGE: RangeState = { preset: '7d', start: '', end: '' };

const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

/** What to ask the server for, in the viewer's own days. A range that reaches
 * the present has no "to", so a refresh includes what happened since. */
export function rangeParams(range: RangeState, now = new Date()): { from?: string; to?: string; error?: string } {
  const today = midnight(now);
  switch (range.preset) {
    case 'today':
      return { from: today.toISOString() };
    case 'yesterday':
      return { from: new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toISOString(), to: today.toISOString() };
    case 'custom': {
      if (!range.start || !range.end) return { error: 'Choose both dates.' };
      const from = new Date(`${range.start}T00:00:00`);
      const to = new Date(`${range.end}T00:00:00`);
      to.setDate(to.getDate() + 1); // the end day is included
      if (!(from < to)) return { error: 'The start date must not be after the end date.' };
      if (to.getTime() - from.getTime() > MAX_CUSTOM_DAYS * DAY) return { error: `Choose ${MAX_CUSTOM_DAYS} days or less.` };
      return { from: from.toISOString(), to: to.toISOString() };
    }
    default:
      return { from: new Date(now.getTime() - Number.parseInt(range.preset, 10) * DAY).toISOString() };
  }
}

export function Select({
  label, value, onChange, options, all,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  all?: string;
}) {
  return (
    <label className={styles.field}>
      {label}
      <select className={styles.control} value={value} onChange={(e) => onChange(e.target.value)}>
        {all !== undefined && <option value="">{all}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  );
}

// The same characters the server accepts.
const NAME = /^[A-Za-z0-9_\-.:/ ]{0,100}$/;

export function TextFilter({
  label, value, onChange, placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className={styles.field}>
      {label}
      <input
        className={styles.control}
        value={value}
        maxLength={100}
        placeholder={placeholder}
        onChange={(e) => NAME.test(e.target.value) && onChange(e.target.value)}
      />
    </label>
  );
}

export function RangeFilter({ range, onChange }: { range: RangeState; onChange: (range: RangeState) => void }) {
  return (
    <>
      <Select
        label="Date range"
        value={range.preset}
        onChange={(preset) => onChange({ ...range, preset: preset as RangeId })}
        options={RANGE_PRESETS.map((p) => ({ value: p.id, label: p.label }))}
      />
      {range.preset === 'custom' &&
        (['start', 'end'] as const).map((key) => (
          <label key={key} className={styles.field}>
            {key === 'start' ? 'From' : 'To'}
            <input type="date" className={styles.control} value={range[key]} onChange={(e) => onChange({ ...range, [key]: e.target.value })} />
          </label>
        ))}
    </>
  );
}

export function OrganizationFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const organizations = useQuery({
    queryKey: ['agent-monitoring', 'organizations'],
    queryFn: () => billingAdminService.getOrganizationsPage({ page: 1, limit: 100 }),
    staleTime: 5 * 60_000,
  });
  return (
    <Select
      label="Organization"
      value={value}
      onChange={onChange}
      all="All organizations"
      options={(organizations.data?.items ?? []).map((o) => ({ value: o.organizationId, label: o.name }))}
    />
  );
}
