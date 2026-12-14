import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { CustomDomain } from '@/features/branding/types';
import { DomainHealth, SslBadge, daysUntil } from './DomainHealth';

const base: CustomDomain = {
  id: 'd1',
  domain: 'voltech.pantheras.io',
  verificationStatus: 'verified',
  sslStatus: 'provisioning',
  isPrimary: false,
  verifiedAt: '2026-12-14T10:00:00Z',
  routingStatus: 'ok',
  serving: true,
  sslNames: ['pollen.haive.tech'],
  dns: {
    verification: { type: 'TXT', name: '_haive-verification.voltech.pantheras.io', value: 'haive-verification=x' },
    routing: { type: 'CNAME', name: 'voltech.pantheras.io', value: 'pollen.haive.tech' },
  },
};

describe('DomainHealth', () => {
  it('shows each status, and the wrong certificate that was presented', () => {
    render(<DomainHealth domain={base} />);
    expect(screen.getByText('Verified')).toBeInTheDocument();
    expect(screen.getByText('Points at the platform')).toBeInTheDocument();
    expect(screen.getByText('Provisioning')).toBeInTheDocument();
    expect(screen.getByText('No certificate for this name yet')).toBeInTheDocument();
    expect(screen.getByText('pollen.haive.tech')).toBeInTheDocument();
  });

  it('says why a domain isn’t served', () => {
    render(<DomainHealth domain={{ ...base, serving: false, servingReason: 'The organization’s plan doesn’t include custom domains, so no certificate is issued.' }} />);
    expect(screen.getByText(/plan doesn’t include custom domains/)).toBeInTheDocument();
  });

  it('shows the expiry of an active certificate', () => {
    const expires = new Date(Date.now() + 40 * 86_400_000).toISOString();
    render(<DomainHealth domain={{ ...base, sslStatus: 'active', sslExpiresAt: expires, sslIssuer: "Let's Encrypt YE1" }} />);
    expect(screen.getByText(/days left/)).toBeInTheDocument();
    expect(screen.getByText(/Issued by Let's Encrypt/)).toBeInTheDocument();
  });
});

describe('SslBadge', () => {
  it('labels all five certificate states', () => {
    for (const [status, text] of [
      ['pending', 'Certificate pending'],
      ['provisioning', 'Certificate provisioning'],
      ['active', 'HTTPS active'],
      ['failed', 'Certificate failed'],
      ['expired', 'Certificate expired'],
    ] as const) {
      const { unmount } = render(<SslBadge status={status} />);
      expect(screen.getByText(text)).toBeInTheDocument();
      unmount();
    }
  });
});

describe('daysUntil', () => {
  it('counts whole days, negative once past', () => {
    const now = Date.parse('2026-12-14T00:00:00Z');
    expect(daysUntil('2026-12-24T00:00:00Z', now)).toBe(10);
    expect(daysUntil('2026-12-10T00:00:00Z', now)).toBe(-4);
    expect(daysUntil(undefined, now)).toBeUndefined();
  });
});
