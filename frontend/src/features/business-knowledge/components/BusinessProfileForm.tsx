import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { FiBookOpen, FiCheck, FiMapPin, FiMessageCircle, FiPackage, FiRotateCcw } from 'react-icons/fi';
import toast from 'react-hot-toast';
import { Button, Input, SectionCard, Skeleton, StringListEditor } from '@/components/ui';
import { extractErrorMessage } from '@/utils/errors';
import { businessProfileService, type BusinessProfile, type UpsertBusinessProfilePayload } from '@/services/businessProfileService';
import styles from '../business-knowledge.module.css';

function TextAreaField({
  label,
  value,
  disabled,
  placeholder,
  onChange,
}: {
  label: string;
  value?: string;
  disabled?: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <label>
      <span className={styles.fieldLabel}>{label}</span>
      <textarea
        className={styles.textarea}
        value={value ?? ''}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

// Circular progress ring for profile completeness.
function CompletenessRing({ pct }: { pct: number }) {
  const r = 22;
  const c = 2 * Math.PI * r;
  return (
    <svg className={styles.ring} viewBox="0 0 56 56" aria-hidden>
      <circle cx="28" cy="28" r={r} className={styles.ringTrack} />
      <motion.circle
        cx="28"
        cy="28"
        r={r}
        className={styles.ringFill}
        strokeDasharray={c}
        initial={{ strokeDashoffset: c }}
        animate={{ strokeDashoffset: c * (1 - pct / 100) }}
        transition={{ duration: 1, ease: [0.16, 1, 0.3, 1] }}
      />
    </svg>
  );
}

function completenessMessage(pct: number): string {
  if (pct >= 90) return 'Excellent — the AI has a complete picture of your business.';
  if (pct >= 60) return "Good start. A few more details will make the AI's answers noticeably sharper.";
  return 'The more you fill in, the more accurately the AI can talk about your business.';
}

export function BusinessProfileForm({
  profile,
  isLoading,
  canEdit,
  onSaved,
}: {
  profile: BusinessProfile | undefined;
  isLoading: boolean;
  canEdit: boolean;
  onSaved: (profile: BusinessProfile) => void;
}) {
  const [draft, setDraft] = useState<BusinessProfile | null>(null);
  const [saving, setSaving] = useState(false);

  const working = draft ?? profile;

  const set = <K extends keyof BusinessProfile>(key: K, value: BusinessProfile[K]) => {
    if (!working) return;
    setDraft({ ...working, [key]: value });
  };

  const handleSave = async () => {
    if (!working) return;
    setSaving(true);
    try {
      const payload: UpsertBusinessProfilePayload = {
        businessName: working.businessName,
        description: working.description,
        industry: working.industry,
        website: working.website,
        branches: working.branches,
        address: working.address,
        contactEmail: working.contactEmail,
        contactPhone: working.contactPhone,
        operatingHours: working.operatingHours,
        communicationTone: working.communicationTone,
        aiInstructions: working.aiInstructions,
        products: working.products,
        services: working.services,
        brands: working.brands,
        pricingPolicies: working.pricingPolicies,
        salesProcess: working.salesProcess,
        customerJourney: working.customerJourney,
        targetAudience: working.targetAudience,
        vision: working.vision,
        mission: working.mission,
        values: working.values,
        faqs: working.faqs,
        termsAndConditions: working.termsAndConditions,
        warrantyPolicy: working.warrantyPolicy,
        refundPolicy: working.refundPolicy,
        shippingPolicy: working.shippingPolicy,
        businessRules: working.businessRules,
        standardOperatingProcedures: working.standardOperatingProcedures,
        salesGuidelines: working.salesGuidelines,
        marketingGuidelines: working.marketingGuidelines,
        internalPolicies: working.internalPolicies,
      };
      const saved = await businessProfileService.upsert(payload);
      setDraft(null);
      onSaved(saved);
      toast.success('Business profile saved — the AI can use this right away');
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  if (isLoading || !working) {
    return (
      <div className={styles.tabContent}>
        <Skeleton height={100} />
        <Skeleton height={220} />
      </div>
    );
  }

  const dirty = draft !== null;

  return (
    <div className={styles.tabContent}>
      <div className={styles.completenessCard}>
        <div className={styles.ringWrap}>
          <CompletenessRing pct={working.completenessPct} />
          <span className={styles.ringValue}>{working.completenessPct}%</span>
        </div>
        <div className={styles.completenessText}>
          <span className={styles.completenessTitle}>Profile completeness</span>
          <span className={styles.completenessHint}>{completenessMessage(working.completenessPct)}</span>
        </div>
      </div>

      <SectionCard title="Identity" icon={FiBookOpen}>
        <div className={styles.formGrid}>
          <div className={styles.twoColumn}>
            <Input label="Business Name" value={working.businessName ?? ''} disabled={!canEdit} onChange={(e) => set('businessName', e.target.value)} />
            <Input label="Industry" value={working.industry ?? ''} disabled={!canEdit} onChange={(e) => set('industry', e.target.value)} />
          </div>
          <Input label="Website" value={working.website ?? ''} disabled={!canEdit} onChange={(e) => set('website', e.target.value)} />
          <TextAreaField
            label="Description"
            value={working.description}
            disabled={!canEdit}
            placeholder="What does your business do, and who for? A few sentences is plenty."
            onChange={(v) => set('description', v)}
          />
          <StringListEditor label="Branches / Locations" items={working.branches} onChange={(v) => set('branches', v)} addLabel="Add branch" />
        </div>
      </SectionCard>

      <SectionCard title="Products, services & customers" icon={FiPackage}>
        <div className={styles.formGrid}>
          <StringListEditor label="Products" items={working.products} onChange={(v) => set('products', v)} addLabel="Add product" />
          <StringListEditor label="Services" items={working.services} onChange={(v) => set('services', v)} addLabel="Add service" />
          <TextAreaField
            label="Target customers"
            value={working.targetAudience}
            disabled={!canEdit}
            placeholder="Who buys from you, and what they care about."
            onChange={(v) => set('targetAudience', v)}
          />
        </div>
      </SectionCard>

      <SectionCard title="Contact, locations & hours" icon={FiMapPin}>
        <div className={styles.formGrid}>
          <Input label="Business address" value={working.address ?? ''} disabled={!canEdit} maxLength={500} onChange={(e) => set('address', e.target.value)} />
          <div className={styles.twoColumn}>
            <Input label="Contact email" type="email" value={working.contactEmail ?? ''} disabled={!canEdit} maxLength={200} onChange={(e) => set('contactEmail', e.target.value)} />
            <Input label="Contact phone" value={working.contactPhone ?? ''} disabled={!canEdit} maxLength={100} onChange={(e) => set('contactPhone', e.target.value)} />
          </div>
          <TextAreaField
            label="Operating hours"
            value={working.operatingHours}
            disabled={!canEdit}
            placeholder="Mon–Fri 8am–5pm, Sat 9am–12pm, closed public holidays"
            onChange={(v) => set('operatingHours', v)}
          />
        </div>
      </SectionCard>

      <SectionCard title="How the AI represents you" icon={FiMessageCircle}>
        <div className={styles.formGrid}>
          <TextAreaField
            label="Brand tone & personality"
            value={working.communicationTone}
            disabled={!canEdit}
            placeholder="e.g. Friendly and plain-spoken, Australian English, no jargon, never pushy."
            onChange={(v) => set('communicationTone', v)}
          />
          <TextAreaField
            label="Business-specific instructions"
            value={working.aiInstructions}
            disabled={!canEdit}
            placeholder="e.g. Always offer a free site inspection for jobs over $5,000. Never quote installation times without checking the schedule."
            onChange={(v) => set('aiInstructions', v)}
          />
          <p className={styles.explainer}>
            Privacy Policy and Terms & Conditions now have their own tabs, with links, text, files and version history.
          </p>
        </div>
      </SectionCard>

      {/* Only appears once something has actually changed, and stays pinned
          to the bottom of the page so saving never means scrolling back. */}
      <AnimatePresence>
        {canEdit && dirty && (
          <motion.div
            className={styles.saveBar}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
          >
            <span className={styles.saveBarText}>
              <span className={styles.saveBarDot} />
              You have unsaved changes
            </span>
            <div className={styles.saveBarActions}>
              <Button type="button" variant="ghost" size="sm" leftIcon={<FiRotateCcw />} disabled={saving} onClick={() => setDraft(null)}>
                Discard
              </Button>
              <Button type="button" size="sm" leftIcon={<FiCheck />} loading={saving} disabled={saving} onClick={() => void handleSave()}>
                {saving ? 'Saving…' : 'Save profile'}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
