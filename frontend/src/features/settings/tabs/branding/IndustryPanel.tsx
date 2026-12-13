import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { FiBriefcase, FiShield, FiSliders, FiBookOpen } from 'react-icons/fi';
import { Badge, Button, Spinner, Switch } from '@/components/ui';
import { BRANDING_QUERY, brandingError, brandingService } from '@/services/brandingService';
import type { IndustryConfiguration, IndustryTemplate } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { formatWhen } from './shared';
import styles from './Branding.module.css';

const TERMS: { key: string; label: string }[] = [
  { key: 'customer', label: 'Customer' },
  { key: 'customers', label: 'Customers' },
  { key: 'deal', label: 'Deal' },
  { key: 'deals', label: 'Deals' },
  { key: 'lead', label: 'Lead' },
  { key: 'leads', label: 'Leads' },
  { key: 'product', label: 'Product' },
  { key: 'products', label: 'Products' },
  { key: 'employee', label: 'Employee' },
  { key: 'employees', label: 'Employees' },
];

type Editable = Omit<IndustryConfiguration, 'appliedAgentRoles' | 'updatedAt'>;

function editable(c: IndustryConfiguration): Editable {
  return {
    industryId: c.industryId,
    enabledWorkflows: [...c.enabledWorkflows],
    enabledAgents: [...c.enabledAgents],
    terminology: { ...c.terminology },
    kpis: [...c.kpis],
    reportingTemplates: [...c.reportingTemplates],
    humanReviewRequired: c.humanReviewRequired,
  };
}

const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

// Industry templates are starting points: applying one copies its workflows,
// agents, terms, KPIs and reports into the organization's own configuration,
// which can then be changed freely. Nothing here limits the rest of the app.
export function IndustryPanel({ canEdit, canManage }: { canEdit: boolean; canManage: boolean }) {
  const queryClient = useQueryClient();
  const catalog = useQuery({ queryKey: [BRANDING_QUERY, 'industries'], queryFn: () => brandingService.industries(), staleTime: 10 * 60_000 });
  const current = useQuery({ queryKey: [BRANDING_QUERY, 'industry-config'], queryFn: () => brandingService.industryConfiguration() });
  const [selected, setSelected] = useState<string | null>(null);
  const [createAgents, setCreateAgents] = useState(true);
  const [applying, setApplying] = useState(false);

  const activeId = current.data?.configuration?.industryId ?? null;
  const shownId = selected ?? activeId;
  const detail = useQuery({
    queryKey: [BRANDING_QUERY, 'industry', shownId],
    queryFn: () => brandingService.industry(shownId!),
    enabled: !!shownId && shownId !== activeId,
    staleTime: 10 * 60_000,
  });
  const template: IndustryTemplate | null | undefined = shownId === activeId ? current.data?.template : detail.data;

  const apply = async () => {
    if (!shownId) return;
    setApplying(true);
    try {
      const result = await brandingService.applyIndustry(shownId, createAgents);
      queryClient.setQueryData([BRANDING_QUERY, 'industry-config'], { configuration: result.configuration, template: result.template });
      void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY] });
      setSelected(null);
      const notes = [
        result.createdAgents.length ? `${result.createdAgents.length} AI role${result.createdAgents.length === 1 ? '' : 's'} added to AI Roles as drafts` : null,
        result.planReviewEnabled ? 'plan review turned on for AI workflows' : null,
      ].filter(Boolean);
      toast.success(`${result.template.name} applied${notes.length ? ` — ${notes.join(', ')}` : ''}.`);
    } catch (err) {
      toast.error(brandingError(err, 'Could not apply the template.'));
    } finally {
      setApplying(false);
    }
  };

  if (catalog.isLoading || current.isLoading) return <Spinner />;
  if (catalog.isError || current.isError) {
    return <p className={styles.errorText}>{brandingError(catalog.error ?? current.error, 'The industry setup couldn’t be loaded.')}</p>;
  }

  return (
    <div className={styles.stack}>
      <SettingsSection
        icon={<FiBriefcase />}
        title="Industry"
        description="Start from a template made for your industry: its workflows, AI agents, terminology, KPIs and reports. Everything stays editable."
      >
        <div className={styles.industries} role="list">
          {(catalog.data ?? []).map((t) => (
            <button
              key={t.id}
              type="button"
              role="listitem"
              className={clsx(styles.industry, shownId === t.id && styles.industryActive)}
              aria-pressed={shownId === t.id}
              onClick={() => setSelected(t.id === activeId ? null : t.id)}
            >
              <span className={styles.industryName}>
                {t.name}
                {t.id === activeId && <Badge variant="success">Current</Badge>}
                {t.regulated && <Badge variant="warning">Regulated</Badge>}
              </span>
              <span className={styles.industryText}>{t.description}</span>
              <span className={styles.industryText}>
                {t.agentCount ?? 0} agents · {t.workflowCount ?? 0} workflows
              </span>
            </button>
          ))}
        </div>
      </SettingsSection>

      {shownId && !template && detail.isLoading && <Spinner />}
      {template && (
        <TemplateDetail
          key={`${template.id}-${current.data?.configuration?.updatedAt ?? ''}`}
          template={template}
          configuration={template.id === activeId ? (current.data?.configuration ?? null) : null}
          canEdit={canEdit}
          onSaved={(data) => {
            queryClient.setQueryData([BRANDING_QUERY, 'industry-config'], data);
            void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'onboarding'] });
            void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'audit'] });
          }}
          applyBar={
            template.id !== activeId ? (
              <div className={styles.stack}>
                {activeId && (
                  <p className={styles.notice}>
                    Applying replaces your current industry setup ({current.data?.template?.name ?? activeId}). AI roles it created before are kept.
                  </p>
                )}
                <Switch
                  checked={createAgents}
                  onChange={setCreateAgents}
                  label={`Also add its ${template.agents.length} AI agents to AI Roles as drafts`}
                  description="Review and publish them there before anyone uses them."
                />
                <div className={styles.saveBarActions}>
                  <Button
                    loading={applying}
                    disabled={!canManage}
                    title={!canManage ? 'Applying a template needs the Branding “manage” permission.' : undefined}
                    onClick={() => void apply()}
                  >
                    Apply {template.name}
                  </Button>
                </div>
              </div>
            ) : null
          }
        />
      )}
    </div>
  );
}

function TemplateDetail({
  template,
  configuration,
  canEdit,
  onSaved,
  applyBar,
}: {
  template: IndustryTemplate;
  configuration: IndustryConfiguration | null;
  canEdit: boolean;
  onSaved: (data: { configuration: IndustryConfiguration; template: IndustryTemplate }) => void;
  applyBar: ReactNode;
}) {
  const [form, setForm] = useState<Editable | null>(configuration ? editable(configuration) : null);
  const [saving, setSaving] = useState(false);

  const dirty = !!form && !!configuration && JSON.stringify(form) !== JSON.stringify(editable(configuration));
  const save = async () => {
    if (!form) return;
    setSaving(true);
    try {
      onSaved(await brandingService.saveIndustryConfiguration(form));
      toast.success('Industry setup saved.');
    } catch (err) {
      toast.error(brandingError(err, 'Could not save the industry setup.'));
    } finally {
      setSaving(false);
    }
  };

  const editing = !!form;
  const readOnly = !editing || !canEdit;

  return (
    <>
      {template.complianceNotice && (
        <SettingsSection icon={<FiShield />} title="Privacy and human review" description={template.complianceNotice}>
          <p className={styles.notice}>
            These are product controls, not a certification. Using this template does not make your deployment compliant with any regulation; confirm your own obligations with
            your legal and security teams.
          </p>
        </SettingsSection>
      )}

      <SettingsSection
        icon={<FiSliders />}
        title={editing ? `Your ${template.name} setup` : template.name}
        description={
          editing
            ? `Choose what your organization uses. Last changed ${formatWhen(configuration?.updatedAt)}.`
            : 'What this template sets up. Apply it to make it your starting point.'
        }
        footer={
          editing ? (
            <div className={styles.saveBarActions}>
              <Button variant="secondary" disabled={!dirty || saving} onClick={() => configuration && setForm(editable(configuration))}>
                Reset
              </Button>
              <Button loading={saving} disabled={!dirty || !canEdit} onClick={() => void save()}>
                Save industry setup
              </Button>
            </div>
          ) : (
            applyBar
          )
        }
      >
        <Group title="Workflows">
          {template.workflows.map((w) => (
            <CheckItem
              key={w.id}
              checked={editing ? form.enabledWorkflows.includes(w.id) : true}
              disabled={readOnly}
              title={w.name}
              text={`${w.description}${w.requiresHumanReview ? ' A person approves before anything is sent.' : ''}`}
              onChange={() => form && setForm({ ...form, enabledWorkflows: toggle(form.enabledWorkflows, w.id) })}
            />
          ))}
        </Group>
        <Group title="AI agents">
          {template.agents.map((a) => (
            <CheckItem
              key={a.id}
              checked={editing ? form.enabledAgents.includes(a.id) : true}
              disabled={readOnly}
              title={a.name}
              text={a.description}
              onChange={() => form && setForm({ ...form, enabledAgents: toggle(form.enabledAgents, a.id) })}
            />
          ))}
        </Group>
        <Group title="KPIs">
          {template.kpis.map((k) => (
            <CheckItem
              key={k.id}
              checked={editing ? form.kpis.includes(k.id) : true}
              disabled={readOnly}
              title={k.label}
              text={k.description}
              onChange={() => form && setForm({ ...form, kpis: toggle(form.kpis, k.id) })}
            />
          ))}
        </Group>
        <Group title="Reports">
          {template.reportingTemplates.map((r) => (
            <CheckItem
              key={r.id}
              checked={editing ? form.reportingTemplates.includes(r.id) : true}
              disabled={readOnly}
              title={r.name}
              text={r.description}
              onChange={() => form && setForm({ ...form, reportingTemplates: toggle(form.reportingTemplates, r.id) })}
            />
          ))}
        </Group>

        <div className={styles.stack}>
          <strong>Terminology</strong>
          <p className={styles.notice}>The words your AI agents use. Leave a box empty to keep the template’s word.</p>
          <div className={styles.pairs}>
            {TERMS.map((t) => (
              <label key={t.key} className={styles.pair}>
                <span className={styles.navName}>{t.label}</span>
                <input
                  className={styles.pairInput}
                  value={editing ? (form.terminology[t.key] ?? '') : ''}
                  placeholder={template.terminology[t.key] ?? t.label}
                  maxLength={40}
                  disabled={readOnly}
                  onChange={(e) => form && setForm({ ...form, terminology: { ...form.terminology, [t.key]: e.target.value } })}
                />
                <span />
              </label>
            ))}
          </div>
        </div>

        <Switch
          checked={editing ? form.humanReviewRequired : template.humanReviewRequired}
          disabled={readOnly || template.humanReviewRequired}
          onChange={(v) => form && setForm({ ...form, humanReviewRequired: v })}
          label="A person reviews AI plans before they run"
          description={
            template.humanReviewRequired ? 'Always on for this industry: it can be added, never removed.' : 'Recommended where AI actions reach customers or money.'
          }
        />
      </SettingsSection>

      {(template.dataSources.length > 0 || template.onboardingTips.length > 0) && (
        <SettingsSection icon={<FiBookOpen />} title="Getting started" description="Suggestions from the template: the integrations that usually matter, and first steps.">
          {template.dataSources.length > 0 && (
            <p className={styles.notice}>Connect under Settings → Integrations: {template.dataSources.map((d) => d.replace(/_/g, ' ')).join(', ')}.</p>
          )}
          {template.onboardingTips.length > 0 && (
            <ul className={styles.list}>
              {template.onboardingTips.map((tip) => (
                <li key={tip} className={styles.row}>
                  <span className={styles.rowMeta}>{tip}</span>
                </li>
              ))}
            </ul>
          )}
        </SettingsSection>
      )}
    </>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.stack} style={{ gap: 'var(--space-2)' }}>
      <strong>{title}</strong>
      <div className={styles.checkGrid}>{children}</div>
    </div>
  );
}

function CheckItem({ checked, disabled, title, text, onChange }: { checked: boolean; disabled: boolean; title: string; text: string; onChange: () => void }) {
  return (
    <label className={styles.checkItem} aria-disabled={disabled}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} />
      <span className={styles.checkItemText}>
        <strong>{title}</strong>
        <span>{text}</span>
      </span>
    </label>
  );
}
