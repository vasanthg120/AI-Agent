import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FiAlertTriangle, FiCheckCircle, FiGlobe, FiLock, FiPause, FiPlay, FiPlus, FiRefreshCw, FiRepeat, FiStar, FiTrash2 } from 'react-icons/fi';
import { Badge, Button, Input, Skeleton } from '@/components/ui';
import { DnsSetupGuide, DomainProgress } from '@/features/settings/tabs/branding/DnsSetupGuide';
import { DomainHealth, SslBadge } from '@/features/settings/tabs/branding/DomainHealth';
import studio from '@/features/settings/tabs/branding/Studio.module.css';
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

  const run = async (key: string, fn: () => Promise<unknown>, ok: string): Promise<boolean> => {
    setBusy(key);
    try {
      await fn();
      toast.success(ok);
      await load();
      return true;
    } catch (e) {
      toast.error(apiError(e, 'That did not work.'));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const action = (d: AdminDomain, a: 'verify' | 'check-ssl' | 'retry-ssl' | 'primary' | 'suspend' | 'resume', ok: string) =>
    run(`${d.id}:${a}`, () => partnerAdminService.domainAction(scope, id, d.id, a), ok);

  return (
    <div className={styles.stack}>
      {canEdit && (
        <div className={styles.card}>
          <h3 className={styles.cardTitle}>Add a domain</h3>
          <p className={styles.cardHint}>Add the hostname; you’ll get the exact TXT and CNAME records with a step-by-step guide. The domain serves branding only after ownership is verified.</p>
          <div className={styles.filters}>
            <Input label="Domain" placeholder="app.partner.com" leftIcon={<FiGlobe />} value={domain} onChange={(e) => setDomain(e.target.value)} />
            <Button
              leftIcon={<FiPlus />}
              loading={busy === 'add'}
              disabled={!domain.trim()}
              onClick={() => {
                const host = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
                void run('add', () => partnerAdminService.addDomain(scope, id, host), 'Domain added. Create the DNS records shown below.').then((ok) => ok && setDomain(''));
              }}
            >
              Add domain
            </Button>
          </div>
        </div>
      )}

      {items === null && <Skeleton height={80} />}
      {items?.length === 0 && <p className={styles.notice}>No domains yet.</p>}

      {items?.map((d) => {
        const verified = d.verificationStatus === 'verified';
        const error = !verified ? d.lastCheckError : d.sslStatus !== 'active' ? d.sslError : undefined;
        return (
          <article key={d.id} className={studio.domainCard}>
            <header className={studio.domainHead}>
              <span className={studio.domainName}>
                <FiGlobe aria-hidden />
                {d.domain}
                {d.isPrimary && <Badge variant="accent">Primary</Badge>}
                <Badge variant={verified ? 'success' : d.verificationStatus === 'failed' ? 'danger' : 'warning'} dot>
                  {verified ? 'Verified' : d.verificationStatus === 'failed' ? 'Not verified' : 'Awaiting DNS'}
                </Badge>
                {verified && (
                  <SslBadge status={d.sslStatus} />
                )}
                {d.suspended && <Badge variant="danger">Suspended</Badge>}
              </span>
              {canEdit && (
                <div className={styles.rowActions}>
                  {!verified && (
                    <Button size="sm" leftIcon={<FiCheckCircle />} loading={busy === `${d.id}:verify`} onClick={() => action(d, 'verify', 'Verification checked.')}>
                      Verify DNS
                    </Button>
                  )}
                  {verified && (
                    <Button size="sm" variant="secondary" leftIcon={<FiLock />} loading={busy === `${d.id}:check-ssl`} onClick={() => action(d, 'check-ssl', 'Certificate checked.')}>
                      Check HTTPS
                    </Button>
                  )}
                  {verified && !d.suspended && d.sslStatus !== 'active' && (
                    <Button
                      size="sm"
                      leftIcon={<FiRefreshCw />}
                      loading={busy === `${d.id}:retry-ssl`}
                      onClick={() => action(d, 'retry-ssl', 'Certificate provisioning retried.')}
                    >
                      Retry certificate provisioning
                    </Button>
                  )}
                  {!d.isPrimary && verified && (
                    <Button size="sm" variant="secondary" leftIcon={<FiStar />} loading={busy === `${d.id}:primary`} onClick={() => action(d, 'primary', 'Primary domain updated.')}>
                      Make primary
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={d.suspended ? <FiPlay /> : <FiPause />}
                    loading={busy === `${d.id}:${d.suspended ? 'resume' : 'suspend'}`}
                    onClick={() => action(d, d.suspended ? 'resume' : 'suspend', d.suspended ? 'Domain resumed.' : 'Domain suspended.')}
                  >
                    {d.suspended ? 'Resume' : 'Suspend'}
                  </Button>
                  <Button size="sm" variant="ghost" leftIcon={<FiRepeat />} onClick={() => setAssigning(d)}>
                    Reassign
                  </Button>
                  <Button size="sm" variant="ghost" leftIcon={<FiTrash2 />} onClick={() => setRemove(d)}>
                    Remove
                  </Button>
                </div>
              )}
            </header>
            <DomainProgress domain={d} />
            <DomainHealth domain={d} />
            {error && (
              <p className={studio.callout} data-tone="danger">
                <FiAlertTriangle aria-hidden />
                <span>
                  <strong>Last check:</strong> {error}
                </span>
              </p>
            )}
            {d.suspended && (
              <p className={studio.callout} data-tone="warning">
                <FiPause aria-hidden /> Suspended: this domain serves no branding until it is resumed.
              </p>
            )}
            <DnsSetupGuide domain={d} />
          </article>
        );
      })}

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
