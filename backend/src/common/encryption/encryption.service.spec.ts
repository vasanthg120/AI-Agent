import { ConfigService } from '@nestjs/config';
import { EncryptionService } from './encryption.service';

const svc = (values: Record<string, string>) => new EncryptionService({ get: (k: string) => values[k] } as unknown as ConfigService);

describe('EncryptionService key strategy', () => {
  it('still reads data written under the JWT-derived key after ENCRYPTION_KEY is introduced', () => {
    const legacy = svc({ 'jwt.secret': 'jwt-secret-x' }).encrypt('zoho-refresh-token');
    const upgraded = svc({ 'jwt.secret': 'jwt-secret-x', encryptionKey: 'dedicated-key' });
    expect(upgraded.decrypt(legacy)).toBe('zoho-refresh-token');
  });

  it('writes new data with the dedicated key only (not readable by a JWT-only service)', () => {
    const upgraded = svc({ 'jwt.secret': 'jwt-secret-x', encryptionKey: 'dedicated-key' });
    const fresh = upgraded.encrypt('new-secret');
    expect(upgraded.decrypt(fresh)).toBe('new-secret');
    expect(() => svc({ 'jwt.secret': 'jwt-secret-x' }).decrypt(fresh)).toThrow();
  });

  it('reads data from a rotated-out key listed in ENCRYPTION_KEY_PREVIOUS', () => {
    const old = svc({ 'jwt.secret': 'j', encryptionKey: 'old-key' }).encrypt('v');
    expect(svc({ 'jwt.secret': 'j', encryptionKey: 'new-key', encryptionKeyPrevious: 'old-key' }).decrypt(old)).toBe('v');
    expect(() => svc({ 'jwt.secret': 'j', encryptionKey: 'new-key' }).decrypt(old)).toThrow();
  });

  it('rejects tampered or malformed payloads', () => {
    const s = svc({ 'jwt.secret': 'j', encryptionKey: 'k' });
    expect(() => s.decrypt('bad')).toThrow();
    const [iv, tag, ct] = s.encrypt('abc').split(':');
    expect(() => s.decrypt(`${iv}:${tag}:${Buffer.from('zzzz').toString('base64')}`)).toThrow();
    expect(ct.length).toBeGreaterThan(0);
  });
});
