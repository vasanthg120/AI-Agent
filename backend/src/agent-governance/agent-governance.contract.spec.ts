// What this service must share exactly with python-agent.

import { readFileSync } from 'fs';
import { join } from 'path';
import { periodKey } from './budget-governance.service';
import { canonical, sign } from './audit-trail.service';
import { GOVERNANCE_CATALOG } from './governance-catalog';
import { forLog } from './redaction';

const fixture = JSON.parse(
  readFileSync(join(__dirname, '../../../python-agent/tests/fixtures/governance_audit_contract.json'), 'utf8'),
);

describe('agent governance contracts', () => {
  it('hashes an audit record byte for byte as python-agent does', () => {
    const before = process.env.AUDIT_HMAC_SECRET;
    process.env.AUDIT_HMAC_SECRET = fixture.secret;
    try {
      expect(canonical(fixture.record)).toBe(fixture.canonical);
      expect(sign(canonical(fixture.record))).toBe(fixture.hash);
    } finally {
      if (before === undefined) delete process.env.AUDIT_HMAC_SECRET;
      else process.env.AUDIT_HMAC_SECRET = before;
    }
  });

  it('refuses a short audit secret', () => {
    const before = process.env.AUDIT_HMAC_SECRET;
    process.env.AUDIT_HMAC_SECRET = 'short';
    try {
      expect(() => sign('x')).toThrow(/32 characters/);
    } finally {
      if (before === undefined) delete process.env.AUDIT_HMAC_SECRET;
      else process.env.AUDIT_HMAC_SECRET = before;
    }
  });

  it('offers the catalog python-agent checks itself against', () => {
    const shared = JSON.parse(readFileSync(join(__dirname, 'governance-catalog.contract.json'), 'utf8'));
    expect(GOVERNANCE_CATALOG).toEqual(shared);
  });

  it('redacts credentials and masks addresses', () => {
    const text = 'Bearer abcdef123456789 password=hunter2 mongodb://u:p4ss@db 4111 1111 1111 1111 jane.doe@example.com';
    const result = forLog(text);
    for (const secret of ['abcdef123456789', 'hunter2', 'p4ss', '4111 1111', 'jane.doe@']) expect(result).not.toContain(secret);
    expect(result).toContain('j***@example.com');
  });

  it('keys a budget period in the organization’s time zone', () => {
    const lateUtc = new Date('2026-11-30T20:00:00Z');
    expect(periodKey('daily', lateUtc)).toBe('2026-11-30');
    expect(periodKey('daily', lateUtc, 'Asia/Kolkata')).toBe('2026-12-01');
    expect(periodKey('monthly', lateUtc, 'Asia/Kolkata')).toBe('2026-12');
    expect(periodKey('daily', lateUtc, 'Not/AZone')).toBe('2026-11-30');
    expect(periodKey('total', lateUtc)).toBe('total');
  });
});
