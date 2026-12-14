import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Badge, Button, Input, Skeleton } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { partnerAdminService, type AdminDomain, type BrandingScope } from '@/services/partnerAdminService';
import { apiError } from './partnerShared';
import shared from '../adminShared.module.css';
import styles from './partners.module.css';

// A domain only ever serves branding once its DNS TXT record has been verified AND it
// is not suspended. Nothing here can skip that: "assign" resets verification, and the
// verify button runs the real DNS lookup on the server.
export function DomainManager({ scope, id, canEdit }: { scope: BrandingScope; id: string; canEdit: boolean }) {
  const [items, setItems] = useState<AdminDomain[] | null>(null);
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [remove, setRemove] = useState<AdminDomain | null>(null);
  const [assigning, setAssigning] = useState<AdminDomain | null>(null);
  const [assignOrg, setAssignOrg] = useState('');

  const load = useCallback(async () => {
    try {
      setItems(await partnerAdminService.domains(scope, id));
    } catch (e) {
      toast.error(apiError(e, 'Could not load domains.'));
      setItems([]);
    }
  }, [scope, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(ok);
      await load();
    } catch (e) {
      toast.error(apiError(e, 'That did not work.'));
    } finally {
      setBusy(null);
    }
  };

  const action = (d: AdminDomain, a: 'verify' | 'check-ssl' | 'primary' | 'suspend' | 'resume', ok: string) =>
    run(`${d.id}:${a}`, () => partnerAdminService.domainAction(scope, id, d.id, a), ok);

  return (
    <div className={styles.stack}>
      {canEdit && (
        <div className={styles.card}>
          <h3 className={styles.cardTitle}>Add a domain</h3>
          <p className={styles.cardHint}>
            Add the hostname, then publish the DNS TXT record shown below. The domain starts serving only after the record is verified.
          </p>
          <div className={styles.filters}>
            <Input label="Domain" placeholder="app.partner.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
            <Button
              loading={busy === 'add'}
              disabled={!domain.trim()}
              onClick={() =>
                run('add', () => partnerAdminService.addDomain(scope, id, domain.trim()), 'Domain added — now publish the DNS record.').then(() => setDomain(''))
              }
            >
              Add domain
            </Button>
          </div>
        </div>
      )}

      {items === null && <Skeleton height={80} />}
      {items?.length === 0 && <p className={styles.notice}>No domains yet.</p>}

      {items?.map((d) => (
        <div key={d.id} className={styles.card}>
          <div className={styles.actions}>
            <h3 className={styles.cardTitle}>{d.domain}</h3>
            <Badge variant={d.verificationStatus === 'verified' ? 'success' : d.verificationStatus === 'failed' ? 'danger' : 'warning'} dot>
              DNS {d.verificationStatus}
            </Badge>
            <Badge variant={d.sslStatus === 'active' ? 'success' : d.sslStatus === 'failed' ? 'danger' : 'warning'}>SSL {d.sslStatus}</Badge>
            {d.isPrimary && <Badge variant="accent">Primary</Badge>}
            {d.suspended && <Badge variant="danger">Suspended</Badge>}
          </div>

          {d.verificationStatus !== 'verified' && (
            <div className={styles.dns}>
              <div>
                <strong>TXT</strong> {d.dns.verification.name} → {d.dns.verification.value}
              </div>
              {d.dns.routing && (
                <div>
                  <strong>CNAME</strong> {d.dns.routing.name} → {d.dns.routing.value}
                </div>
              )}
            </div>
          )}
          {d.lastCheckError && <span className={styles.error}>{d.lastCheckError}</span>}
          {d.sslError && <span className={styles.error}>{d.sslError}</span>}

          {canEdit && (
            <div className={styles.rowActions}>
              <Button size="sm" variant="secondary" loading={busy === `${d.id}:verify`} onClick={() => action(d, 'verify', 'Verification checked.')}>
                Verify DNS
              </Button>
              <Button size="sm" variant="secondary" loading={busy === `${d.id}:check-ssl`} onClick={() => action(d, 'check-ssl', 'SSL checked.')}>
                Check SSL
              </Button>
              {!d.isPrimary && d.verificationStatus === 'verified' && (
                <Button size="sm" variant="secondary" onClick={() => action(d, 'primary', 'Primary domain updated.')}>
                  Make primary
                </Button>
              )}
              <Button size="sm" variant="secondary" onClick={() => action(d, d.suspended ? 'resume' : 'suspend', d.suspended ? 'Domain resumed.' : 'Domain suspended.')}>
                {d.suspended ? 'Resume' : 'Suspend'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setAssigning(d)}>
                Reassign
              </Button>
              <Button size="sm" variant="danger" onClick={() => setRemove(d)}>
                Remove
              </Button>
            </div>
          )}
        </div>
      ))}

      <ConfirmDialog
        open={!!remove}
        danger
        title="Remove this domain?"
        description={remove ? `${remove.domain} will stop serving branding immediately.` : undefined}
        confirmLabel="Remove"
        onCancel={() => setRemove(null)}
        onConfirm={() => {
          const d = remove;
          setRemove(null);
          if (d) void run(`${d.id}:rm`, () => partnerAdminService.removeDomain(scope, id, d.id), 'Domain removed.');
        }}
      />

      <ConfirmDialog
        open={!!assigning}
        title="Reassign this domain"
        description="Reassigning resets verification: the new owner must publish the DNS record again before it serves."
        confirmLabel={assignOrg.trim() ? 'Assign to organization' : 'Assign to partner'}
        onCancel={() => setAssigning(null)}
        onConfirm={() => {
          const d = assigning;
          setAssigning(null);
          if (!d) return;
          // With an organization id → that organization; otherwise → the current partner.
          const toOrg = assignOrg.trim();
          void run(
            `${d.id}:assign`,
            () => partnerAdminService.assignDomain(scope, id, d.id, toOrg ? 'organization' : 'partner', toOrg || undefined),
            'Domain reassigned — verification restarted.',
          );
        }}
      >
        <Input label="Organization ID (leave empty to keep it with the partner)" value={assignOrg} onChange={(e) => setAssignOrg(e.target.value)} />
      </ConfirmDialog>
      <span className={shared.mono} hidden />
    </div>
  );
}
