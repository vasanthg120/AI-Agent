import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiGlobe, FiCheckCircle, FiLock, FiStar, FiTrash2, FiRefreshCw } from 'react-icons/fi';
import { Badge, Button, CopyableText, EmptyState, Input, Spinner } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { BRANDING_QUERY, brandingError, brandingService } from '@/services/brandingService';
import type { BrandingCapabilities, CustomDomain } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote, formatWhen } from './shared';
import styles from './Branding.module.css';

const DOMAINS_QUERY = [BRANDING_QUERY, 'domains'];

// Custom domains: the organization proves ownership with a DNS TXT record,
// points the name at the platform with a CNAME, and the certificate is issued
// for it once verified. A domain only changes how the sign-in page looks for
// that host; signing in still checks the account, never the hostname.
export function DomainsPanel({ caps, canManage }: { caps: BrandingCapabilities; canManage: boolean }) {
  const queryClient = useQueryClient();
  const domains = useQuery({ queryKey: DOMAINS_QUERY, queryFn: () => brandingService.domains() });
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<CustomDomain | null>(null);

  const list = domains.data ?? [];
  const limit = caps.customDomains.limit;
  const atLimit = limit != null && list.length >= limit;
  const allowed = caps.customDomains.allowed;

  const refresh = (next?: CustomDomain[]) => {
    if (next) queryClient.setQueryData(DOMAINS_QUERY, next);
    void queryClient.invalidateQueries({ queryKey: DOMAINS_QUERY });
    void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'onboarding'] });
    void queryClient.invalidateQueries({ queryKey: [BRANDING_QUERY, 'audit'] });
  };
  const replace = (d: CustomDomain) => refresh(list.map((x) => (x.id === d.id ? d : x)));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const domain = name.trim().toLowerCase();
    if (!domain) return;
    setAdding(true);
    try {
      const created = await brandingService.addDomain(domain);
      refresh([...list, created]);
      setName('');
      toast.success(`${created.domain} added. Create the DNS records below, then verify.`);
    } catch (err) {
      toast.error(brandingError(err, 'Could not add the domain.'));
    } finally {
      setAdding(false);
    }
  };

  const run = async (d: CustomDomain, action: 'verify' | 'ssl' | 'primary') => {
    setBusy(`${action}:${d.id}`);
    try {
      if (action === 'primary') {
        refresh(await brandingService.setPrimaryDomain(d.id));
        toast.success(`${d.domain} is now your primary domain. Links in emails use it.`);
        return;
      }
      const next = action === 'verify' ? await brandingService.verifyDomain(d.id) : await brandingService.checkDomainSsl(d.id);
      replace(next);
      if (next.verificationStatus !== 'verified') toast.error(next.lastCheckError ?? 'The domain couldn’t be verified yet.');
      else if (next.sslStatus === 'active') toast.success(`${d.domain} is verified and served over HTTPS.`);
      else toast(`${d.domain} is verified. The certificate isn’t active yet: ${next.sslError ?? 'check again in a few minutes.'}`);
    } catch (err) {
      toast.error(brandingError(err, 'Something went wrong. Try again.'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!removing) return;
    setBusy(`remove:${removing.id}`);
    try {
      await brandingService.removeDomain(removing.id);
      refresh(list.filter((x) => x.id !== removing.id));
      toast.success(`${removing.domain} removed.`);
      setRemoving(null);
    } catch (err) {
      toast.error(brandingError(err, 'Could not remove the domain.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.stack}>
      <SettingsSection
        icon={<FiGlobe />}
        title="Custom domains"
        description="Serve the app from your own domain, e.g. app.yourcompany.com. People still sign in with their own accounts; the domain only changes what they see."
        actions={allowed && limit != null ? <Badge>{`${list.length} of ${limit}`}</Badge> : undefined}
      >
        {!allowed && <PlanNote>Custom domains aren’t included in your plan.</PlanNote>}
        {allowed && (
          <form className={styles.inlineForm} onSubmit={(e) => void add(e)}>
            <Input
              label="Domain"
              placeholder="app.yourcompany.com"
              value={name}
              maxLength={253}
              autoComplete="off"
              spellCheck={false}
              disabled={!canManage || atLimit}
              hint={atLimit ? 'You’ve reached your plan’s limit. Remove a domain to add another.' : 'A subdomain you control. Not an email address or a URL.'}
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" loading={adding} disabled={!canManage || atLimit || !name.trim()}>
              Add domain
            </Button>
          </form>
        )}
      </SettingsSection>

      {domains.isLoading ? (
        <Spinner />
      ) : domains.isError ? (
        <p className={styles.errorText}>{brandingError(domains.error, 'Your domains couldn’t be loaded.')}</p>
      ) : list.length === 0 ? (
        allowed && <EmptyState compact icon={FiGlobe} title="No custom domains yet" description="Add one above to get its DNS records." />
      ) : (
        <ul className={styles.list}>
          {list.map((d) => {
            const verified = d.verificationStatus === 'verified';
            return (
              <li key={d.id} className={styles.row}>
                <div className={styles.rowMain}>
                  <span className={styles.rowTitle}>
                    {d.domain}
                    {d.isPrimary && <Badge variant="accent">Primary</Badge>}
                    <Badge variant={verified ? 'success' : d.verificationStatus === 'failed' ? 'danger' : 'warning'}>
                      {verified ? 'Verified' : d.verificationStatus === 'failed' ? 'Not verified' : 'Awaiting DNS'}
                    </Badge>
                    {verified && <Badge variant={d.sslStatus === 'active' ? 'success' : 'warning'}>{d.sslStatus === 'active' ? 'HTTPS active' : 'Certificate pending'}</Badge>}
                  </span>
                  <span className={styles.rowMeta}>
                    Added {formatWhen(d.createdAt)}
                    {d.lastCheckedAt && ` · checked ${formatWhen(d.lastCheckedAt)}`}
                    {d.sslExpiresAt && ` · certificate valid until ${formatWhen(d.sslExpiresAt)}`}
                  </span>
                  {!verified && d.lastCheckError && <span className={styles.errorText}>{d.lastCheckError}</span>}
                  {verified && d.sslStatus !== 'active' && d.sslError && <span className={styles.errorText}>{d.sslError}</span>}
                  {(!verified || d.sslStatus !== 'active') && (
                    <div className={styles.dns} aria-label={`DNS records for ${d.domain}`}>
                      {!verified && (
                        <>
                          <span className={styles.dnsKey}>1 · TXT</span>
                          <span className={styles.dnsValue}>
                            <CopyableText value={d.dns.verification.name} />
                          </span>
                          <span className={styles.dnsKey}>Value</span>
                          <span className={styles.dnsValue}>
                            <CopyableText value={d.dns.verification.value} />
                          </span>
                        </>
                      )}
                      {d.dns.routing && (
                        <>
                          <span className={styles.dnsKey}>{verified ? 'CNAME' : '2 · CNAME'}</span>
                          <span className={styles.dnsValue}>
                            <CopyableText value={d.dns.routing.name} />
                          </span>
                          <span className={styles.dnsKey}>Points to</span>
                          <span className={styles.dnsValue}>
                            <CopyableText value={d.dns.routing.value} />
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
                {canManage && (
                  <div className={styles.rowActions}>
                    {!verified && (
                      <Button size="sm" leftIcon={<FiCheckCircle />} loading={busy === `verify:${d.id}`} disabled={!allowed} onClick={() => void run(d, 'verify')}>
                        Verify
                      </Button>
                    )}
                    {verified && (
                      <Button size="sm" variant="secondary" leftIcon={d.sslStatus === 'active' ? <FiRefreshCw /> : <FiLock />} loading={busy === `ssl:${d.id}`} onClick={() => void run(d, 'ssl')}>
                        {d.sslStatus === 'active' ? 'Recheck HTTPS' : 'Check certificate'}
                      </Button>
                    )}
                    {verified && !d.isPrimary && (
                      <Button size="sm" variant="secondary" leftIcon={<FiStar />} loading={busy === `primary:${d.id}`} onClick={() => void run(d, 'primary')}>
                        Make primary
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" leftIcon={<FiTrash2 />} onClick={() => setRemoving(d)}>
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={!!removing}
        danger
        title={`Remove ${removing?.domain ?? 'this domain'}?`}
        description="The domain stops serving your branded app right away, and email links go back to the platform address. You can add it again later; it will need verifying again."
        confirmLabel="Remove domain"
        confirmLoading={!!removing && busy === `remove:${removing.id}`}
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}
