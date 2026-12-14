import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiAlertTriangle, FiCheckCircle, FiGlobe, FiLock, FiPlus, FiRefreshCw, FiStar, FiTrash2 } from 'react-icons/fi';
import { Badge, Button, EmptyState, Input, Spinner } from '@/components/ui';
import { ConfirmDialog } from '@/components/board/ConfirmDialog';
import { BRANDING_QUERY, brandingError, brandingService } from '@/services/brandingService';
import type { BrandingCapabilities, CustomDomain } from '@/features/branding/types';
import { SettingsSection } from '../../components/SettingsSection';
import { PlanNote, formatWhen } from './shared';
import { DnsSetupGuide, DomainProgress } from './DnsSetupGuide';
import { DomainHealth, SslBadge } from './DomainHealth';
import styles from './Branding.module.css';
import studio from './Studio.module.css';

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
    // People often paste a URL: keep just the hostname.
    const domain = name.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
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

  const run = async (d: CustomDomain, action: 'verify' | 'ssl' | 'retry' | 'primary') => {
    setBusy(`${action}:${d.id}`);
    try {
      if (action === 'primary') {
        refresh(await brandingService.setPrimaryDomain(d.id));
        toast.success(`${d.domain} is now your primary domain. Links in emails use it.`);
        return;
      }
      const next =
        action === 'verify'
          ? await brandingService.verifyDomain(d.id)
          : action === 'retry'
            ? await brandingService.retryDomainSsl(d.id)
            : await brandingService.checkDomainSsl(d.id);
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

  const cleaned = name.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const looksWrong = !!cleaned && (cleaned.includes('@') || !cleaned.includes('.') || /\s/.test(cleaned));

  return (
    <div className={styles.stack}>
      <SettingsSection
        icon={<FiGlobe />}
        title="Custom domains"
        description="Serve the app from your own address, e.g. app.yourcompany.com. People still sign in with their own accounts; the domain only changes what they see."
        actions={allowed && limit != null ? <Badge>{`${list.length} of ${limit} used`}</Badge> : undefined}
      >
        {!allowed && <PlanNote>Custom domains aren’t included in your plan.</PlanNote>}
        {allowed && (
          <>
            <ol className={studio.howItWorks}>
              <li>
                <span className={studio.howNum}>1</span>
                <span>
                  <strong>Add your domain</strong>
                  <small>A subdomain you control, like app.yourcompany.com.</small>
                </span>
              </li>
              <li>
                <span className={studio.howNum}>2</span>
                <span>
                  <strong>Create two DNS records</strong>
                  <small>A TXT record proves ownership; a CNAME sends visitors here.</small>
                </span>
              </li>
              <li>
                <span className={studio.howNum}>3</span>
                <span>
                  <strong>Verify, then go live</strong>
                  <small>HTTPS is set up automatically once DNS checks out.</small>
                </span>
              </li>
            </ol>
            <form className={styles.inlineForm} onSubmit={(e) => void add(e)}>
              <Input
                label="Domain"
                placeholder="app.yourcompany.com"
                value={name}
                maxLength={253}
                autoComplete="off"
                spellCheck={false}
                leftIcon={<FiGlobe />}
                disabled={!canManage || atLimit}
                error={looksWrong ? 'Enter a hostname like app.yourcompany.com: not an email address or a URL with a path.' : undefined}
                hint={atLimit ? 'You’ve reached your plan’s limit. Remove a domain to add another.' : 'Tip: use a subdomain. Root domains (yourcompany.com) usually can’t take a CNAME.'}
                onChange={(e) => setName(e.target.value)}
              />
              <Button type="submit" leftIcon={<FiPlus />} loading={adding} disabled={!canManage || atLimit || !name.trim() || looksWrong}>
                Add domain
              </Button>
            </form>
          </>
        )}
      </SettingsSection>

      {domains.isLoading ? (
        <Spinner />
      ) : domains.isError ? (
        <p className={styles.errorText}>{brandingError(domains.error, 'Your domains couldn’t be loaded.')}</p>
      ) : list.length === 0 ? (
        allowed && <EmptyState compact icon={FiGlobe} title="No custom domains yet" description="Add one above: you’ll get the exact DNS records to create, with a step-by-step guide." />
      ) : (
        <div className={styles.stack}>
          {list.map((d) => {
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
                  </span>
                  {canManage && (
                    <div className={styles.rowActions}>
                      {!verified && (
                        <Button size="sm" leftIcon={<FiCheckCircle />} loading={busy === `verify:${d.id}`} disabled={!allowed} onClick={() => void run(d, 'verify')}>
                          Verify DNS
                        </Button>
                      )}
                      {verified && (
                        <Button size="sm" variant="secondary" leftIcon={d.sslStatus === 'active' ? <FiRefreshCw /> : <FiLock />} loading={busy === `ssl:${d.id}`} onClick={() => void run(d, 'ssl')}>
                          {d.sslStatus === 'active' ? 'Recheck HTTPS' : 'Check certificate'}
                        </Button>
                      )}
                      {verified && d.sslStatus !== 'active' && (
                        <Button size="sm" leftIcon={<FiRefreshCw />} loading={busy === `retry:${d.id}`} onClick={() => void run(d, 'retry')}>
                          Retry certificate provisioning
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
                </header>
                <DomainProgress domain={d} />
                {verified && <DomainHealth domain={d} />}
                <span className={studio.muted}>
                  Added {formatWhen(d.createdAt)}
                  {d.lastCheckedAt && ` · last checked ${formatWhen(d.lastCheckedAt)}`}
                </span>
                {error && (
                  <p className={studio.callout} data-tone="danger">
                    <FiAlertTriangle aria-hidden />
                    <span>
                      <strong>Last check:</strong> {error}
                    </span>
                  </p>
                )}
                {verified && d.sslStatus === 'active' && !d.isPrimary && (
                  <p className={studio.callout} data-tone="info">
                    <FiStar aria-hidden /> Make it primary so links in emails use this domain.
                  </p>
                )}
                <DnsSetupGuide domain={d} />
              </article>
            );
          })}
        </div>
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
