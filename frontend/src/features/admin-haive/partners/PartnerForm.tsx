import { useState } from 'react';
import { Button, Input } from '@/components/ui';
import type { Partner, PartnerBrandingModel, PartnerInput, PartnerType } from '@/services/partnerAdminService';
import { BRANDING_MODEL_LABEL, PARTNER_TYPE_LABEL } from './partnerShared';
import styles from './partners.module.css';

// Profile fields shared by "create partner" and the detail page's "Profile" tab.
export function PartnerForm({
  initial,
  canEdit,
  saving,
  submitLabel,
  allowStatus,
  onSubmit,
}: {
  initial?: Partner;
  canEdit: boolean;
  saving: boolean;
  submitLabel: string;
  /** Only on create: start as Pending or already Active. */
  allowStatus?: boolean;
  onSubmit: (input: PartnerInput) => void;
}) {
  const [v, setV] = useState<PartnerInput>({
    companyName: initial?.companyName ?? '',
    contactPerson: initial?.contactPerson ?? '',
    contactEmail: initial?.contactEmail ?? '',
    contactPhone: initial?.contactPhone ?? '',
    website: initial?.website ?? '',
    country: initial?.country ?? '',
    type: initial?.type ?? 'reseller',
    brandingModel: initial?.brandingModel ?? 'co_branded',
    status: 'pending',
    notes: initial?.notes ?? '',
  });
  const set = <K extends keyof PartnerInput>(k: K, value: PartnerInput[K]) => setV((p) => ({ ...p, [k]: value }));
  const valid = v.companyName.trim() && v.contactEmail.trim();

  const submit = () => {
    // Blank optional fields are left out rather than sent as empty strings.
    const clean: PartnerInput = { ...v, companyName: v.companyName.trim(), contactEmail: v.contactEmail.trim() };
    for (const k of ['contactPerson', 'contactPhone', 'website', 'country'] as const) if (!clean[k]?.trim()) delete clean[k];
    if (!allowStatus) delete clean.status;
    onSubmit(clean);
  };

  return (
    <div className={styles.card}>
      <div className={styles.grid2}>
        <Input label="Company name" disabled={!canEdit} value={v.companyName} onChange={(e) => set('companyName', e.target.value)} />
        <Input label="Contact email" type="email" disabled={!canEdit} value={v.contactEmail} onChange={(e) => set('contactEmail', e.target.value)} />
        <Input label="Contact person" disabled={!canEdit} value={v.contactPerson ?? ''} onChange={(e) => set('contactPerson', e.target.value)} />
        <Input label="Phone" disabled={!canEdit} value={v.contactPhone ?? ''} onChange={(e) => set('contactPhone', e.target.value)} />
        <Input label="Website" placeholder="https://" disabled={!canEdit} value={v.website ?? ''} onChange={(e) => set('website', e.target.value)} />
        <Input label="Country" disabled={!canEdit} value={v.country ?? ''} onChange={(e) => set('country', e.target.value)} />
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Partner type</span>
          <select className={styles.select} disabled={!canEdit} value={v.type} onChange={(e) => set('type', e.target.value as PartnerType)}>
            {Object.entries(PARTNER_TYPE_LABEL).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Branding mode</span>
          <select className={styles.select} disabled={!canEdit} value={v.brandingModel} onChange={(e) => set('brandingModel', e.target.value as PartnerBrandingModel)}>
            {Object.entries(BRANDING_MODEL_LABEL).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <span className={styles.fieldHint}>Sets the default grants for this mode. Fine-tune them on the Plan & permissions tab.</span>
        </label>
        {allowStatus && (
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Starting status</span>
            <select className={styles.select} value={v.status} onChange={(e) => set('status', e.target.value as 'pending' | 'active')}>
              <option value="pending">Pending — not serving yet</option>
              <option value="active">Active</option>
            </select>
          </label>
        )}
      </div>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>Internal notes</span>
        <textarea className={styles.textarea} disabled={!canEdit} value={v.notes ?? ''} onChange={(e) => set('notes', e.target.value)} />
      </label>
      {canEdit && (
        <div className={styles.actions}>
          <Button loading={saving} disabled={!valid} onClick={submit}>
            {submitLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
