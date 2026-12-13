import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiCpu, FiPlus, FiTrash2, FiEye, FiToggleRight } from 'react-icons/fi';
import { Badge, Button, IconButton, Input, Spinner, Switch } from '@/components/ui';
import { BRANDING_QUERY, brandingError, brandingService } from '@/services/brandingService';
import type { AiConfiguration, AiConfigurationState, AiTone } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote, Select, TextArea, formatWhen } from './shared';
import styles from './Branding.module.css';

const TONES: { value: AiTone; label: string }[] = [
  { value: 'professional', label: 'Professional' },
  { value: 'friendly', label: 'Friendly' },
  { value: 'concise', label: 'Concise' },
  { value: 'formal', label: 'Formal' },
  { value: 'consultative', label: 'Consultative' },
];

type Form = Omit<AiConfiguration, 'version' | 'updatedAt'>;

function toForm(c: AiConfiguration): Form {
  return {
    tone: c.tone,
    assistantName: c.assistantName ?? '',
    instructions: c.instructions,
    glossary: c.glossary.map((g) => ({ ...g })),
    useIndustryContext: c.useIndustryContext,
    defaultModelTier: c.defaultModelTier,
    disabledAgents: [...c.disabledAgents],
  };
}

const AI_CONFIG_QUERY = [BRANDING_QUERY, 'ai-config'];

export function AiConfigPanel({ canEdit }: { canEdit: boolean }) {
  const state = useQuery({ queryKey: AI_CONFIG_QUERY, queryFn: () => brandingService.aiConfiguration() });
  if (state.isLoading) return <Spinner />;
  if (state.isError || !state.data) {
    return <p className={styles.errorText}>{brandingError(state.error, 'The AI configuration couldn’t be loaded.')}</p>;
  }
  // Remount the editor whenever a newer saved version arrives.
  return <AiConfigEditor key={state.data.configuration.version} state={state.data} canEdit={canEdit} />;
}

function AiConfigEditor({ state, canEdit }: { state: AiConfigurationState; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Form>(() => toForm(state.configuration));
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const caps = state.capabilities;
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const dirty = JSON.stringify(form) !== JSON.stringify(toForm(state.configuration));
  const custom = caps.customAi && canEdit;

  const save = async () => {
    setSaving(true);
    try {
      const glossary = form.glossary.filter((g) => g.term.trim() && g.meaning.trim());
      const next = await brandingService.saveAiConfiguration({
        ...form,
        assistantName: form.assistantName?.trim() || undefined,
        glossary,
        expectedVersion: state.configuration.version,
      });
      queryClient.setQueryData(AI_CONFIG_QUERY, next);
      void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'onboarding'] });
      void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'audit'] });
      toast.success('AI configuration saved. New conversations use it within a minute.');
    } catch (err) {
      if ((err as { response?: { status?: number } })?.response?.status === 409) setStale(true);
      toast.error(brandingError(err, 'Could not save the AI configuration.'));
    } finally {
      setSaving(false);
    }
  };

  const toggleAgent = (slug: string) =>
    set({ disabledAgents: form.disabledAgents.includes(slug) ? form.disabledAgents.filter((s) => s !== slug) : [...form.disabledAgents, slug] });

  return (
    <div className={styles.split}>
      <div className={styles.stack}>
        {stale && (
          <p className={styles.planNote}>
            Someone else saved the AI configuration after you opened it.{' '}
            <Button size="sm" variant="secondary" onClick={() => void queryClient.invalidateQueries({ queryKey: AI_CONFIG_QUERY })}>
              Load their version
            </Button>
          </p>
        )}
        <SettingsSection
          icon={<FiCpu />}
          title="Personality and instructions"
          description="How your organization’s AI agents speak and what they should always know. It’s added to every agent’s instructions — it never replaces the platform’s safety rules."
        >
          {!caps.customAi && <PlanNote>Custom personality, instructions and glossary aren’t included in your plan. Agents use HaiVE’s defaults.</PlanNote>}
          <div className={styles.fieldGrid}>
            <Select<AiTone> label="Tone" value={form.tone} options={TONES} disabled={!custom} onChange={(tone) => set({ tone })} />
            <Input
              label="Assistant name"
              value={form.assistantName ?? ''}
              maxLength={40}
              disabled={!custom}
              placeholder="Optional"
              hint="What the assistant calls itself."
              onChange={(e) => set({ assistantName: e.target.value })}
            />
          </div>
          <TextArea
            label="Instructions for every agent"
            value={form.instructions}
            maxLength={4000}
            rows={7}
            disabled={!custom}
            placeholder="e.g. We sell to hospitals in Australia. Quote prices in AUD including GST. Never promise delivery dates — refer to the operations team."
            hint="Facts and preferences, not passwords or customer data."
            onChange={(instructions) => set({ instructions })}
          />
          <div className={styles.stack} style={{ gap: 'var(--space-2)' }}>
            <strong>Glossary</strong>
            <div className={styles.pairs}>
              {form.glossary.map((g, i) => (
                <div key={i} className={styles.pair}>
                  <input
                    className={styles.pairInput}
                    aria-label="Term"
                    placeholder="Term"
                    value={g.term}
                    maxLength={60}
                    disabled={!custom}
                    onChange={(e) => set({ glossary: form.glossary.map((x, j) => (j === i ? { ...x, term: e.target.value } : x)) })}
                  />
                  <input
                    className={styles.pairInput}
                    aria-label="Meaning"
                    placeholder="What it means"
                    value={g.meaning}
                    maxLength={240}
                    disabled={!custom}
                    onChange={(e) => set({ glossary: form.glossary.map((x, j) => (j === i ? { ...x, meaning: e.target.value } : x)) })}
                  />
                  <IconButton
                    icon={<FiTrash2 />}
                    label={`Remove ${g.term || 'term'}`}
                    disabled={!custom}
                    onClick={() => set({ glossary: form.glossary.filter((_, j) => j !== i) })}
                  />
                </div>
              ))}
            </div>
            <div>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<FiPlus />}
                disabled={!custom || form.glossary.length >= 50}
                onClick={() => set({ glossary: [...form.glossary, { term: '', meaning: '' }] })}
              >
                Add a term
              </Button>
            </div>
          </div>
          <Switch
            checked={form.useIndustryContext}
            disabled={!canEdit}
            onChange={(useIndustryContext) => set({ useIndustryContext })}
            label="Use the industry setup"
            description="Give agents your industry, its terminology and its review rules (from the Industry tab)."
          />
          <Select<'default' | 'fast' | 'standard'>
            label="Default AI model"
            value={form.defaultModelTier ?? 'default'}
            disabled={!caps.modelSelection || !canEdit}
            hint={caps.modelSelection ? 'Agents with their own model keep it. Only models the platform allows are offered.' : 'Choosing the model isn’t included in your plan.'}
            options={[
              { value: 'default', label: 'Platform default' },
              { value: 'standard', label: 'Standard — best quality' },
              { value: 'fast', label: 'Fast — quicker, lower cost' },
            ]}
            onChange={(v) => set({ defaultModelTier: v === 'default' ? null : v })}
          />
        </SettingsSection>

        <SettingsSection
          icon={<FiToggleRight />}
          title="Agent availability"
          description="Turn off an agent for everyone in your organization. Chats and workflows with it are refused until it’s turned back on."
        >
          {state.agents.length === 0 ? (
            <p className={styles.notice}>No AI agents yet.</p>
          ) : (
            <ul className={styles.list}>
              {state.agents.map((a) => (
                <li key={a.slug} className={styles.row}>
                  <div className={styles.rowMain}>
                    <span className={styles.rowTitle}>
                      {a.name}
                      {a.builtin && <Badge>Built-in</Badge>}
                      {a.status === 'draft' && <Badge variant="warning">Draft</Badge>}
                    </span>
                    <span className={styles.rowMeta}>{a.slug}</span>
                  </div>
                  <Switch ariaLabel={`${a.name} available`} checked={!form.disabledAgents.includes(a.slug)} disabled={!canEdit} onChange={() => toggleAgent(a.slug)} />
                </li>
              ))}
            </ul>
          )}
        </SettingsSection>

        <div className={styles.saveBarActions}>
          <span className={styles.rowMeta}>Version {state.configuration.version} · saved {formatWhen(state.configuration.updatedAt)}</span>
          <Button variant="secondary" disabled={!dirty || saving} onClick={() => setForm(toForm(state.configuration))}>
            Discard changes
          </Button>
          <Button loading={saving} disabled={!dirty || !canEdit} onClick={() => void save()}>
            Save AI configuration
          </Button>
        </div>
      </div>
      <aside className={styles.splitAside}>
        <SettingsSection
          icon={<FiEye />}
          title="What the AI receives"
          description={dirty ? 'Save to update this preview.' : 'Exactly what is added to every agent’s instructions, after the platform’s own rules.'}
        >
          {state.preview ? <pre className={styles.promptPreview}>{state.preview}</pre> : <p className={styles.notice}>Nothing is added yet — agents use their own instructions.</p>}
        </SettingsSection>
      </aside>
    </div>
  );
}
