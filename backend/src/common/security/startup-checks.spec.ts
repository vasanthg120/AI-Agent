import { productionConfigProblems } from './startup-checks';
import { API_SECURITY_HEADERS, securityHeaders } from './security-headers';

const STRONG = 'a'.repeat(40) + 'b'.repeat(20);

describe('production configuration checks', () => {
  const prod = (extra: Record<string, string>) =>
    productionConfigProblems({ NODE_ENV: 'production', CORS_ORIGIN: 'https://app.example.com', ENCRYPTION_KEY: 'k'.repeat(64), ...extra });

  it('never stops development', () => {
    expect(productionConfigProblems({ NODE_ENV: 'development', JWT_SECRET: 'x' }).fatal).toEqual([]);
  });

  it('stops production on a missing, placeholder or very short JWT secret', () => {
    expect(prod({}).fatal.join()).toMatch(/JWT_SECRET is not set/);
    expect(prod({ JWT_SECRET: 'change-me-to-a-long-random-string' }).fatal.join()).toMatch(/placeholder/);
    expect(prod({ JWT_SECRET: 'short' }).fatal.join()).toMatch(/shorter than 16/);
    expect(prod({ JWT_SECRET: STRONG }).fatal).toEqual([]);
  });

  it('warns on a medium-length secret, a missing ENCRYPTION_KEY and reused secrets', () => {
    expect(prod({ JWT_SECRET: 'x'.repeat(20) }).warnings.join()).toMatch(/shorter than 32/);
    const noKey = productionConfigProblems({ NODE_ENV: 'production', JWT_SECRET: STRONG, CORS_ORIGIN: 'https://a.example.com' });
    expect(noKey.warnings.join()).toMatch(/ENCRYPTION_KEY is not set/);
    expect(prod({ JWT_SECRET: STRONG, ENCRYPTION_KEY: STRONG }).warnings.join()).toMatch(/equals JWT_SECRET/);
    expect(prod({ JWT_SECRET: STRONG, AUDIT_HMAC_SECRET: STRONG }).warnings.join()).toMatch(/AUDIT_HMAC_SECRET equals/);
  });

  it('stops production on a wildcard CORS origin, warns on plain http', () => {
    expect(prod({ JWT_SECRET: STRONG, CORS_ORIGIN: '*' }).fatal.join()).toMatch(/CORS_ORIGIN is "\*"/);
    expect(prod({ JWT_SECRET: STRONG, CORS_ORIGIN: 'http://app.example.com' }).warnings.join()).toMatch(/non-HTTPS/);
  });

  it('never puts a secret value in a message', () => {
    const { fatal, warnings } = prod({ JWT_SECRET: 'x'.repeat(20) + 'SECRETVALUE', ENCRYPTION_KEY: 'changeme' });
    expect([...fatal, ...warnings].join()).not.toMatch(/SECRETVALUE|changeme/);
  });
});

describe('API security headers', () => {
  it('sets every header on every response', () => {
    const set: Record<string, string> = {};
    const next = jest.fn();
    securityHeaders({} as never, { setHeader: (k: string, v: string) => (set[k] = v) } as never, next);
    expect(set).toEqual(API_SECURITY_HEADERS);
    expect(set['X-Content-Type-Options']).toBe('nosniff');
    expect(set['X-Frame-Options']).toBe('DENY');
    expect(next).toHaveBeenCalled();
  });
});
