import { createHmac, timingSafeEqual } from 'crypto';

/** What Meta puts in a signed_request for the deauthorize and data-deletion callbacks (only the fields we use). */
export interface MetaSignedRequestPayload {
  algorithm: string;
  /** App-scoped Meta user id — the only thing used to find the affected connections. */
  user_id: string;
  issued_at?: number;
}

const MAX_SIGNED_REQUEST_LENGTH = 4096;

function base64UrlToBuffer(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * Verifies a Meta `signed_request` (`<base64url signature>.<base64url payload>`, HMAC-SHA256 of the payload part keyed
 * with the App Secret) and returns the payload, or null when ANYTHING is wrong. It never throws and never reveals why.
 */
export function parseSignedRequest(signedRequest: unknown, appSecret: string): MetaSignedRequestPayload | null {
  if (typeof signedRequest !== 'string' || !appSecret) return null;
  if (signedRequest.length < 10 || signedRequest.length > MAX_SIGNED_REQUEST_LENGTH) return null;
  const parts = signedRequest.split('.');
  if (parts.length !== 2) return null;
  const [encodedSignature, encodedPayload] = parts;
  const signature = base64UrlToBuffer(encodedSignature);
  const payloadBytes = base64UrlToBuffer(encodedPayload);
  if (!signature || !payloadBytes) return null;

  const expected = createHmac('sha256', appSecret).update(encodedPayload).digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;

  try {
    const payload = JSON.parse(payloadBytes.toString('utf8')) as Partial<MetaSignedRequestPayload>;
    if (String(payload.algorithm ?? '').toUpperCase() !== 'HMAC-SHA256') return null;
    const userId = typeof payload.user_id === 'string' || typeof payload.user_id === 'number' ? String(payload.user_id).trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) return null;
    return { algorithm: 'HMAC-SHA256', user_id: userId, issued_at: typeof payload.issued_at === 'number' ? payload.issued_at : undefined };
  } catch {
    return null;
  }
}
