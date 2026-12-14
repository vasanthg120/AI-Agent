import { FiActivity, FiCheckCircle, FiClock, FiGlobe, FiLock, FiServer } from 'react-icons/fi';
import type { ReactNode } from 'react';
import { Badge, type BadgeVariant } from '@/components/ui';
import type { CustomDomain } from '@/features/branding/types';
import styles from './Studio.module.css';

type Ssl = CustomDomain['sslStatus'];

const SSL: Record<Ssl, { label: string; variant: BadgeVariant; hint: string }> = {
  pending: { label: 'Pending', variant: 'neutral', hint: 'Waiting for ownership to be verified.' },
  provisioning: { label: 'Provisioning', variant: 'warning', hint: 'The certificate is being issued. This usually takes a minute or two after the CNAME resolves.' },
  active: { label: 'Active', variant: 'success', hint: 'A trusted certificate for this exact name is being served.' },
  failed: { label: 'Failed', variant: 'danger', hint: 'No valid certificate after the issuing window. It keeps being re-checked every few hours.' },
  expired: { label: 'Expired', variant: 'danger', hint: 'The certificate for this name expired and wasn’t renewed.' },
};

export function sslLabel(status: Ssl): string {
  return SSL[status]?.label ?? status;
}

/** "HTTPS active", "Certificate provisioning", … as a badge. */
export function SslBadge({ status }: { status: Ssl }) {
  const s = SSL[status] ?? SSL.pending;
  return (
    <Badge variant={s.variant} dot title={s.hint}>
      {status === 'active' ? 'HTTPS active' : `Certificate ${s.label.toLowerCase()}`}
    </Badge>
  );
}

const ROUTING: Record<NonNullable<CustomDomain['routingStatus']>, { label: string; variant: BadgeVariant }> = {
  ok: { label: 'Points at the platform', variant: 'success' },
  mismatch: { label: 'Points elsewhere', variant: 'danger' },
  unresolved: { label: 'Doesn’t resolve', variant: 'danger' },
  unknown: { label: 'Not checked yet', variant: 'neutral' },
};

function when(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Days until an ISO date (negative once past). */
export function daysUntil(iso: string | undefined, now = Date.now()): number | undefined {
  if (!iso) return undefined;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? undefined : Math.floor((t - now) / 86_400_000);
}

function Item({ icon, label, children, sub }: { icon: ReactNode; label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className={styles.healthItem}>
      <span className={styles.healthIcon} aria-hidden>
        {icon}
      </span>
      <div className={styles.healthBody}>
        <span className={styles.healthLabel}>{label}</span>
        <span className={styles.healthValue}>{children}</span>
        {sub && <span className={styles.healthSub}>{sub}</span>}
      </div>
    </div>
  );
}

/**
 * Everything an administrator needs to know about one domain at a glance: DNS
 * ownership, routing, the certificate (status, expiry, issuer, names) and
 * whether the platform serves it at all.
 */
export function DomainHealth({ domain: d }: { domain: CustomDomain }) {
  const verified = d.verificationStatus === 'verified';
  const routing = ROUTING[d.routingStatus ?? 'unknown'];
  const days = daysUntil(d.sslExpiresAt);
  const expiryVariant: BadgeVariant = days == null ? 'neutral' : days < 0 ? 'danger' : days < 14 ? 'warning' : 'success';

  return (
    <dl className={styles.health} aria-label={`Status of ${d.domain}`}>
      <Item
        icon={<FiCheckCircle />}
        label="DNS verification"
        sub={verified ? `Verified ${when(d.verifiedAt) ?? ''}` : d.lastCheckedAt ? `Last checked ${when(d.lastCheckedAt)}` : 'Not checked yet'}
      >
        <Badge variant={verified ? 'success' : d.verificationStatus === 'failed' ? 'danger' : 'warning'} dot>
          {verified ? 'Verified' : d.verificationStatus === 'failed' ? 'Not verified' : 'Awaiting TXT record'}
        </Badge>
      </Item>

      <Item icon={<FiGlobe />} label="Routing (CNAME)" sub={d.routingCheckedAt ? `Checked ${when(d.routingCheckedAt)}` : verified ? 'Checked with the certificate' : 'Checked after verification'}>
        <Badge variant={routing.variant} dot title={d.routingError}>
          {routing.label}
        </Badge>
      </Item>

      <Item icon={<FiLock />} label="SSL certificate" sub={SSL[d.sslStatus]?.hint}>
        <Badge variant={SSL[d.sslStatus]?.variant ?? 'neutral'} dot>
          {sslLabel(d.sslStatus)}
        </Badge>
      </Item>

      <Item icon={<FiClock />} label="Certificate expiry" sub={d.sslIssuer ? `Issued by ${d.sslIssuer}` : undefined}>
        {d.sslExpiresAt && d.sslStatus !== 'provisioning' && d.sslStatus !== 'pending' ? (
          <Badge variant={expiryVariant}>
            {when(d.sslExpiresAt)?.split(',')[0]}
            {days != null && (days < 0 ? ' · expired' : ` · ${days} day${days === 1 ? '' : 's'} left`)}
          </Badge>
        ) : (
          <span className={styles.muted}>No certificate for this name yet</span>
        )}
      </Item>

      <Item
        icon={<FiActivity />}
        label="Last certificate check"
        sub={d.sslNextCheckAt ? `Next automatic check ${when(d.sslNextCheckAt)}` : undefined}
      >
        {when(d.sslCheckedAt) ?? <span className={styles.muted}>Never</span>}
      </Item>

      <Item icon={<FiServer />} label="Served by the platform" sub={d.serving ? 'Branding, sign-in and certificates are enabled for this host.' : d.servingReason}>
        <Badge variant={d.serving ? 'success' : verified ? 'danger' : 'neutral'} dot>
          {d.serving ? 'Yes' : 'No'}
        </Badge>
      </Item>

      {d.sslNames && d.sslNames.length > 0 && d.sslStatus !== 'active' && (
        <div className={styles.healthWide}>
          <span className={styles.healthLabel}>Certificate presented at the last check covers</span>
          <span className={styles.mono}>{d.sslNames.join(', ')}</span>
        </div>
      )}
      {d.routingError && (
        <div className={styles.healthWide}>
          <span className={styles.healthLabel}>Routing</span>
          <span>{d.routingError}</span>
        </div>
      )}
    </dl>
  );
}
