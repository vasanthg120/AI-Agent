import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // recommended IV size for GCM
const KEY_LENGTH = 32; // AES-256
const SALT = 'haive-encryption-salt';

/**
 * AES-256-GCM field-level encryption for secrets stored at rest: OAuth
 * access/refresh tokens (Outlook, Gmail, Google Drive, OneDrive), integration
 * credentials, per-organization app client secrets, chat attachment text.
 *
 * Encoded as `iv:authTag:ciphertext` (all base64) in a single string, so it
 * drops into any existing `@Prop() someSecret: string` field with no schema
 * shape change. python-agent (app/encryption.py) reads and writes the same
 * format with the same keys.
 *
 * Keys (a keyring, so the key can be rotated without losing stored data):
 *  - primary: ENCRYPTION_KEY. Everything is encrypted with it.
 *  - ENCRYPTION_KEY_PREVIOUS (comma separated): earlier keys, only used to read.
 *  - the key derived from JWT_SECRET: what was used while ENCRYPTION_KEY was
 *    unset. Without ENCRYPTION_KEY it is the primary; with it, it stays
 *    readable so setting ENCRYPTION_KEY on an existing install loses nothing.
 * Decryption tries each key in that order; GCM's authentication tag makes a
 * wrong key fail, never return garbage. A value read with an older key is
 * re-encrypted with the primary the next time its owner writes it (token
 * refreshes do so automatically). See docs/security/SECURITY_CONFIGURATION.md.
 */
@Injectable()
export class EncryptionService {
  private readonly logger = new Logger(EncryptionService.name);
  private readonly key: Buffer;
  private readonly readKeys: Buffer[];

  constructor(config: ConfigService) {
    const derive = (secret: string) => scryptSync(secret, SALT, KEY_LENGTH);
    const configuredKey = (config.get<string>('encryptionKey') ?? '').trim();
    const jwtSecret = (config.get<string>('jwt.secret') ?? '').trim();
    const previous = String(config.get<string>('encryptionKeyPrevious') ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);

    if (configuredKey) {
      this.key = derive(configuredKey);
    } else if (jwtSecret) {
      // Still genuinely encrypted, but not independently rotatable from
      // JWT_SECRET: a leaked JWT secret would also expose stored credentials.
      const log = config.get<string>('nodeEnv') === 'production' ? 'error' : 'warn';
      this.logger[log](
        'ENCRYPTION_KEY not set — stored credentials are encrypted with a key derived from JWT_SECRET. Set a dedicated ENCRYPTION_KEY (existing data stays readable).',
      );
      this.key = derive(jwtSecret);
    } else {
      // Never a built-in fallback secret: that would be a key anyone can read in the source.
      throw new Error('Neither ENCRYPTION_KEY nor JWT_SECRET is set: refusing to encrypt with a built-in key.');
    }

    const ring = [this.key, ...previous.map(derive)];
    if (configuredKey && jwtSecret) ring.push(derive(jwtSecret));
    this.readKeys = ring.filter((k, i) => ring.findIndex((other) => other.equals(k)) === i);
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decrypt(payload: string): string {
    const [ivB64, authTagB64, ciphertextB64] = payload.split(':');
    if (!ivB64 || !authTagB64 || ciphertextB64 === undefined) {
      throw new Error('Malformed encrypted payload');
    }
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(authTagB64, 'base64');
    const ciphertext = Buffer.from(ciphertextB64, 'base64');
    for (const key of this.readKeys) {
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(authTag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        // Not this key: try the next one.
      }
    }
    throw new Error('Unable to decrypt: no configured key matches');
  }

  /** Whether a stored value is encrypted with the primary key (false: an older key; re-encrypt it). */
  isCurrent(payload: string): boolean {
    const [ivB64, authTagB64, ciphertextB64] = payload.split(':');
    if (!ivB64 || !authTagB64 || ciphertextB64 === undefined) return false;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
      decipher.update(Buffer.from(ciphertextB64, 'base64'));
      decipher.final();
      return true;
    } catch {
      return false;
    }
  }
}
