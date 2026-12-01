import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button, Switch } from '@/components/ui';
import { SettingsSection } from '@/features/settings/components/SettingsSection';
import {
  agentGovernanceService as service,
  type ApprovalRule,
  type GovernanceCatalog,
  type GovernancePolicy,
} from '@/services/agentGovernanceService';
import { extractErrorMessage } from '@/utils/errors';
import { CheckList, words } from './shared';
import styles from './Governance.module.css';

const AUTONOMY = [
  { id: 'standard', label: 'Standard: delegation and workflows as configured' },
  { id: 'supervised', label: 'Supervised: every workflow plan waits for its owner' },
  { id: 'assist', label: 'Assist: dynamic delegation only, no workflows' },
  { id: 'disabled', label: 'Disabled: no dynamic delegation and no workflows (chat still works)' },
] as const;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name, index) => ({ id: String(index + 1), name }));

const optionalNumber = (text: string) => (text.trim() === '' ? null : Number(text));

export function PolicyTab({ policy, catalog, userKey }: { policy: GovernancePolicy; catalog: GovernanceCatalog; userKey: string }) {
  const [draft, setDraft] = useState(policy);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: () => service.savePolicy(draft),
    onSuccess: (saved) => {
      setDraft(saved);
      queryClient.setQueryData(['agent-governance', userKey, 'policy'], saved);
      void queryClient.invalidateQueries({ queryKey: ['agent-governance', userKey, 'status'] });
      toast.success('Policy saved');
    },
    onError: (error) => toast.error(extractErrorMessage(error)),
  });

  const set = <K extends keyof GovernancePolicy>(key: K, value: GovernancePolicy[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const hours = draft.businessHours;
  const setHours = (change: Partial<GovernancePolicy['businessHours']>) => set('businessHours', { ...hours, ...change });
  const setRule = (index: number, change: Partial<ApprovalRule>) =>
    set('approvalRules', draft.approvalRules.map((rule, i) => (i === index ? { ...rule, ...change } : rule)));

  const number = (label: string, key: 'maxDelegationDepth' | 'maxExecutionSeconds' | 'maxWorkflowCredits', hint: string) => (
    <label className={styles.field}>
      {label}
      <input type="number" min={0} value={draft[key] ?? ''} placeholder="No extra limit" onChange={(e) => set(key, optionalNumber(e.target.value))} />
      <span className={styles.muted}>{hint}</span>
    </label>
  );

  return (
    <form
      className={styles.stack}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <SettingsSection title="Governance" description="With this off, agents work as they did before governance.">
        <div className={styles.stack}>
          <Switch
            label="Enforce governance for this organization"
            description="Permissions, approvals, budgets and the policy below apply only while this is on."
            checked={draft.enabled}
            onChange={(enabled) => set('enabled', enabled)}
          />
          <label className={styles.field}>
            Autonomy level
            <select value={draft.autonomyLevel} onChange={(e) => set('autonomyLevel', e.target.value as GovernancePolicy['autonomyLevel'])}>
              {AUTONOMY.map((level) => (
                <option key={level.id} value={level.id}>
                  {level.label}
                </option>
              ))}
            </select>
            <span className={styles.muted}>No level removes an approval that is already required.</span>
          </label>
          <span className={styles.muted}>
            To allow or block agents, capabilities, tools or integrations for everyone, use Permissions → Organization.
          </span>
        </div>
      </SettingsSection>

      <SettingsSection title="Limits" description="These can only tighten the platform’s own limits.">
        <div className={styles.grid}>
          {number('Maximum delegation depth', 'maxDelegationDepth', '0 to 5')}
          {number('Maximum run time (seconds)', 'maxExecutionSeconds', '10 to 600')}
          {number('Maximum credits per workflow', 'maxWorkflowCredits', 'A hard limit on each workflow')}
          <label className={styles.field}>
            Keep audit records (days)
            <input type="number" min={90} max={2555} value={draft.auditRetentionDays} onChange={(e) => set('auditRetentionDays', Number(e.target.value))} />
          </label>
          <label className={styles.field}>
            Time zone for daily and monthly budgets
            <input value={draft.budgetTimezone} onChange={(e) => set('budgetTimezone', e.target.value)} />
          </label>
        </div>
      </SettingsSection>

      <SettingsSection title="Approval rules" description="A matching action needs a manager or admin as well as any approval it already needs.">
        <div className={styles.stack}>
          {draft.approvalRules.map((rule, index) => (
            <div key={rule.id} className={styles.card}>
              <div className={styles.grid}>
                <label className={styles.field}>
                  Kind of action
                  <select value={rule.category} onChange={(e) => setRule(index, { category: e.target.value })}>
                    <option value="any">Any external write</option>
                    {catalog.approvalCategories.map((category) => (
                      <option key={category} value={category}>
                        {category === 'communication' ? 'Email and messages' : words(category)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  Only this tool
                  <select value={rule.tool ?? ''} onChange={(e) => setRule(index, { tool: e.target.value })}>
                    <option value="">Any tool</option>
                    {catalog.tools.map((tool) => (
                      <option key={tool.id} value={tool.id}>
                        {words(tool.id)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  Approver
                  <select value={rule.approverLevel} onChange={(e) => setRule(index, { approverLevel: e.target.value as ApprovalRule['approverLevel'] })}>
                    <option value="manager">Manager or admin</option>
                    <option value="admin">Admin only</option>
                  </select>
                </label>
                <label className={styles.field}>
                  Request expires after (hours)
                  <input type="number" min={1} max={336} value={rule.expiresInHours} onChange={(e) => setRule(index, { expiresInHours: Number(e.target.value) })} />
                </label>
              </div>
              <div className={`${styles.row} ${styles.between}`}>
                <label className={styles.check}>
                  <input type="checkbox" checked={rule.allowSelfApproval} onChange={(e) => setRule(index, { allowSelfApproval: e.target.checked })} />
                  Approvers may approve their own requests
                </label>
                <Button type="button" size="sm" variant="ghost" onClick={() => set('approvalRules', draft.approvalRules.filter((_, i) => i !== index))}>
                  Remove rule
                </Button>
              </div>
            </div>
          ))}
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                set('approvalRules', [
                  ...draft.approvalRules,
                  { id: `rule-${Date.now()}`, category: 'communication', tool: '', approverLevel: 'manager', expiresInHours: 72, allowSelfApproval: false },
                ])
              }
            >
              Add approval rule
            </Button>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="Business hours" description="Checked when the agent acts, not when it plans.">
        <div className={styles.stack}>
          <Switch label="Restrict to business hours" checked={hours.enabled} onChange={(enabled) => setHours({ enabled })} />
          {hours.enabled && (
            <>
              <div className={styles.grid}>
                <label className={styles.field}>
                  Applies to
                  <select value={hours.scope} onChange={(e) => setHours({ scope: e.target.value as 'writes' | 'all' })}>
                    <option value="writes">External writes only</option>
                    <option value="all">All agent use</option>
                  </select>
                </label>
                <label className={styles.field}>
                  Time zone
                  <input value={hours.timezone} onChange={(e) => setHours({ timezone: e.target.value })} />
                </label>
                <label className={styles.field}>
                  From
                  <input type="time" value={hours.start} onChange={(e) => setHours({ start: e.target.value })} />
                </label>
                <label className={styles.field}>
                  To
                  <input type="time" value={hours.end} onChange={(e) => setHours({ end: e.target.value })} />
                </label>
              </div>
              <CheckList legend="Days" options={DAYS} selected={hours.days.map(String)} onChange={(days) => setHours({ days: days.map(Number).sort() })} />
            </>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title="Data access" description="Only the roles and people chosen here can have agents reach that kind of data.">
        <div className={styles.stack}>
          {catalog.dataCategories.map((category) => {
            const rule = draft.dataAccessRules.find((r) => r.category === category);
            const replace = (next: GovernancePolicy['dataAccessRules']) => set('dataAccessRules', next);
            return (
              <div key={category} className={styles.card}>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={!!rule}
                    onChange={(e) =>
                      replace(
                        e.target.checked
                          ? [...draft.dataAccessRules, { category, allowedRoles: ['owner', 'admin'], allowedUserIds: [] }]
                          : draft.dataAccessRules.filter((r) => r.category !== category),
                      )
                    }
                  />
                  Restrict {words(category)} data
                </label>
                {rule && (
                  <>
                    <CheckList
                      legend="Roles allowed"
                      options={catalog.roles.map((id) => ({ id, name: words(id) }))}
                      selected={rule.allowedRoles}
                      onChange={(allowedRoles) => replace(draft.dataAccessRules.map((r) => (r === rule ? { ...r, allowedRoles } : r)))}
                    />
                    <CheckList
                      legend="People also allowed"
                      options={catalog.users}
                      selected={rule.allowedUserIds}
                      onChange={(allowedUserIds) => replace(draft.dataAccessRules.map((r) => (r === rule ? { ...r, allowedUserIds } : r)))}
                    />
                  </>
                )}
              </div>
            );
          })}
        </div>
      </SettingsSection>

      <div>
        <Button type="submit" loading={save.isPending}>
          Save policy
        </Button>
      </div>
    </form>
  );
}
