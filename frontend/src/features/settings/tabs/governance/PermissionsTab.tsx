import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button, Skeleton } from '@/components/ui';
import {
  agentGovernanceService as service,
  type GovernanceCatalog,
  type PermissionRule,
  type ResourceType,
  type SubjectType,
} from '@/services/agentGovernanceService';
import { extractErrorMessage } from '@/utils/errors';
import { CheckList, words } from './shared';
import styles from './Governance.module.css';

const SUBJECTS: { id: SubjectType; label: string }[] = [
  { id: 'organization', label: 'Organization (everyone)' },
  { id: 'role', label: 'Role' },
  { id: 'user', label: 'Person' },
  { id: 'agent', label: 'Agent or specialist' },
];
const RESOURCES: { id: ResourceType; label: string }[] = [
  { id: 'agents', label: 'Agents' },
  { id: 'capabilities', label: 'Capabilities' },
  { id: 'tools', label: 'Tools' },
  { id: 'integrations', label: 'Integrations' },
];

const named = (ids: string[]) => ids.map((id) => ({ id, name: words(id) }));

function optionsFor(resource: ResourceType, catalog: GovernanceCatalog) {
  if (resource === 'agents') return catalog.agents;
  if (resource === 'capabilities') return catalog.capabilities;
  if (resource === 'tools') return named(catalog.tools.map((t) => t.id));
  return named(catalog.integrations);
}

function subjectsFor(type: SubjectType, catalog: GovernanceCatalog) {
  if (type === 'organization') return [{ id: catalog.organizationId, name: 'This organization' }];
  if (type === 'role') return named(catalog.roles);
  return type === 'user' ? catalog.users : catalog.agents;
}

function RuleEditor({ rule, catalog, userKey }: { rule: PermissionRule; catalog: GovernanceCatalog; userKey: string }) {
  const [allow, setAllow] = useState(rule.allow);
  const [deny, setDeny] = useState(rule.deny);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (next: PermissionRule) => service.saveRule(next),
    onSuccess: () => {
      toast.success('Permissions saved. They apply from the next action.');
      void queryClient.invalidateQueries({ queryKey: ['agent-governance', userKey, 'rules'] });
    },
    onError: (error) => toast.error(extractErrorMessage(error)),
  });

  return (
    <div className={styles.stack}>
      {RESOURCES.map(({ id, label }) => {
        const limited = allow[id] !== undefined;
        return (
          <details key={id} className={styles.card} open={limited || !!deny[id]?.length}>
            <summary className={styles.title}>
              {label}
              {deny[id]?.length ? ` · ${deny[id]!.length} blocked` : ''}
              {limited ? ` · only ${allow[id]!.length} allowed` : ''}
            </summary>
            <CheckList
              legend={`Blocked ${label.toLowerCase()}`}
              options={optionsFor(id, catalog)}
              selected={deny[id] ?? []}
              onChange={(next) => setDeny((d) => ({ ...d, [id]: next }))}
            />
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={limited}
                onChange={(e) => setAllow((a) => ({ ...a, [id]: e.target.checked ? [] : undefined }))}
              />
              Allow only a chosen list of {label.toLowerCase()}
            </label>
            {limited && (
              <>
                <CheckList
                  legend={`Allowed ${label.toLowerCase()}`}
                  options={optionsFor(id, catalog)}
                  selected={allow[id]!}
                  onChange={(next) => setAllow((a) => ({ ...a, [id]: next }))}
                />
                {allow[id]!.length === 0 && <span className={styles.warning}>Nothing is chosen, so none are allowed.</span>}
              </>
            )}
          </details>
        );
      })}
      <div className={styles.row}>
        <Button loading={save.isPending} onClick={() => save.mutate({ ...rule, allow, deny })}>
          Save permissions
        </Button>
        <Button
          variant="outline"
          disabled={save.isPending}
          onClick={() => {
            setAllow({});
            setDeny({});
            save.mutate({ ...rule, allow: {}, deny: {} });
          }}
        >
          Remove all restrictions
        </Button>
      </div>
    </div>
  );
}

export function PermissionsTab({ catalog, userKey }: { catalog: GovernanceCatalog; userKey: string }) {
  const [type, setType] = useState<SubjectType>('organization');
  const [chosen, setChosen] = useState('');
  const rules = useQuery({ queryKey: ['agent-governance', userKey, 'rules'], queryFn: () => service.rules() });

  const subjects = subjectsFor(type, catalog);
  const subjectId = subjects.some((s) => s.id === chosen) ? chosen : (subjects[0]?.id ?? '');
  const saved = rules.data?.find((r) => r.subjectType === type && r.subjectId === subjectId);

  return (
    <div className={styles.stack}>
      <span className={styles.muted}>
        Rules only take access away. Something is allowed only if every rule that applies allows it: the organization’s,
        each of the person’s roles, the person’s, and the agent’s. They never add to what a person or agent can already
        do. Changes are recorded in the audit history.
      </span>
      <div className={styles.grid}>
        <label className={styles.field}>
          Rule for
          <select value={type} onChange={(e) => setType(e.target.value as SubjectType)}>
            {SUBJECTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {type !== 'organization' && (
          <label className={styles.field}>
            Which one
            <select value={subjectId} onChange={(e) => setChosen(e.target.value)}>
              {subjects.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {rules.isLoading && <Skeleton height={200} />}
      {rules.isError && <p className={styles.warning}>{extractErrorMessage(rules.error)}</p>}
      {rules.data && subjectId && (
        <RuleEditor
          // A fresh editor per subject, so one's unsaved choices never carry to another.
          key={`${type}:${subjectId}`}
          rule={{ subjectType: type, subjectId, allow: saved?.allow ?? {}, deny: saved?.deny ?? {} }}
          catalog={catalog}
          userKey={userKey}
        />
      )}
    </div>
  );
}
