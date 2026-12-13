import { domainToASCII } from 'url';

// Turning what an administrator typed into a hostname Haive will consider
// serving — or a reason it won't. Pure functions: the rules are the same for
// claiming a domain, looking one up from a Host header and the TLS "ask" check.

const RESERVED_TLDS = new Set(['local', 'localhost', 'internal', 'test', 'example', 'invalid', 'onion', 'lan', 'home', 'corp', 'arpa']);
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export type DomainCheck = { ok: true; domain: string } | { ok: false; reason: string };

/** The bare lower-case ASCII hostname in `input` (a pasted URL is accepted), or why it isn't one. */
export function normalizeDomain(input: unknown): DomainCheck {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, reason: 'Enter a domain such as ai.yourcompany.com.' };
  let value = input.trim().toLowerCase();
  if (value.includes('://')) {
    try {
      value = new URL(value).hostname;
    } catch {
      return { ok: false, reason: 'That doesn’t look like a domain.' };
    }
  }
  value = value.replace(/\.$/, '');
  if (value.includes('*')) return { ok: false, reason: 'Wildcard domains aren’t supported. Add each subdomain separately.' };
  if (/[/:?#@\s]/.test(value)) return { ok: false, reason: 'Enter only the domain name, without a path or port.' };
  const ascii = domainToASCII(value);
  if (!ascii || ascii.length > 253) return { ok: false, reason: 'That doesn’t look like a valid domain.' };
  const labels = ascii.split('.');
  if (labels.length < 2 || labels.some((l) => !LABEL.test(l))) return { ok: false, reason: 'That doesn’t look like a valid domain.' };
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return { ok: false, reason: 'IP addresses can’t be used — use a domain name.' };
  if (RESERVED_TLDS.has(tld)) return { ok: false, reason: 'That domain can’t be reached from the internet.' };
  return { ok: true, domain: ascii };
}

/** Whether `domain` is `base` itself or a subdomain of it. */
export function isSameOrSubdomain(domain: string, base: string): boolean {
  return domain === base || domain.endsWith(`.${base}`);
}

/** A domain that belongs to the platform (its own hosts and everything under them) can never be claimed. */
export function isPlatformDomain(domain: string, platformHosts: readonly string[]): boolean {
  return platformHosts.some((host) => host && isSameOrSubdomain(domain, host));
}

/** The hostname part of a Host header or origin ("ai.acme.com:443" → "ai.acme.com"), normalized; null when it isn't one. */
export function hostFromHeader(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  let host = value.trim().toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/:\d+$/, '');
  const check = normalizeDomain(host);
  return check.ok ? check.domain : null;
}

/** The DNS name the verification TXT record goes on. */
export function verificationRecordName(domain: string): string {
  return `_haive-verification.${domain}`;
}

export function verificationRecordValue(token: string): string {
  return `haive-verification=${token}`;
}
