import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Button, Input, Skeleton, Tabs } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { ADMIN_ROUTES } from '@/constants/routes';
import { partnerAdminService, type Partner, type PartnerInput } from '@/services/partnerAdminService';
import { BrandingEditor } from './BrandingEditor';
import { DomainManager } from './DomainManager';
import { PartnerCustomersTab } from './PartnerCustomersTab';
import { PartnerForm } from './PartnerForm';
import { PartnerPlansTab } from './PartnerPlansTab';
import { PartnerReportsTab } from './PartnerReportsTab';
import { apiError, BRANDING_MODEL_LABEL, PARTNER_TYPE_LABEL, PartnerStatusBadge, useIsSuperAdmin } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

const TABS = [
  { id: 'profile', label: 'Profile' },
  { id: 'branding', label: 'Branding' },
  { id: 'domains', label: 'Domains' },
  { id: 'plan', label: 'Plan & permissions' },
  { id: 'customers', label: 'Customers' },
  { id: 'usage', label: 'Usage' },
  { id: 'revenue', label: 'Revenue' },
];

type Lifecycle = 'activate' | 'suspend' | 'terminate';

export function PartnerDetailPage() {
  const { partnerId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const isSuper = useIsSuperAdmin();
  const [partner, setPartner] = useState<Partner | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<Lifecycle | null>(null);
  const [reason, setReason] = useState('');
  const [working, setWorking] = useState(false);

  const tab = TABS.some((t) => t.id === params.get('tab')) ? (params.get('tab') as string) : 'profile';

  const load = useCallback(async () => {
    try {
      setPartner(await partnerAdminService.get(partnerId));
    } catch (e) {
      setFailed(true);
      toast.error(apiError(e, 'Could not load this partner.'));
    }
  }, [partnerId]);

  useEffect(() => {
    void load();
  }, [load]);

  const saveProfile = async (input: PartnerInput) => {
    setSaving(true);
    try {
      setPartner(await partnerAdminService.update(partnerId, input));
      toast.success('Profile saved.');
    } catch (e) {
      toast.error(apiError(e, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  const lifecycle = async () => {
    if (!confirm) return;
    setWorking(true);
    try {
      const next =
        confirm === 'activate'
          ? await partnerAdminService.activate(partnerId)
          : confirm === 'suspend'
            ? await partnerAdminService.suspend(partnerId, reason.trim() || undefined)
            : await partnerAdminService.terminate(partnerId, reason.trim() || undefined);
      setPartner({ ...partner!, ...next });
      toast.success(`Partner ${confirm === 'activate' ? 'activated' : confirm === 'suspend' ? 'suspended' : 'terminated'}.`);
      setConfirm(null);
      setReason('');
    } catch (e) {
      toast.error(apiError(e, 'That did not work.'));
    } finally {
      setWorking(false);
    }
  };

  if (failed) return <div className={shared.page}><Link to={ADMIN_ROUTES.partners} className={shared.backLink}>← Partners</Link><p className={styles.error}>Partner not found.</p></div>;
  if (!partner) return <div className={shared.page}><Skeleton height={120} /></div>;

  const terminated = partner.status === 'terminated';
  const canEdit = isSuper && !terminated;

  return (
    <div className={shared.page}>
      <Link to={ADMIN_ROUTES.partners} className={shared.backLink}>
        ← Partners
      </Link>
      <div className={shared.headerRow}>
        <div>
          <h1 className={shared.pageTitle}>{partner.companyName}</h1>
          <p className={shared.pageSubtitle}>
            {PARTNER_TYPE_LABEL[partner.type]} · {BRANDING_MODEL_LABEL[partner.brandingModel]} · {partner.customerCount ?? 0} customers
          </p>
        </div>
        <div className={styles.actions}>
          <PartnerStatusBadge status={partner.status} />
          {isSuper && (partner.status === 'pending' || partner.status === 'suspended') && <Button onClick={() => setConfirm('activate')}>{partner.status === 'pending' ? 'Activate' : 'Reactivate'}</Button>}
          {isSuper && partner.status === 'active' && (
            <Button variant="secondary" onClick={() => setConfirm('suspend')}>
              Suspend
            </Button>
          )}
          {isSuper && !terminated && (
            <Button variant="danger" onClick={() => setConfirm('terminate')}>
              Terminate
            </Button>
          )}
        </div>
      </div>

      {partner.status === 'suspended' && <p className={styles.warn}>Suspended{partner.suspendedReason ? `: ${partner.suspendedReason}` : ''}. Its branding and domains have stopped serving; customers see Haive branding.</p>}
      {terminated && <p className={styles.warn}>Terminated. This partner is read-only and no longer serves branding.</p>}
      {!isSuper && <p className={styles.notice}>You are signed in as a Support Admin — everything here is read-only.</p>}

      <div className={shared.tabsBar}>
        <Tabs items={TABS} activeId={tab} onChange={(id) => setParams({ tab: id }, { replace: true })} />
      </div>

      {tab === 'profile' && <PartnerForm key={partner.updatedAt} initial={partner} canEdit={canEdit} saving={saving} submitLabel="Save profile" onSubmit={saveProfile} />}
      {tab === 'branding' && <BrandingEditor scope="partner" id={partner.id} canEdit={canEdit} subtitle={`${partner.companyName} brand — applies to every customer without its own override.`} />}
      {tab === 'domains' && <DomainManager scope="partner" id={partner.id} canEdit={canEdit} />}
      {tab === 'plan' && <PartnerPlansTab key={partner.updatedAt} partner={partner} canEdit={canEdit} onSaved={(p) => setPartner({ ...partner, ...p })} />}
      {tab === 'customers' && <PartnerCustomersTab partnerId={partner.id} canEdit={canEdit} />}
      {tab === 'usage' && <PartnerReportsTab partnerId={partner.id} view="usage" />}
      {tab === 'revenue' && <PartnerReportsTab partnerId={partner.id} view="revenue" />}

      <ConfirmDialog
        open={!!confirm}
        danger={confirm === 'terminate'}
        title={confirm === 'activate' ? 'Activate this partner?' : confirm === 'suspend' ? 'Suspend this partner?' : 'Terminate this partner?'}
        description={
          confirm === 'activate'
            ? 'Its published branding and verified domains start serving.'
            : confirm === 'suspend'
              ? 'Branding and domains stop serving immediately; customers fall back to Haive branding. Customer data is untouched. You can reactivate later.'
              : 'This ends the partnership: nothing serves any more and the partner becomes read-only. Customer data is untouched.'
        }
        confirmLabel={confirm === 'activate' ? 'Activate' : confirm === 'suspend' ? 'Suspend' : 'Terminate'}
        confirmLoading={working}
        onCancel={() => setConfirm(null)}
        onConfirm={lifecycle}
      >
        {confirm && confirm !== 'activate' && <Input label="Reason (optional, kept in the audit trail)" value={reason} onChange={(e) => setReason(e.target.value)} />}
      </ConfirmDialog>
    </div>
  );
}
