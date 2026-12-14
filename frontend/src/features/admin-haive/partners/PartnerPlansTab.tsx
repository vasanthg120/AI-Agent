import { useState } from 'react';
import toast from 'react-hot-toast';
import { Button, Input, Switch } from '@/components/ui';
import type { CommissionBasis, CommissionType, Partner, PartnerGrants } from '@/services/partnerAdminService';
import { partnerAdminService } from '@/services/partnerAdminService';
import { apiError } from './partnerShared';
import styles from './partners.module.css';

const GRANTS: { key: keyof Omit<PartnerGrants, 'maxCustomDomains'>; label: string; hint: string }[] = [
  { key: 'coBranding', label: 'Co-branding', hint: 'Partner logo and colors alongside Haive.' },
  { key: 'whiteLabel', label: 'Full white-label', hint: 'Haive name and logo replaced everywhere.' },
  { key: 'removeAttribution', label: 'Remove Haive attribution', hint: 'Hide "Powered by Haive".' },
  { key: 'customTheme', label: 'Custom theme', hint: 'Own colors, fonts and radii.' },
  { key: 'customEmail', label: 'Custom email branding', hint: 'Branded emails and sender name.' },
  { key: 'customOnboarding', label: 'Custom onboarding', hint: 'Own welcome copy and legal links.' },
  { key: 'customDomains', label: 'Custom domains', hint: 'Serve the app on the partner’s own domains.' },
];

const num = (v: string): number | undefined => (v.trim() === '' ? undefined : Number(v));

// Commercial terms, feature grants and the commission rule. Grants take effect on the
// partner's published brand straight away. Limits other than "customer organizations"
// are recorded configuration only — they are not enforced by the platform.
export function PartnerPlansTab({ partner, canEdit, onSaved }: { partner: Partner; canEdit: boolean; onSaved: (p: Partner) => void }) {
  const [grants, setGrants] = useState<PartnerGrants>(partner.grants);
  const [commercial, setCommercial] = useState(partner.commercial);
  const [commission, setCommission] = useState(partner.commission);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const saved = await partnerAdminService.update(partner.id, { grants, commercial, commission });
      onSaved(saved);
      toast.success('Plan and permissions saved.');
    } catch (e) {
      toast.error(apiError(e, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  const disabled = !canEdit;

  return (
    <div className={styles.stack}>
      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Branding permissions</h3>
        <p className={styles.cardHint}>What this partner may use. Turning one off stops it serving on the next request.</p>
        {GRANTS.map((g) => (
          <Switch key={g.key} label={g.label} description={g.hint} disabled={disabled} checked={grants[g.key]} onChange={(v) => setGrants({ ...grants, [g.key]: v })} />
        ))}
        <Input
          label="Maximum custom domains"
          type="number"
          min={0}
          disabled={disabled}
          value={grants.maxCustomDomains}
          onChange={(e) => setGrants({ ...grants, maxCustomDomains: Math.max(0, Number(e.target.value) || 0) })}
        />
      </div>

      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Commercial terms</h3>
        <p className={styles.cardHint}>Only “customer organizations” is enforced. The other limits are recorded for reference and reporting.</p>
        <div className={styles.grid3}>
          <Input label="Monthly fee" type="number" min={0} disabled={disabled} value={commercial.monthlyFee ?? ''} onChange={(e) => setCommercial({ ...commercial, monthlyFee: num(e.target.value) })} />
          <Input label="Annual fee" type="number" min={0} disabled={disabled} value={commercial.annualFee ?? ''} onChange={(e) => setCommercial({ ...commercial, annualFee: num(e.target.value) })} />
          <Input label="Currency" maxLength={3} disabled={disabled} value={commercial.currency ?? ''} onChange={(e) => setCommercial({ ...commercial, currency: e.target.value.toUpperCase() || undefined })} />
          <Input label="Max customer organizations" type="number" min={0} disabled={disabled} value={commercial.maxCustomerOrganizations ?? ''} onChange={(e) => setCommercial({ ...commercial, maxCustomerOrganizations: num(e.target.value) })} />
          <Input label="Max users per organization" type="number" min={0} disabled={disabled} value={commercial.maxUsersPerOrganization ?? ''} onChange={(e) => setCommercial({ ...commercial, maxUsersPerOrganization: num(e.target.value) })} />
          <Input label="Max agents per organization" type="number" min={0} disabled={disabled} value={commercial.maxAgentsPerOrganization ?? ''} onChange={(e) => setCommercial({ ...commercial, maxAgentsPerOrganization: num(e.target.value) })} />
          <Input label="Included AI credits" type="number" min={0} disabled={disabled} value={commercial.includedAiCredits ?? ''} onChange={(e) => setCommercial({ ...commercial, includedAiCredits: num(e.target.value) })} />
          <Input label="Default customer plan ID" disabled={disabled} value={commercial.defaultCustomerPlanId ?? ''} onChange={(e) => setCommercial({ ...commercial, defaultCustomerPlanId: e.target.value || undefined })} />
          <Input label="Partner plan ID" disabled={disabled} value={commercial.planId ?? ''} onChange={(e) => setCommercial({ ...commercial, planId: e.target.value || undefined })} />
        </div>
      </div>

      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Commission</h3>
        <p className={styles.cardHint}>Reported, never paid out automatically. Gateway fees are not recorded, so none are deducted.</p>
        <div className={styles.grid3}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Type</span>
            <select className={styles.select} disabled={disabled} value={commission.type} onChange={(e) => setCommission({ ...commission, type: e.target.value as CommissionType })}>
              <option value="none">None</option>
              <option value="percentage">Percentage</option>
              <option value="fixed">Fixed per payment</option>
            </select>
          </label>
          <Input
            label={commission.type === 'percentage' ? 'Percent' : 'Amount'}
            type="number"
            min={0}
            disabled={disabled || commission.type === 'none'}
            value={commission.value}
            onChange={(e) => setCommission({ ...commission, value: Math.max(0, Number(e.target.value) || 0) })}
          />
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Calculated on</span>
            <select className={styles.select} disabled={disabled} value={commission.basis} onChange={(e) => setCommission({ ...commission, basis: e.target.value as CommissionBasis })}>
              <option value="gross">Gross payments</option>
              <option value="net_of_refunds">Net of refunds</option>
              <option value="net_of_refunds_and_tax">Net of refunds and tax</option>
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Status</span>
            <select className={styles.select} disabled={disabled} value={commission.status} onChange={(e) => setCommission({ ...commission, status: e.target.value as Partner['commission']['status'] })}>
              <option value="active">Active</option>
              <option value="paused">Paused</option>
              <option value="ended">Ended</option>
            </select>
          </label>
          <Input label="Starts" type="date" disabled={disabled} value={commission.startDate?.slice(0, 10) ?? ''} onChange={(e) => setCommission({ ...commission, startDate: e.target.value || undefined })} />
          <Input label="Ends" type="date" disabled={disabled} value={commission.endDate?.slice(0, 10) ?? ''} onChange={(e) => setCommission({ ...commission, endDate: e.target.value || undefined })} />
        </div>
      </div>

      {canEdit && (
        <div className={styles.actions}>
          <Button loading={saving} onClick={save}>
            Save plan & permissions
          </Button>
        </div>
      )}
    </div>
  );
}
