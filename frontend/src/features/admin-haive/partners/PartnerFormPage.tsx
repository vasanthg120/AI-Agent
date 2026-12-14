import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { ADMIN_ROUTES } from '@/constants/routes';
import { partnerAdminService, type PartnerInput } from '@/services/partnerAdminService';
import { PartnerForm } from './PartnerForm';
import { apiError, useIsSuperAdmin } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

export function PartnerFormPage() {
  const navigate = useNavigate();
  const isSuper = useIsSuperAdmin();
  const [saving, setSaving] = useState(false);

  const create = async (input: PartnerInput) => {
    setSaving(true);
    try {
      const partner = await partnerAdminService.create(input);
      toast.success('Partner created.');
      navigate(ADMIN_ROUTES.partnerDetail(partner.id));
    } catch (e) {
      toast.error(apiError(e, 'Could not create the partner.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={shared.page}>
      <Link to={ADMIN_ROUTES.partners} className={shared.backLink}>
        ← Partners
      </Link>
      <h1 className={shared.pageTitle}>New partner</h1>
      {!isSuper && <p className={styles.warn}>Support Admins can view partners but not create them.</p>}
      <PartnerForm canEdit={isSuper} saving={saving} submitLabel="Create partner" allowStatus onSubmit={create} />
    </div>
  );
}
