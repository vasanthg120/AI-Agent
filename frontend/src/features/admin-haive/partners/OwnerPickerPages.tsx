import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Input } from '@/components/ui';
import { billingAdminService, type OrganizationBilling } from '@/services/billingAdminService';
import { partnerAdminService, type BrandingScope, type Partner } from '@/services/partnerAdminService';
import { BrandingEditor } from './BrandingEditor';
import { DomainManager } from './DomainManager';
import { useIsSuperAdmin } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

// Picks whose branding / domains to manage: a partner's, or one organization's own
// override (which wins over its partner's brand). Selection lives in the URL so a
// page can be linked to or reloaded.
function useOwner() {
  const [params, setParams] = useSearchParams();
  const scope: BrandingScope = params.get('scope') === 'organization' ? 'organization' : 'partner';
  const id = params.get('id') ?? '';
  const set = (nextScope: BrandingScope, nextId: string) => setParams(nextId ? { scope: nextScope, id: nextId } : { scope: nextScope }, { replace: true });
  return { scope, id, set };
}

function OwnerPicker({ scope, id, onChange }: { scope: BrandingScope; id: string; onChange: (scope: BrandingScope, id: string) => void }) {
  const [partners, setPartners] = useState<Partner[]>([]);
  const [orgs, setOrgs] = useState<OrganizationBilling[]>([]);
  const [orgSearch, setOrgSearch] = useState('');

  useEffect(() => {
    partnerAdminService.list({ limit: 100 }).then((r) => setPartners(r.items)).catch(() => setPartners([]));
  }, []);

  useEffect(() => {
    if (scope !== 'organization') return;
    const t = setTimeout(() => {
      billingAdminService.getOrganizationsPage({ page: 1, limit: 20, search: orgSearch || undefined, sortBy: 'name' }).then((r) => setOrgs(r.items)).catch(() => setOrgs([]));
    }, 250);
    return () => clearTimeout(t);
  }, [scope, orgSearch]);

  return (
    <div className={styles.filters}>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>Manage</span>
        <select className={styles.select} value={scope} onChange={(e) => onChange(e.target.value as BrandingScope, '')}>
          <option value="partner">A partner</option>
          <option value="organization">One organization (override)</option>
        </select>
      </label>
      {scope === 'partner' ? (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Partner</span>
          <select className={styles.select} value={id} onChange={(e) => onChange('partner', e.target.value)}>
            <option value="">Select a partner…</option>
            {partners.map((p) => (
              <option key={p.id} value={p.id}>
                {p.companyName}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <>
          <Input label="Find organization" placeholder="Search by name…" value={orgSearch} onChange={(e) => setOrgSearch(e.target.value)} />
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Organization</span>
            <select className={styles.select} value={id} onChange={(e) => onChange('organization', e.target.value)}>
              <option value="">Select an organization…</option>
              {id && !orgs.some((o) => o.organizationId === id) && <option value={id}>{id}</option>}
              {orgs.map((o) => (
                <option key={o.organizationId} value={o.organizationId}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
    </div>
  );
}

export function AdminBrandingPage() {
  const { scope, id, set } = useOwner();
  const isSuper = useIsSuperAdmin();
  return (
    <div className={shared.page}>
      <div>
        <h1 className={shared.pageTitle}>Branding</h1>
        <p className={shared.pageSubtitle}>Co-branding and white-label for a partner, or a single organization’s own override.</p>
      </div>
      <OwnerPicker scope={scope} id={id} onChange={set} />
      {id ? <BrandingEditor key={`${scope}:${id}`} scope={scope} id={id} canEdit={isSuper} /> : <p className={styles.notice}>Choose a partner or organization to edit its branding.</p>}
    </div>
  );
}

export function AdminDomainsPage() {
  const { scope, id, set } = useOwner();
  const isSuper = useIsSuperAdmin();
  return (
    <div className={shared.page}>
      <div>
        <h1 className={shared.pageTitle}>Domains</h1>
        <p className={shared.pageSubtitle}>Custom domains for partners and organizations. A domain serves only once its DNS record is verified.</p>
      </div>
      <OwnerPicker scope={scope} id={id} onChange={set} />
      {id ? <DomainManager key={`${scope}:${id}`} scope={scope} id={id} canEdit={isSuper} /> : <p className={styles.notice}>Choose a partner or organization to manage its domains.</p>}
    </div>
  );
}
