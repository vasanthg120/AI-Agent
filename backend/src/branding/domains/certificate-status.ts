// What a TLS check of a custom domain means, and when to look again. Pure, so the
// rules are tested without a network.
//
//   pending       verified, never checked yet
//   provisioning  no valid certificate yet, still inside the issuing window: the TLS
//                 proxy (Caddy on-demand TLS, see deploy/custom-domains) issues one on
//                 the first handshake, which the check itself triggers
//   active        a publicly trusted certificate for this exact name, in date
//   failed        still no valid certificate after the issuing window
//   expired       the certificate served for this name is past its end date
//
// Failed and expired domains keep being re-checked (slowly), so a fixed proxy or a
// renewed certificate turns them active again without anyone pressing a button.

export type CertificateStatus = 'pending' | 'provisioning' | 'active' | 'failed' | 'expired';

export interface TlsProbeResult {
  ok: boolean;
  validTo?: Date;
  error?: string;
  /** Node's verification code, e.g. ERR_TLS_CERT_ALTNAME_INVALID, CERT_HAS_EXPIRED. */
  code?: string;
  /** The DNS names on the certificate the server presented. */
  names?: string[];
  issuer?: string;
}

export interface CertificateCheck {
  status: CertificateStatus;
  error?: string;
  attempts: number;
  nextCheckAt: Date;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Re-check delays while a certificate is being issued: about two hours in all. */
export const PROVISIONING_BACKOFF_MS = [2, 5, 10, 20, 30, 60].map((m) => m * MINUTE);
/** How often a failed or expired domain is looked at again. */
export const FAILED_RECHECK_MS = 6 * HOUR;
/** An active certificate is re-checked daily, and more often near its end date. */
export const ACTIVE_RECHECK_MS = DAY;
/** Renewal normally happens 30 days before expiry; under this, something is wrong. */
export const RENEWAL_OVERDUE_MS = 14 * DAY;

export function classifyProbe(result: TlsProbeResult, domain: string, previousAttempts: number, now = new Date()): CertificateCheck {
  if (result.ok && (!result.validTo || result.validTo.getTime() > now.getTime())) {
    const left = result.validTo ? result.validTo.getTime() - now.getTime() : Infinity;
    const overdue = left < RENEWAL_OVERDUE_MS;
    return {
      status: 'active',
      error: overdue ? `The certificate expires ${result.validTo!.toISOString().slice(0, 10)} and hasn’t been renewed yet.` : undefined,
      attempts: 0,
      nextCheckAt: new Date(now.getTime() + (overdue ? 6 * HOUR : ACTIVE_RECHECK_MS)),
    };
  }

  const expired = result.code === 'CERT_HAS_EXPIRED' || (!!result.validTo && result.validTo.getTime() <= now.getTime() && coversName(result.names, domain));
  if (expired) {
    return { status: 'expired', error: describeTlsProblem(result, domain), attempts: previousAttempts + 1, nextCheckAt: new Date(now.getTime() + HOUR) };
  }

  const attempts = previousAttempts + 1;
  const inWindow = attempts <= PROVISIONING_BACKOFF_MS.length;
  return {
    status: inWindow ? 'provisioning' : 'failed',
    error: describeTlsProblem(result, domain),
    attempts,
    nextCheckAt: new Date(now.getTime() + (inWindow ? PROVISIONING_BACKOFF_MS[attempts - 1] : FAILED_RECHECK_MS)),
  };
}

/** Whether a certificate's names cover a hostname (exact, or a single-label wildcard). */
export function coversName(names: string[] | undefined, domain: string): boolean {
  const host = domain.toLowerCase();
  return (names ?? []).some((raw) => {
    const name = raw.toLowerCase();
    if (name === host) return true;
    if (!name.startsWith('*.')) return false;
    const rest = host.slice(host.indexOf('.') + 1);
    return host.includes('.') && rest === name.slice(2);
  });
}

/** A sentence an administrator can act on, for each way a TLS check fails. */
export function describeTlsProblem(result: TlsProbeResult, domain: string): string {
  const names = result.names?.length ? result.names.join(', ') : undefined;
  switch (result.code) {
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `The server answered with a certificate for ${names ?? 'another name'}, not for ${domain}. A certificate for this domain hasn’t been issued yet: the TLS proxy for custom domains must be running and allowed to issue it.`;
    case 'CERT_HAS_EXPIRED':
      return `The certificate for ${domain} expired${result.validTo ? ` on ${result.validTo.toISOString().slice(0, 10)}` : ''} and wasn’t renewed.`;
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
      return 'The server presented a self-signed certificate. Browsers don’t trust it; a publicly trusted certificate is needed.';
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return 'The certificate chain is incomplete or from an untrusted issuer.';
    case 'ECONNREFUSED':
      return 'Nothing is accepting HTTPS connections on port 443 for this domain.';
    case 'ENOTFOUND':
      return 'The domain doesn’t resolve yet. Check the CNAME record.';
    // Caddy ends the handshake with an internal-error alert when its approval call
    // (GET /v1/branding/tls-ask) says no, or while issuance itself failed.
    case 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR':
      return 'The TLS proxy declined to issue a certificate for this domain. Check that the domain is verified, not suspended and included in the plan, then retry.';
    case 'ECONNRESET':
    case 'EPROTO':
      return 'The server closed the connection during the TLS handshake: it has no certificate for this name yet.';
    default:
      return result.error ?? 'No valid certificate yet.';
  }
}
