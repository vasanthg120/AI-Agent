import { ConfigService } from '@nestjs/config';
import { EncryptionService } from './encryption.service';

// Key handling of the at-rest encryption used for OAuth tokens and integration
// credentials (SECURITY_AUDIT.md H-4): no built-in key, rotation without data
// loss, and tamper detection.

function service(values: Record<string, string | undefined>): EncryptionService {
  return new EncryptionService({ get: (key: string) => values[key] } as unknown as ConfigService);
}

const JWT = 'jwt-secret-jwt-secret-jwt-secret-0001';
const KEY_A = 'encryption-key-A-encryption-key-A-0001';
const KEY_B = 'encryption-key-B-encryption-key-B-0001';

describe('EncryptionService key handling', () => {
  it('round-trips and never stores plaintext', () => {
    const svc = service({ encryptionKey: KEY_A, 'jwt.secret': JWT });
    const sealed = svc.encrypt('refresh-token-123');
    expect(sealed).not.toContain('refresh-token-123');
    expect(sealed.split(':')).toHaveLength(3);
    expect(svc.decrypt(sealed)).toBe('refresh-token-123');
    // A fresh IV each time: equal plaintexts never give equal ciphertexts.
    expect(svc.encrypt('same')).not.toBe(svc.encrypt('same'));
  });

  it('refuses to start without any key (no built-in fallback secret)', () => {
    expect(() => service({})).toThrow(/refusing to encrypt with a built-in key/);
  });

  it('keeps data written under the JWT-derived fallback readable once ENCRYPTION_KEY is set', () => {
    const before = service({ 'jwt.secret': JWT });
    const legacy = before.encrypt('legacy-token');
    const after = service({ encryptionKey: KEY_A, 'jwt.secret': JWT });
    expect(after.decrypt(legacy)).toBe('legacy-token');
    expect(after.isCurrent(legacy)).toBe(false);
    expect(after.isCurrent(after.encrypt('x'))).toBe(true);
  });

  it('rotates: the new key encrypts, a previous key still decrypts, an unknown key does not', () => {
    const old = service({ encryptionKey: KEY_A, 'jwt.secret': JWT });
    const sealedWithA = old.encrypt('token-under-A');
    const rotated = service({ encryptionKey: KEY_B, encryptionKeyPrevious: KEY_A, 'jwt.secret': JWT });
    expect(rotated.decrypt(sealedWithA)).toBe('token-under-A');
    const sealedWithB = rotated.encrypt('new');
    expect(() => service({ encryptionKey: KEY_A, 'jwt.secret': JWT }).decrypt(sealedWithB)).toThrow(/no configured key matches/);
    const withoutPrevious = service({ encryptionKey: KEY_B, 'jwt.secret': JWT });
    expect(() => withoutPrevious.decrypt(sealedWithA)).toThrow(/no configured key matches/);
  });

  it('detects tampering (GCM authentication)', () => {
    const svc = service({ encryptionKey: KEY_A, 'jwt.secret': JWT });
    const [iv, tag, data] = svc.encrypt('secret-value').split(':');
    const flipped = Buffer.from(data, 'base64');
    flipped[0] ^= 0xff;
    expect(() => svc.decrypt(`${iv}:${tag}:${flipped.toString('base64')}`)).toThrow();
    expect(() => svc.decrypt('not-encrypted')).toThrow(/Malformed/);
  });
});
