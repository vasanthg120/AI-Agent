import { useState } from 'react';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { FiAlertTriangle, FiCheck, FiChevronDown, FiCopy, FiExternalLink, FiHelpCircle, FiTerminal } from 'react-icons/fi';
import type { CustomDomain } from '@/features/branding/types';
import { Segmented } from './ThemeEditor';
import styles from './Studio.module.css';

// Everything someone needs to connect a domain, in the order they do it: what the
// records are (with copy buttons, in the form their DNS provider expects), how to add
// them at the common providers, how to check them, and what usually goes wrong.

/** Public suffixes with two labels, so "acme.co.uk" is the zone and not "co.uk". */
const TWO_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in',
  'co.nz', 'org.nz', 'net.nz', 'co.za', 'org.za',
  'com.br', 'com.mx', 'com.ar', 'com.co', 'com.sg', 'com.my', 'com.hk', 'com.tw', 'com.cn', 'com.tr', 'com.sa', 'com.eg', 'com.pk', 'com.ng',
  'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'or.kr', 'co.id', 'co.th', 'co.il', 'com.ph', 'com.vn',
]);

/** The zone a hostname most likely lives in (its registered domain). */
export function zoneOf(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

/** The "Host" a DNS provider asks for: the name without the zone ("@" for the zone itself). */
export function hostPart(name: string, zone: string): string {
  if (name === zone) return '@';
  return name.endsWith(`.${zone}`) ? name.slice(0, -(zone.length + 1)) : name;
}

type Provider = 'cloudflare' | 'godaddy' | 'namecheap' | 'route53' | 'google' | 'other';

const PROVIDERS: { value: Provider; label: string; steps: string[] }[] = [
  {
    value: 'cloudflare',
    label: 'Cloudflare',
    steps: [
      'Open your domain → DNS → Records → Add record.',
      'For the TXT record enter the Host part as Name, paste the value as Content, TTL Auto.',
      'For the CNAME set Proxy status to “DNS only” (grey cloud) until HTTPS shows as active. An orange cloud hides the record and the certificate can’t be issued.',
    ],
  },
  {
    value: 'godaddy',
    label: 'GoDaddy',
    steps: [
      'My Products → your domain → DNS → Add New Record.',
      'Use the Host part in the Name field: GoDaddy adds your domain itself. Entering the full name creates a wrong record like _haive-verification.app.acme.com.acme.com.',
      'Leave TTL at the default (1 hour) and save each record.',
    ],
  },
  {
    value: 'namecheap',
    label: 'Namecheap',
    steps: [
      'Domain List → Manage → Advanced DNS → Add New Record.',
      'Choose TXT Record (or CNAME Record), put the Host part in Host and the value in Value. TTL Automatic.',
      'Click the green tick to save each row.',
    ],
  },
  {
    value: 'route53',
    label: 'AWS Route 53',
    steps: [
      'Hosted zones → your zone → Create record.',
      'Record name: the Host part. Record type TXT, value in double quotes ("haive-verification=…"). Route 53 needs the quotes; other providers don’t.',
      'Create a second record of type CNAME for the routing target. Leave Alias off.',
    ],
  },
  {
    value: 'google',
    label: 'Google / Squarespace',
    steps: [
      'Squarespace Domains (formerly Google Domains) → your domain → DNS → Custom records → Manage custom records.',
      'Host name: the Host part. Type TXT or CNAME, Data: the value.',
      'Save. Changes usually show within minutes.',
    ],
  },
  {
    value: 'other',
    label: 'Other',
    steps: [
      'Find “DNS”, “DNS zone” or “Name servers” in your provider’s dashboard: where the domain’s records are managed, which may not be where you bought it.',
      'Most providers want only the Host part; a few want the full name. If unsure, try the Host part and check with the commands below.',
      'Remove any existing A, AAAA or CNAME record on the same name first: a name can have only one CNAME and nothing else beside it.',
    ],
  },
];

function copy(value: string, what: string) {
  void navigator.clipboard
    ?.writeText(value)
    .then(() => toast.success(`${what} copied`))
    .catch(() => toast.error('Couldn’t copy. Select the text and copy it instead.'));
}

function CopyCell({ value, label, mono = true }: { value: string; label: string; mono?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={clsx(styles.copyCell, mono && styles.mono)}
      onClick={() => {
        copy(value, label);
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
      title={`Copy ${label.toLowerCase()}`}
    >
      <span className={styles.copyValue}>{value}</span>
      <span className={styles.copyIcon} aria-hidden>
        {done ? <FiCheck /> : <FiCopy />}
      </span>
    </button>
  );
}

export type DnsStage = 'added' | 'verified' | 'https' | 'primary';

/** Where a domain is in its setup, as a row of steps. */
export function DomainProgress({ domain }: { domain: Pick<CustomDomain, 'verificationStatus' | 'sslStatus' | 'isPrimary'> }) {
  const verified = domain.verificationStatus === 'verified';
  const https = verified && domain.sslStatus === 'active';
  const sslFailed = verified && (domain.sslStatus === 'failed' || domain.sslStatus === 'expired');
  const steps = [
    { label: 'Domain added', done: true, failed: false },
    { label: 'Ownership verified', done: verified, failed: domain.verificationStatus === 'failed' },
    { label: domain.sslStatus === 'expired' ? 'Certificate expired' : 'HTTPS active', done: https, failed: sslFailed },
    { label: 'Primary domain', done: domain.isPrimary && https, failed: false, optional: true },
  ];
  const current = steps.findIndex((s) => !s.done);
  return (
    <ol className={styles.progress} aria-label="Setup progress">
      {steps.map((s, i) => (
        <li key={s.label} className={clsx(styles.progressStep, s.done && styles.progressDone, i === current && styles.progressCurrent, s.failed && styles.progressFailed)}>
          <span className={styles.progressDot}>{s.done ? <FiCheck aria-hidden /> : s.failed ? '!' : i + 1}</span>
          <span>
            {s.label}
            {'optional' in s && s.optional && !s.done && <small> (optional)</small>}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function DnsSetupGuide({ domain, defaultOpen }: { domain: CustomDomain; defaultOpen?: boolean }) {
  const verified = domain.verificationStatus === 'verified';
  const httpsActive = verified && domain.sslStatus === 'active';
  const [open, setOpen] = useState(defaultOpen ?? !httpsActive);
  const [provider, setProvider] = useState<Provider>('cloudflare');
  const zone = zoneOf(domain.domain);
  const isApex = domain.domain === zone;

  const records = [
    {
      purpose: 'Proves you own the domain',
      type: 'TXT',
      name: domain.dns.verification.name,
      value: domain.dns.verification.value,
      done: verified,
    },
    ...(domain.dns.routing
      ? [
          {
            purpose: 'Sends visitors to the app',
            type: 'CNAME',
            name: domain.dns.routing.name,
            value: domain.dns.routing.value,
            done: httpsActive,
          },
        ]
      : []),
  ];
  const zoneFile = records.map((r) => `${r.name}.\t3600\tIN\t${r.type}\t${r.type === 'TXT' ? `"${r.value}"` : `${r.value}.`}`).join('\n');
  const providerSteps = PROVIDERS.find((p) => p.value === provider)?.steps ?? [];

  return (
    <div className={styles.dnsGuide}>
      <button type="button" className={styles.dnsToggle} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <FiHelpCircle aria-hidden />
        <span>{httpsActive ? 'DNS records and setup guide' : verified ? 'Finish setup: routing and HTTPS' : 'How to set up DNS for this domain'}</span>
        <FiChevronDown aria-hidden className={clsx(styles.chevron, open && styles.chevronOpen)} />
      </button>

      {open && (
        <div className={styles.dnsBody}>
          {isApex && (
            <p className={styles.callout} data-tone="warning">
              <FiAlertTriangle aria-hidden />
              <span>
                <strong>{domain.domain}</strong> is a root domain. Most providers don’t allow a CNAME there. Use a subdomain such as <strong>app.{zone}</strong>, or your provider’s
                ALIAS / ANAME / “CNAME flattening” record for the routing step.
              </span>
            </p>
          )}

          <ol className={styles.guideSteps}>
            <li>
              <strong>Open your DNS settings.</strong> Sign in where <span className={styles.mono}>{zone}</span>’s DNS is managed (your registrar, or a DNS host such as Cloudflare).
            </li>
            <li>
              <strong>Add the record{records.length > 1 ? 's' : ''} below.</strong> Click a value to copy it. Most providers want only the <em>Host</em>; a few want the full name.
            </li>
            <li>
              <strong>Wait for DNS to update.</strong> Usually a few minutes, occasionally up to 48 hours.
            </li>
            <li>
              <strong>Click “Verify”.</strong> Once ownership is verified{domain.dns.routing ? ' and the CNAME points here' : ''}, an HTTPS certificate is issued automatically: use “Check certificate” to confirm.
            </li>
          </ol>

          <div className={styles.recordTable} role="table" aria-label={`DNS records for ${domain.domain}`}>
            <div className={clsx(styles.recordRow, styles.recordHeader)} role="row">
              <span role="columnheader">Type</span>
              <span role="columnheader">Host</span>
              <span role="columnheader">Value / points to</span>
              <span role="columnheader">TTL</span>
            </div>
            {records.map((r) => (
              <div key={r.type} className={styles.recordRow} role="row">
                <span role="cell" className={styles.recordType}>
                  <span className={styles.typePill}>{r.type}</span>
                  {r.done ? (
                    <span className={styles.recordOk}>
                      <FiCheck aria-hidden /> Found
                    </span>
                  ) : (
                    <span className={styles.muted}>{r.purpose}</span>
                  )}
                </span>
                <span role="cell" className={styles.recordCell}>
                  <CopyCell value={hostPart(r.name, zone)} label="Host" />
                  <small className={styles.muted}>
                    Full name: <span className={styles.mono}>{r.name}</span>
                  </small>
                </span>
                <span role="cell" className={styles.recordCell}>
                  <CopyCell value={r.value} label="Value" />
                </span>
                <span role="cell" className={styles.muted}>
                  Auto / 3600
                </span>
              </div>
            ))}
          </div>
          <div className={styles.inlineActions}>
            <button type="button" className={styles.textButton} onClick={() => copy(zoneFile, 'Records (zone file format)')}>
              <FiCopy aria-hidden /> Copy all as a zone file
            </button>
          </div>

          <div className={styles.providerBox}>
            <span className={styles.blockTitle}>Step by step at your provider</span>
            <Segmented<Provider> label="DNS provider" value={provider} onChange={setProvider} options={PROVIDERS.map(({ value, label }) => ({ value, label }))} />
            <ol className={styles.providerSteps}>
              {providerSteps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          </div>

          <details className={styles.details}>
            <summary>
              <FiTerminal aria-hidden /> Check the records yourself
            </summary>
            <p className={styles.muted}>Run these on your computer. When the record is live, the TXT command prints the value above.</p>
            <CopyCell value={`nslookup -type=TXT ${domain.dns.verification.name}`} label="Command" />
            <CopyCell value={`dig +short TXT ${domain.dns.verification.name}`} label="Command" />
            {domain.dns.routing && <CopyCell value={`dig +short CNAME ${domain.dns.routing.name}`} label="Command" />}
            <a className={styles.textButton} href={`https://dnschecker.org/#TXT/${encodeURIComponent(domain.dns.verification.name)}`} target="_blank" rel="noreferrer noopener">
              <FiExternalLink aria-hidden /> Check worldwide propagation (dnschecker.org)
            </a>
          </details>

          <details className={styles.details}>
            <summary>
              <FiAlertTriangle aria-hidden /> Verification failing? Common causes
            </summary>
            <ul className={styles.troubles}>
              <li>
                <strong>The name was doubled.</strong> The provider added the domain to a full name you typed, so the record is at <span className={styles.mono}>{domain.dns.verification.name}.{zone}</span>. Use the Host part.
              </li>
              <li>
                <strong>Extra characters in the value.</strong> Paste it exactly: no spaces or line breaks. Quotes are only needed at Route 53.
              </li>
              <li>
                <strong>Another record is on the same name.</strong> Delete old A, AAAA or CNAME records for <span className={styles.mono}>{domain.domain}</span> before adding the CNAME.
              </li>
              <li>
                <strong>DNS hasn’t updated yet.</strong> Wait a few minutes and verify again. Lowering the TTL beforehand speeds up later changes.
              </li>
              <li>
                <strong>HTTPS stays pending.</strong> The CNAME must point straight here: turn off proxying (e.g. Cloudflare’s orange cloud), and if the domain has CAA records, they must allow the certificate authority the platform uses.
              </li>
            </ul>
          </details>
        </div>
      )}
    </div>
  );
}
