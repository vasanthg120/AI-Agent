import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Badge, Button, EmptyState, Skeleton, Switch } from '@/components/ui';
import { billingAdminService } from '@/services/billingAdminService';
import {
  providerBudgetAdminService as service,
  type ProviderBudget,
  type ProviderBudgetInput,
} from '@/services/providerBudgetAdminService';
import { extractErrorMessage } from '@/utils/errors';
// The same cards, fields and meters as the organization's own budget screen.
import styles from '../settings/tabs/governance/Governance.module.css';

const EMPTY: ProviderBudgetInput = {
  scope: 'provider', scopeId: 'anthropic', period: 'monthly', limitCredits: null, limitTokens: null,
  alertThresholdPct: 80, hardLimit: true, enabled: true,
};
const optionalNumber = (text: string) => (text.trim() === '' ? null : Number(text));
const amount = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });

const inputOf = (b: ProviderBudget): ProviderBudgetInput => ({
  scope: 'provider', scopeId: b.scopeId, period: b.period, limitCredits: b.limitCredits, limitTokens: b.limitTokens,
  alertThresholdPct: b.alertThresholdPct, hardLimit: b.hardLimit, enabled: b.enabled,
});

function BudgetCard({ budget, busy, onToggle, onRemove }: {
  budget: ProviderBudget; busy: boolean; onToggle: () => void; onRemove: () => void;
}) {
  return (
    <div className={styles.card}>
      <div className={`${styles.row} ${styles.between}`}>
        <span className={styles.title}>{budget.scopeId} · {budget.period}</span>
        <span className={styles.row}>
          {!budget.enabled && <Badge>off</Badge>}
          <Badge variant={budget.hardLimit ? 'accent' : 'neutral'}>{budget.hardLimit ? 'hard limit' : 'alert only'}</Badge>
        </span>
      </div>
      <span className={styles.muted}>
        {budget.limitCredits !== null ? `${amount(budget.limitCredits)} credits` : ''}
        {budget.limitCredits !== null && budget.limitTokens !== null ? ' · ' : ''}
        {budget.limitTokens !== null ? `${amount(budget.limitTokens)} tokens` : ''}
        {' '}· alert at {budget.alertThresholdPct}%
      </span>
      {!budget.enforcedAtStart && (
        <p className={styles.warning}>
          Requests aren’t checked against this provider when they start, so this limit isn’t enforced and its usage may
          be incomplete.
        </p>
      )}
      {budget.periods.length === 0 && (
        <p className={styles.warning}>
          No usage data for this period. Either nothing has been used yet, or this provider’s usage isn’t being counted.
        </p>
      )}
      {budget.periods.map((period) => (
        <div key={period.periodKey} className={styles.field}>
          <span>
            {period.periodKey}: {amount(period.spentCredits)} credits spent, {amount(period.reservedCredits)} reserved,{' '}
            {amount(period.spentTokens)} tokens
          </span>
          <span>
            Remaining:{' '}
            {[
              period.remainingCredits !== null ? `${amount(period.remainingCredits)} credits` : '',
              period.remainingTokens !== null ? `${amount(period.remainingTokens)} tokens` : '',
            ].filter(Boolean).join(' · ')}
          </span>
          <div className={styles.meter} role="meter" aria-label="Budget used" aria-valuenow={period.usedPct} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={`${styles.meterFill} ${period.usedPct >= budget.alertThresholdPct ? styles.meterOver : ''}`}
              style={{ width: `${Math.min(period.usedPct, 100)}%` }}
            />
          </div>
          {period.alerts.length > 0 && <span className={styles.warning}>Alert: reached {Math.max(...period.alerts)}% of the limit.</span>}
        </div>
      ))}
      <div className={styles.row}>
        <Button size="sm" variant="outline" disabled={busy} onClick={onToggle}>{budget.enabled ? 'Turn off' : 'Turn on'}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onRemove}>Delete</Button>
      </div>
    </div>
  );
}

function OrganizationBudgets({ organizationId }: { organizationId: string }) {
  const [draft, setDraft] = useState(EMPTY);
  const queryClient = useQueryClient();
  const queryKey = ['admin-provider-budgets', organizationId];
  const status = useQuery({ queryKey: [...queryKey, 'status'], queryFn: () => service.status(organizationId), retry: false });
  const usage = useQuery({ queryKey: [...queryKey, 'usage'], queryFn: () => service.usage(organizationId), retry: false });
  const change = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey }),
    onError: (error) => toast.error(extractErrorMessage(error)),
  });

  // With the platform switch off these routes don't exist.
  if (status.isError || usage.isError) {
    return (
      <p className={styles.warning} role="alert">
        Provider budget data is unavailable: {extractErrorMessage(status.error ?? usage.error)}. Check that agent
        governance is switched on for the platform.
      </p>
    );
  }
  if (status.isLoading || usage.isLoading) return <Skeleton height={120} />;

  return (
    <div className={styles.stack}>
      {status.data?.policyEnabled === false && (
        <p className={styles.warning}>
          This organization hasn’t turned agent governance on, so none of these budgets is enforced or counted.
        </p>
      )}
      <form
        className={styles.card}
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate(() => service.create(organizationId, { ...draft, scopeId: draft.scopeId.trim().toLowerCase() }), {
            onSuccess: () => {
              setDraft(EMPTY);
              void queryClient.invalidateQueries({ queryKey });
            },
          });
        }}
      >
        <span className={styles.title}>Add a provider budget</span>
        <div className={styles.grid}>
          <label className={styles.field}>
            Provider
            <input required pattern="[A-Za-z0-9_\-]{2,40}" value={draft.scopeId} onChange={(e) => setDraft((d) => ({ ...d, scopeId: e.target.value }))} />
          </label>
          <label className={styles.field}>
            Period
            <select value={draft.period} onChange={(e) => setDraft((d) => ({ ...d, period: e.target.value as ProviderBudgetInput['period'] }))}>
              <option value="daily">Daily</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
          <label className={styles.field}>
            Credit limit
            <input type="number" min={1} value={draft.limitCredits ?? ''} onChange={(e) => setDraft((d) => ({ ...d, limitCredits: optionalNumber(e.target.value) }))} />
          </label>
          <label className={styles.field}>
            Token limit
            <input type="number" min={1000} value={draft.limitTokens ?? ''} onChange={(e) => setDraft((d) => ({ ...d, limitTokens: optionalNumber(e.target.value) }))} />
          </label>
          <label className={styles.field}>
            Alert at (%)
            <input type="number" min={1} max={100} value={draft.alertThresholdPct} onChange={(e) => setDraft((d) => ({ ...d, alertThresholdPct: Number(e.target.value) }))} />
          </label>
        </div>
        <Switch label="Hard limit: refuse work that doesn’t fit" checked={draft.hardLimit} onChange={(hardLimit) => setDraft((d) => ({ ...d, hardLimit }))} />
        <div>
          <Button type="submit" size="sm" disabled={change.isPending || (draft.limitCredits === null && draft.limitTokens === null)}>
            Add budget
          </Button>
        </div>
      </form>
      {usage.data?.length === 0 && <EmptyState compact title="No provider budgets for this organization" />}
      {usage.data?.map((budget) => (
        <BudgetCard
          key={budget.id}
          budget={budget}
          busy={change.isPending}
          onToggle={() => change.mutate(() => service.update(organizationId, budget.id, { ...inputOf(budget), enabled: !budget.enabled }))}
          onRemove={() => {
            if (window.confirm(`Delete the ${budget.period} ${budget.scopeId} budget?`)) {
              change.mutate(() => service.remove(organizationId, budget.id));
            }
          }}
        />
      ))}
    </div>
  );
}

export function ProviderBudgetsTab() {
  const [search, setSearch] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const organizations = useQuery({
    queryKey: ['admin-provider-budgets', 'organizations', search],
    queryFn: () => billingAdminService.getOrganizationsPage({ page: 1, limit: 50, search: search || undefined, sortBy: 'name' }),
    retry: false,
  });

  return (
    <div className={styles.stack}>
      <span className={styles.muted}>
        Daily and monthly limits on what one organization spends with an AI provider, in Haive Credits and tokens. Only
        HaiVE platform admins see these. Only Anthropic requests are checked as they start.
      </span>
      <div className={styles.grid}>
        <label className={styles.field}>
          Find an organization
          <input value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <label className={styles.field}>
          Organization
          <select value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
            <option value="">Choose…</option>
            {organizations.data?.items.map((o) => (
              <option key={o.organizationId} value={o.organizationId}>{o.name}</option>
            ))}
          </select>
        </label>
      </div>
      {organizations.isError && <p className={styles.warning}>{extractErrorMessage(organizations.error)}</p>}
      {/* Keyed so one organization's draft is never carried to another. */}
      {organizationId && <OrganizationBudgets key={organizationId} organizationId={organizationId} />}
    </div>
  );
}
