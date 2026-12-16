/**
 * Configuration checks run once at startup (main.ts). In production a setting
 * that makes every account forgeable stops the process; weaker problems are
 * logged loudly. Development is never stopped.
 *
 * Never logs a secret's value, only which setting is wrong.
 */

// Values that appear in this repository's examples and docs: anyone who has
// read the source knows them.
const KNOWN_PLACEHOLDERS = new Set([
  'change-me-to-a-long-random-string',
  'change-me',
  'changeme',
  'secret',
  'jwt-secret',
  'insecure-fallback-secret',
  'your-jwt-secret',
]);

const MIN_FATAL_LENGTH = 16;
const MIN_RECOMMENDED_LENGTH = 32;

export interface ConfigProblems {
  fatal: string[];
  warnings: string[];
}

export function productionConfigProblems(env: NodeJS.ProcessEnv): ConfigProblems {
  const fatal: string[] = [];
  const warnings: string[] = [];
  if ((env.NODE_ENV ?? 'development') !== 'production') return { fatal, warnings };

  const jwt = (env.JWT_SECRET ?? '').trim();
  if (!jwt) fatal.push('JWT_SECRET is not set.');
  else if (KNOWN_PLACEHOLDERS.has(jwt.toLowerCase())) fatal.push('JWT_SECRET is a placeholder value from the examples: anyone could sign tokens.');
  else if (jwt.length < MIN_FATAL_LENGTH) fatal.push(`JWT_SECRET is shorter than ${MIN_FATAL_LENGTH} characters.`);
  else if (jwt.length < MIN_RECOMMENDED_LENGTH) warnings.push(`JWT_SECRET is shorter than ${MIN_RECOMMENDED_LENGTH} characters; generate one with: openssl rand -hex 48`);

  const encryptionKey = (env.ENCRYPTION_KEY ?? '').trim();
  if (!encryptionKey) warnings.push('ENCRYPTION_KEY is not set: stored credentials are encrypted with a key derived from JWT_SECRET.');
  else if (KNOWN_PLACEHOLDERS.has(encryptionKey.toLowerCase())) fatal.push('ENCRYPTION_KEY is a placeholder value.');
  else if (encryptionKey === jwt) warnings.push('ENCRYPTION_KEY equals JWT_SECRET: they should be independent secrets.');

  for (const name of ['AUDIT_HMAC_SECRET', 'INTERNAL_EXECUTION_SECRET']) {
    const value = (env[name] ?? '').trim();
    if (value && value === jwt) warnings.push(`${name} equals JWT_SECRET: it should be an independent secret.`);
  }

  const origins = (env.CORS_ORIGIN ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (origins.length === 0) warnings.push('CORS_ORIGIN is not set: the default (http://localhost:5173) is used.');
  if (origins.some((o) => o === '*')) fatal.push('CORS_ORIGIN is "*": credentials would be sent to any site.');
  if (origins.some((o) => o.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o))) {
    warnings.push('CORS_ORIGIN contains a non-HTTPS origin.');
  }

  const mongo = env.MONGO_URI ?? '';
  if (mongo && !/@/.test(mongo) && !/^mongodb:\/\/(localhost|127\.0\.0\.1|mongo)(:\d+)?\//.test(mongo)) {
    warnings.push('MONGO_URI has no credentials and is not a local/private host.');
  }
  return { fatal, warnings };
}
