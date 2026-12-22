import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FiSearch } from 'react-icons/fi';
import { Badge, Button, Input, Modal, Skeleton } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { billingAdminService } from '@/services/billingAdminService';
import { partnerAdminService, type Page, type PartnerCustomer } from '@/services/partnerAdminService';
import { AdminPagination } from '../components/AdminPagination';
import { apiError, formatDate } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';
import { statusLabel } from '@/utils/format';

const LIMIT = 20;

export function PartnerCustomersTab({ partnerId, canEdit }: { partnerId: string; canEdit: boolean }) {
  const [data, setData] = useState<Page<PartnerCustomer> | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [unassign, setUnassign] = useState<PartnerCustomer | null>(null);
  const [form, setForm] = useState({ name: '', ownerEmail: '', ownerName: '' });
  const [orgId, setOrgId] = useState('');
  const [reassign, setReassign] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await partnerAdminService.customers(partnerId, { page, limit: LIMIT, search: search || undefined }));
    } catch (e) {
      toast.error(apiError(e, 'Could not load customers.'));
      setData({ items: [], total: 0, page, limit: LIMIT });
    }
  }, [partnerId, page, search]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const guard = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
      return true;
    } catch (e) {
      toast.error(apiError(e, 'That did not work.'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.stack}>
      <div className={styles.filters}>
        <Input
          placeholder="Search customers…"
          leftIcon={<FiSearch />}
          value={search}
          onChange={(e) => {
            setPage(1);
            setSearch(e.target.value);
          }}
        />
        {canEdit && (
          <>
            <Button onClick={() => setCreating(true)}>Create customer</Button>
            <Button variant="secondary" onClick={() => setAssigning(true)}>
              Assign existing organization
            </Button>
          </>
        )}
      </div>

      <div className={shared.tableWrap}>
        <table className={shared.table}>
          <thead>
            <tr>
              <th>Customer</th>
              <th>Users</th>
              <th>Plan</th>
              <th>Subscription</th>
              <th>Branding</th>
              <th>Status</th>
              <th>Created</th>
              {canEdit && <th />}
            </tr>
          </thead>
          <tbody>
            {!data && (
              <tr>
                <td colSpan={8}>
                  <Skeleton height={20} />
                </td>
              </tr>
            )}
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={8} className={shared.emptyState}>
                  No customers under this partner yet.
                </td>
              </tr>
            )}
            {data?.items.map((c) => (
              <tr key={c.id}>
                <td>
                  <div>{c.name}</div>
                  <div className={shared.mono}>
                    {c.accountType === 'sub' ? 'sub-account · ' : ''}
                    {c.id}
                  </div>
                </td>
                <td>{c.userCount}</td>
                <td>{c.subscription?.planName ?? '—'}</td>
                <td>{c.subscription ? <Badge variant={c.subscription.status === 'active' ? 'success' : 'warning'}>{statusLabel(c.subscription.status)}</Badge> : '—'}</td>
                <td>{c.brandingSource === 'organization' ? 'Own override' : 'Partner brand'}</td>
                <td>
                  <Badge variant={c.status === 'active' ? 'success' : 'danger'}>{statusLabel(c.status)}</Badge>
                </td>
                <td>{formatDate(c.createdAt)}</td>
                {canEdit && (
                  <td>
                    <div className={styles.rowActions}>
                      {c.status !== 'archived' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() =>
                            guard(
                              () => billingAdminService.setOrganizationStatus(c.id, c.status === 'active' ? 'suspended' : 'active'),
                              c.status === 'active' ? 'Customer suspended.' : 'Customer reactivated.',
                            )
                          }
                        >
                          {c.status === 'active' ? 'Suspend' : 'Reactivate'}
                        </Button>
                      )}
                      {c.accountType === 'main' && (
                        <Button size="sm" variant="secondary" onClick={() => setUnassign(c)}>
                          Unassign
                        </Button>
                      )}
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <AdminPagination page={page} limit={LIMIT} total={data?.total ?? 0} onChange={setPage} />

      <Modal open={creating} onClose={() => setCreating(false)} title="Create customer organization" description="The owner gets an invite to set their password.">
        <div className={styles.stack}>
          <Input label="Organization name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input label="Owner email" type="email" value={form.ownerEmail} onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} />
          <Input label="Owner name (optional)" value={form.ownerName} onChange={(e) => setForm({ ...form, ownerName: e.target.value })} />
          <div className={styles.actions}>
            <Button
              loading={busy}
              disabled={!form.name.trim() || !form.ownerEmail.trim()}
              onClick={async () => {
                const ok = await guard(
                  () => partnerAdminService.createCustomer(partnerId, { name: form.name.trim(), ownerEmail: form.ownerEmail.trim(), ownerName: form.ownerName.trim() || undefined, sendInvite: true }),
                  'Customer created.',
                );
                if (ok) {
                  setCreating(false);
                  setForm({ name: '', ownerEmail: '', ownerName: '' });
                }
              }}
            >
              Create
            </Button>
            <Button variant="secondary" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={assigning} onClose={() => setAssigning(false)} title="Assign an existing organization" description="Its sub-accounts follow it.">
        <div className={styles.stack}>
          <Input label="Organization ID" value={orgId} onChange={(e) => setOrgId(e.target.value)} />
          <label className={styles.checkRow}>
            <input type="checkbox" checked={reassign} onChange={(e) => setReassign(e.target.checked)} />
            It already belongs to another partner — move it here
          </label>
          <div className={styles.actions}>
            <Button
              loading={busy}
              disabled={!orgId.trim()}
              onClick={async () => {
                const ok = await guard(() => partnerAdminService.assignCustomer(partnerId, orgId.trim(), reassign), 'Organization assigned.');
                if (ok) {
                  setAssigning(false);
                  setOrgId('');
                  setReassign(false);
                }
              }}
            >
              Assign
            </Button>
            <Button variant="secondary" onClick={() => setAssigning(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!unassign}
        title="Unassign this customer?"
        description={unassign ? `${unassign.name} goes back to Haive branding. Its data is untouched.` : undefined}
        confirmLabel="Unassign"
        onCancel={() => setUnassign(null)}
        onConfirm={() => {
          const c = unassign;
          setUnassign(null);
          if (c) void guard(() => partnerAdminService.unassignCustomer(partnerId, c.id), 'Customer unassigned.');
        }}
      />
    </div>
  );
}
