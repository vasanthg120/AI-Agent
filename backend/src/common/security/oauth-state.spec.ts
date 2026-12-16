import { JwtService } from '@nestjs/jwt';
import { signOAuthState, verifyOAuthState } from './oauth-state';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';

// SECURITY_AUDIT.md H-1: Gmail/Outlook OAuth `state` values were plain
// {sub, organizationId} JWTs signed with JWT_SECRET. They travel through the
// provider's URLs, worked as bearer tokens against python-agent, and each
// callback accepted any token signed with the secret (another flow's state, a
// user's access token).

const jwt = new JwtService({ secret: 'oauth-state-spec-secret-0000000000000', signOptions: { expiresIn: '1d' } });

describe('OAuth state', () => {
  it('round-trips the claims of its own flow', () => {
    const state = signOAuthState(jwt, 'outlook-oauth', { sub: 'u1', organizationId: 'o1' });
    expect(verifyOAuthState<{ sub: string; organizationId: string }>(jwt, state, 'outlook-oauth')).toMatchObject({
      sub: 'u1',
      organizationId: 'o1',
      purpose: 'outlook-oauth',
    });
  });

  it('expires within ten minutes', () => {
    const claims = jwt.decode(signOAuthState(jwt, 'gmail-oauth', { sub: 'u1' })) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(600);
  });

  it("refuses another flow's state", () => {
    const gmail = signOAuthState(jwt, 'gmail-oauth', { sub: 'u1' });
    expect(() => verifyOAuthState(jwt, gmail, 'outlook-oauth')).toThrow();
    expect(() => verifyOAuthState(jwt, gmail, 'outlook-admin-consent')).toThrow();
  });

  it('refuses an access token or internal token used as a state', () => {
    const accessToken = jwt.sign({ sub: 'u1', organizationId: 'o1', email: 'a@example.com', jti: 'session' });
    const bridge = jwt.sign({ sub: 'u1', organizationId: 'o1' }, { expiresIn: '5m' });
    for (const token of [accessToken, bridge]) {
      expect(() => verifyOAuthState(jwt, token, 'outlook-admin-consent')).toThrow();
    }
  });

  it('refuses a forged or expired state', () => {
    const forged = new JwtService({ secret: 'another-secret-another-secret-000000' }).sign({ sub: 'u1', purpose: 'gmail-oauth' });
    expect(() => verifyOAuthState(jwt, forged, 'gmail-oauth')).toThrow();
    const expired = jwt.sign({ sub: 'u1', purpose: 'gmail-oauth' }, { expiresIn: -10 });
    expect(() => verifyOAuthState(jwt, expired, 'gmail-oauth')).toThrow();
  });

  it('is never accepted as a session by JwtStrategy', async () => {
    const strategy = Object.create(JwtStrategy.prototype) as JwtStrategy;
    const state = jwt.decode(signOAuthState(jwt, 'outlook-oauth', { sub: 'u1', organizationId: 'o1' }));
    await expect(strategy.validate(state as never)).rejects.toThrow();
  });
});
