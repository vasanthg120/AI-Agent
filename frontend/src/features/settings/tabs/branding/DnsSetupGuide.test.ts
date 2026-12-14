import { describe, expect, it } from 'vitest';
import { hostPart, zoneOf } from './DnsSetupGuide';

describe('DNS host helpers', () => {
  it('finds the zone a hostname lives in', () => {
    expect(zoneOf('app.acme.com')).toBe('acme.com');
    expect(zoneOf('ai.portal.acme.co.uk')).toBe('acme.co.uk');
    expect(zoneOf('acme.com')).toBe('acme.com');
    expect(zoneOf('App.Acme.COM.')).toBe('acme.com');
  });

  it('gives the Host part DNS providers ask for', () => {
    expect(hostPart('_haive-verification.app.acme.com', 'acme.com')).toBe('_haive-verification.app');
    expect(hostPart('app.acme.co.uk', 'acme.co.uk')).toBe('app');
    expect(hostPart('acme.com', 'acme.com')).toBe('@');
  });
});
