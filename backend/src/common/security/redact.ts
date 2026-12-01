// The one place error text is made safe before it is stored, exported or
// logged. Applies with agent monitoring and governance on or off. The rules
// mirror python-agent/app/observability/redaction.py, and both are held to
// redaction-cases.contract.json beside this file.
//
// Three strengths:
// * scrubSecrets: credentials and card numbers. For logs, and for a stored
//   diagnostic a person is later shown.
// * scrub: that, plus email addresses and phone numbers. For monitoring records.
// * forClient: only values that can't be anything but a credential, so an
//   ordinary message a person reads is left exactly as it was.
//
// Deliberately separate from agent-governance/redaction.ts: the audit trail's
// rules are part of its signed cross-service contract and are not changed here.

export const REDACTED = '[redacted]';

// Redaction runs before a caller shortens its text, so a secret can't be cut in
// half and slip through. Beyond this, text is dropped before it is examined.
const MAX_INPUT = 200_000;

// Recognisable by their own shape. Every repeat has an upper bound: error text
// comes from outside and must not make this slow.
const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,8000}?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$(?![\s\S]))/g,
  /\bsk-(?:ant|proj|or|lf|svcacct)-[A-Za-z0-9_-]{12,}/g,
  /\bsk-[A-Za-z0-9]{20,}/g,
  /\bpk-lf-[A-Za-z0-9_-]{12,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g,
  /\bwhsec_[A-Za-z0-9]{16,}/g,
  /\bgsk_[A-Za-z0-9]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bpat_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{8,2000}/g,
];
// user:password@ in any connection string or URL. The host stays.
const URL_CREDENTIALS = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^/\s:@"']{0,256}:[^/\s"']{1,256}@/g;
const BEARER = /\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const QUERY_SECRET =
  /([?&](?:key|api_key|apikey|token|access_token|refresh_token|client_secret|password|sig|signature|code)=)[^&\s"']{1,4000}/gi;
// name = value, name: value and "name": "value", where the name says it is a
// credential. The match begins at the word the name ENDS in (whatever comes
// before it is left in place), so "max_tokens" is not one.
const ASSIGNMENT =
  /(?=[acpst])(password|passwd|passphrase|pwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|secret[_-]?key|access[_-]?key)(["']?\s{0,4}[:=]\s{0,4})("[^"\r\n]{1,4000}"|'[^'\r\n]{1,4000}'|(?:(?:bearer|basic|token)\s+)?[^\s,;&"'}\])]{1,4000})/gi;
const CARD = /(?<![\w.])\d(?:[ -]?\d){12,18}(?![\w.])/g;
const EMAIL = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{0,63}@([A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24})\b/g;
// International form only: a bare run of digits is far more often an id.
const PHONE = /(?<![\w+])\+\d(?:[ \-().]{0,2}\d){7,14}(?!\w)/g;

/** The Luhn check, so timestamps and record numbers aren't taken for cards. */
function isCard(digits: string): boolean {
  let total = 0;
  for (let index = 0; index < digits.length; index++) {
    const value = Number(digits[digits.length - 1 - index]) * (index % 2 ? 2 : 1);
    total += value > 9 ? value - 9 : value;
  }
  return total % 10 === 0;
}

/** Whether a value is plainly a credential rather than a word about one. */
function looksSecret(value: string): boolean {
  const bare = value.replace(/^["']+|["']+$/g, '');
  return bare.length >= 8 && !bare.includes(' ') && !/^[A-Za-z]+$/.test(bare);
}

function assignment(strict: boolean) {
  return (match: string, name: string, separator: string, value: string): string => {
    if (value.includes(REDACTED)) return match;
    const bare = value.replace(/^["']+|["']+$/g, '');
    if (['none', 'null', 'undefined', 'true', 'false', ''].includes(bare.toLowerCase())) return match;
    const scheme = /^(?:bearer|basic|token)\s+(.*)/i.exec(bare);
    if (strict && !looksSecret(scheme ? scheme[1] : value)) return match;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    return `${name}${separator}${quote}${REDACTED}${quote}`;
  };
}

function credentials(text: string, strict: boolean): string {
  let value = text;
  for (const pattern of SHAPES) value = value.replace(pattern, REDACTED);
  return value
    .replace(URL_CREDENTIALS, `$1${REDACTED}@`)
    .replace(BEARER, (match, scheme: string, space: string, token: string) =>
      strict && !looksSecret(token) ? match : `${scheme}${space}${REDACTED}`,
    )
    .replace(QUERY_SECRET, `$1${REDACTED}`)
    .replace(ASSIGNMENT, assignment(strict));
}

function asText(value: unknown): string {
  try {
    return String(value ?? '').slice(0, MAX_INPUT);
  } catch {
    return REDACTED;
  }
}

/** Credentials and card numbers removed. */
export function scrubSecrets(text: unknown): string {
  return credentials(asText(text), false).replace(CARD, (match) => (isCard(match.replace(/\D/g, '')) ? REDACTED : match));
}

/** For monitoring records: also masks email addresses and phone numbers. */
export function scrub(text: unknown, limit?: number): string {
  const value = scrubSecrets(text).replace(EMAIL, '$1***@$2').replace(PHONE, REDACTED);
  return limit === undefined ? value : value.slice(0, limit);
}

/** For a message a person reads: unchanged unless it holds a credential. */
export function forClient(text: unknown): string {
  return credentials(asText(text), true);
}

/** An error response body, with forClient applied to its text. Returns the very
 * same value when nothing needed removing. */
export function forClientBody<T>(body: T, depth = 0): T {
  if (typeof body === 'string') {
    const cleaned = forClient(body);
    return (cleaned === body.slice(0, MAX_INPUT) ? body : cleaned) as T;
  }
  if (depth > 6 || body === null || typeof body !== 'object') return body;
  if (Array.isArray(body)) {
    const items = body.map((item) => forClientBody(item, depth + 1));
    return (items.some((item, i) => item !== body[i]) ? items : body) as T;
  }
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) return body;
  const entries = Object.entries(body).map(([key, value]) => [key, value, forClientBody(value, depth + 1)] as const);
  return (entries.some(([, before, after]) => before !== after)
    ? Object.fromEntries(entries.map(([key, , after]) => [key, after]))
    : body) as T;
}
