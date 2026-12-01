import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Badge, Button, EmptyState, Skeleton, Switch } from '@/components/ui';
import {
  agentGovernanceService as service,
  type BudgetInput,
  type BudgetScope,
  type BudgetUsage,
  type GovernanceCatalog,
} from '@/services/agentGovernanceService';
import { extractErrorMessage } from '@/utils/errors';
import { words } from './shared';
import styles from './Governance.module.css';

const EMPTY: BudgetInput = {
  scope: 'organization', scopeId: '', period: 'monthly', limitCredits: null, limitTokens: null,
  alertThresholdPct: 80, hardLimit: true, enabled: true,
};
const optionalNumber = (text: string) => (text.trim() === '' ? null : Number(text));
const amount = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });

const inputOf = (b: BudgetUsage): BudgetInput => ({
  scope: b.scope, scopeId: b.scopeId, period: b.period, limitCredits: b.limitCredits, limitTokens: b.limitTokens,
  alertThresholdPct: b.alertThresholdPct, hardLimit: b.hardLimit, enabled: b.enabled,
});

export function BudgetsTab({ catalog, userKey }: { catalog: GovernanceCatalog; userKey: string }) {
  const [draft, setDraft] = useState(EMPTY);
  const queryClient = useQueryClient();
  const queryKey = ['agent-governance', userKey, 'budgets'];
  const usage = useQuery({ queryKey, queryFn: () => service.budgetUsage(), refetchInterval: 30_000 });
  const change = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey }),
    onError: (error) => toast.error(extractErrorMessage(error)),
  });

  const nameOf = (scope: string, id: string) => {
    if (scope === 'organization') return 'Whole organization';
    if (scope === 'workflow') return id === '*' ? 'Each workflow' : `Workflow ${id.slice(0, 11)}`;
    const list = scope === 'user' ? catalog.users : catalog.agents;
    return list.find((item) => item.id === id)?.name ?? id;
  };
  const targets = draft.scope === 'user' ? catalog.users : catalog.agents.filter((a) => !a.id.startsWith('specialist:'));
  const needsTarget = draft.scope === 'user' || draft.scope === 'agent';

  return (
    <div className={styles.stack}>
      <span className={styles.muted}>
        Limits are in Haive Credits and tokens. A hard limit lets a request start only when its whole credit hold fits, so
        it needs room for one hold. A single chat reply that costs more than its hold can pass the limit by the
        difference. Token limits are checked when a request starts.
      </span>

      <form
        className={styles.card}
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate(() => service.createBudget(draft), {
            onSuccess: () => {
              setDraft(EMPTY);
              void queryClient.invalidateQueries({ queryKey });
            },
          });
        }}
      >
        <span className={styles.title}>Add a budget</span>
        <div className={styles.grid}>
          <label className={styles.field}>
            Budget for
            <select
              value={draft.scope}
              onChange={(e) => {
                const scope = e.target.value as BudgetScope;
                setDraft((d) => ({ ...d, scope, scopeId: '', period: scope === 'workflow' ? 'total' : 'monthly' }));
              }}
            >
              <option value="organization">The organization</option>
              <option value="user">A person</option>
              <option value="agent">An agent</option>
              <option value="workflow">Each workflow</option>
            </select>
          </label>
          {needsTarget && (
            <label className={styles.field}>
              Which one
              <select required value={draft.scopeId} onChange={(e) => setDraft((d) => ({ ...d, scopeId: e.target.value }))}>
                <option value="">Choose…</option>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className={styles.field}>
            Period
            <select
              value={draft.period}
              disabled={draft.scope === 'workflow'}
              onChange={(e) => setDraft((d) => ({ ...d, period: e.target.value as BudgetInput['period'] }))}
            >
              {draft.scope === 'workflow' ? <option value="total">Total</option> : null}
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

      {usage.isLoading && <Skeleton height={120} />}
      {usage.isError && <p className={styles.warning}>{extractErrorMessage(usage.error)}</p>}
      {usage.data?.length === 0 && <EmptyState compact title="No budgets yet" />}
      {usage.data?.map((budget) => (
        <div key={budget.id} className={styles.card}>
          <div className={`${styles.row} ${styles.between}`}>
            <span className={styles.title}>
              {nameOf(budget.scope, budget.scopeId ?? '')} · {words(budget.period)}
            </span>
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
          {budget.periods.length === 0 && <span className={styles.muted}>Nothing used in this period.</span>}
          {budget.periods.map((period) => (
            <div key={`${period.scopeId}:${period.periodKey}`} className={styles.field}>
              <span>
                {budget.scope === 'workflow' ? `${nameOf('workflow', period.scopeId)}: ` : `${period.periodKey}: `}
                {amount(period.spentCredits)} credits spent, {amount(period.reservedCredits)} reserved, {amount(period.spentTokens)} tokens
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
            <Button
              size="sm"
              variant="outline"
              disabled={change.isPending}
              onClick={() => change.mutate(() => service.updateBudget(budget.id, { ...inputOf(budget), enabled: !budget.enabled }))}
            >
              {budget.enabled ? 'Turn off' : 'Turn on'}
            </Button>
            <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => change.mutate(() => service.removeBudget(budget.id))}>
              Delete
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
