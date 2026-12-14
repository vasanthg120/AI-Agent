import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { FiPlus, FiSearch } from 'react-icons/fi';
import { Button, Input, Skeleton } from '@/components/ui';
import { ADMIN_ROUTES } from '@/constants/routes';
import { partnerAdminService, type Page, type Partner, type PartnerStatus } from '@/services/partnerAdminService';
import { AdminPagination } from '../components/AdminPagination';
import { apiError, BRANDING_MODEL_LABEL, formatDate, PARTNER_STATUS_LABEL, PARTNER_TYPE_LABEL, PartnerStatusBadge, useIsSuperAdmin } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

const LIMIT = 20;

export function PartnersPage() {
  const navigate = useNavigate();
  const isSuper = useIsSuperAdmin();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<PartnerStatus | ''>('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page<Partner> | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      partnerAdminService
        .list({ page, limit: LIMIT, search: search || undefined, status: status || undefined })
        .then(setData)
        .catch((e) => {
          toast.error(apiError(e, 'Could not load partners.'));
          setData({ items: [], total: 0, page, limit: LIMIT });
        });
    }, 250);
    return () => clearTimeout(t);
  }, [page, search, status]);

  return (
    <div className={shared.page}>
      <div className={shared.headerRow}>
        <div>
          <h1 className={shared.pageTitle}>Partners</h1>
          <p className={shared.pageSubtitle}>Resellers, agencies and technology partners — their branding, domains, customers and revenue.</p>
        </div>
        <div className={shared.toolbar}>
          <Input
            className={shared.searchInput}
            placeholder="Search partners…"
            leftIcon={<FiSearch />}
            value={search}
            onChange={(e) => {
              setPage(1);
              setSearch(e.target.value);
            }}
          />
          <select
            className={styles.select}
            style={{ width: 'auto' }}
            aria-label="Filter by status"
            value={status}
            onChange={(e) => {
              setPage(1);
              setStatus(e.target.value as PartnerStatus | '');
            }}
          >
            <option value="">All statuses</option>
            {Object.entries(PARTNER_STATUS_LABEL).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          {isSuper && (
            <Button leftIcon={<FiPlus />} onClick={() => navigate(ADMIN_ROUTES.partnerNew)}>
              New partner
            </Button>
          )}
        </div>
      </div>

      <div className={shared.tableWrap}>
        <table className={shared.table}>
          <thead>
            <tr>
              <th>Partner</th>
              <th>Type</th>
              <th>Branding</th>
              <th>Customers</th>
              <th>Status</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {!data && (
              <tr>
                <td colSpan={6}>
                  <Skeleton height={20} />
                </td>
              </tr>
            )}
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={6} className={shared.emptyState}>
                  No partners yet.
                </td>
              </tr>
            )}
            {data?.items.map((p) => (
              <tr key={p.id} className={shared.tableRow} onClick={() => navigate(ADMIN_ROUTES.partnerDetail(p.id))}>
                <td>
                  <Link to={ADMIN_ROUTES.partnerDetail(p.id)} onClick={(e) => e.stopPropagation()}>
                    {p.companyName}
                  </Link>
                  <div className={shared.mono}>{p.contactEmail}</div>
                </td>
                <td>{PARTNER_TYPE_LABEL[p.type]}</td>
                <td>{BRANDING_MODEL_LABEL[p.brandingModel]}</td>
                <td>{p.customerCount ?? '—'}</td>
                <td>
                  <PartnerStatusBadge status={p.status} />
                </td>
                <td>{formatDate(p.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <AdminPagination page={page} limit={LIMIT} total={data?.total ?? 0} onChange={setPage} />
    </div>
  );
}
