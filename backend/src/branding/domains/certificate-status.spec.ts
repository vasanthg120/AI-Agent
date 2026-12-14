import {
  ACTIVE_RECHECK_MS,
  FAILED_RECHECK_MS,
  PROVISIONING_BACKOFF_MS,
  classifyProbe,
  coversName,
  describeTlsProblem,
} from './certificate-status';

const NOW = new Date('2026-12-14T12:00:00Z');
const DAY = 86_400_000;
const inDays = (n: number) => new Date(NOW.getTime() + n * DAY);

describe('classifyProbe', () => {
  it('a trusted certificate in date is active, checked again in a day', () => {
    const c = classifyProbe({ ok: true, validTo: inDays(80) }, 'app.acme.com', 3, NOW);
    expect(c).toMatchObject({ status: 'active', attempts: 0, error: undefined });
    expect(c.nextCheckAt.getTime() - NOW.getTime()).toBe(ACTIVE_RECHECK_MS);
  });

  it('an active certificate that should have been renewed already carries a warning', () => {
    const c = classifyProbe({ ok: true, validTo: inDays(5) }, 'app.acme.com', 0, NOW);
    expect(c.status).toBe('active');
    expect(c.error).toMatch(/hasn’t been renewed/);
    expect(c.nextCheckAt.getTime() - NOW.getTime()).toBeLessThan(ACTIVE_RECHECK_MS);
  });

  // The production incident: the platform's certificate answered for the custom name.
  it('another name’s certificate is provisioning, with the presented name in the error', () => {
    const c = classifyProbe(
      { ok: false, code: 'ERR_TLS_CERT_ALTNAME_INVALID', names: ['pollen.haive.tech'], validTo: inDays(30) },
      'voltech.pantheras.io',
      0,
      NOW,
    );
    expect(c.status).toBe('provisioning');
    expect(c.attempts).toBe(1);
    expect(c.error).toContain('pollen.haive.tech');
    expect(c.error).toContain('voltech.pantheras.io');
    expect(c.nextCheckAt.getTime() - NOW.getTime()).toBe(PROVISIONING_BACKOFF_MS[0]);
  });

  it('backs off while provisioning, then fails and keeps re-checking slowly', () => {
    const fail = { ok: false, code: 'ECONNRESET' };
    let attempts = 0;
    const delays: number[] = [];
    for (let i = 0; i < PROVISIONING_BACKOFF_MS.length; i++) {
      const c = classifyProbe(fail, 'a.example.com', attempts, NOW);
      expect(c.status).toBe('provisioning');
      delays.push(c.nextCheckAt.getTime() - NOW.getTime());
      attempts = c.attempts;
    }
    expect(delays).toEqual(PROVISIONING_BACKOFF_MS);
    const failed = classifyProbe(fail, 'a.example.com', attempts, NOW);
    expect(failed.status).toBe('failed');
    expect(failed.nextCheckAt.getTime() - NOW.getTime()).toBe(FAILED_RECHECK_MS);
  });

  it('an expired certificate for the name is expired, not provisioning', () => {
    expect(classifyProbe({ ok: false, code: 'CERT_HAS_EXPIRED', validTo: inDays(-1) }, 'a.example.com', 0, NOW).status).toBe('expired');
    expect(classifyProbe({ ok: true, validTo: inDays(-1), names: ['a.example.com'] }, 'a.example.com', 0, NOW).status).toBe('expired');
  });

  it('an expired certificate for a different name is still a missing certificate', () => {
    const c = classifyProbe({ ok: false, code: 'ERR_TLS_CERT_ALTNAME_INVALID', validTo: inDays(-1), names: ['other.com'] }, 'a.example.com', 0, NOW);
    expect(c.status).toBe('provisioning');
  });

  it('a self-signed certificate is never active', () => {
    const c = classifyProbe({ ok: false, code: 'DEPTH_ZERO_SELF_SIGNED_CERT', names: ['a.example.com'], validTo: inDays(300) }, 'a.example.com', 0, NOW);
    expect(c.status).toBe('provisioning');
    expect(c.error).toMatch(/self-signed/);
  });
});

describe('coversName', () => {
  it('matches exact names and single-label wildcards only', () => {
    expect(coversName(['App.Acme.com'], 'app.acme.com')).toBe(true);
    expect(coversName(['*.acme.com'], 'app.acme.com')).toBe(true);
    expect(coversName(['*.acme.com'], 'a.b.acme.com')).toBe(false);
    expect(coversName(['*.acme.com'], 'acme.com')).toBe(false);
    expect(coversName(['pollen.haive.tech'], 'voltech.pantheras.io')).toBe(false);
    expect(coversName(undefined, 'a.com')).toBe(false);
  });
});

describe('describeTlsProblem', () => {
  it('says what to do for each failure', () => {
    expect(describeTlsProblem({ ok: false, code: 'ECONNREFUSED' }, 'a.com')).toMatch(/port 443/);
    expect(describeTlsProblem({ ok: false, code: 'ENOTFOUND' }, 'a.com')).toMatch(/CNAME/);
    expect(describeTlsProblem({ ok: false, code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' }, 'a.com')).toMatch(/declined/);
    expect(describeTlsProblem({ ok: false, code: 'SOMETHING', error: 'raw' }, 'a.com')).toBe('raw');
  });
});
