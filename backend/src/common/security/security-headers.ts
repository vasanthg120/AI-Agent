import type { NextFunction, Request, Response } from 'express';

/**
 * Response headers for every API answer, set by the app itself so they hold
 * whether or not a proxy adds its own (deploy/nginx/haive.conf adds some for
 * the whole site; a custom-domain proxy, a direct call to the container or a
 * new proxy might not). No dependency: these are fixed values.
 *
 * Deliberately not set here: a Content-Security-Policy (the API serves JSON and
 * files, not pages; a `sandbox`/`default-src 'none'` policy on a PDF opened in
 * a tab can stop the browser's built-in viewer, and that was not tested) and
 * HSTS (decided by the TLS-terminating proxy, which knows whether HTTPS is in use).
 */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  // A file download is never sniffed into something executable (HTML, script).
  'X-Content-Type-Options': 'nosniff',
  // No API response may be framed (clickjacking); the app's own previews use blob URLs.
  'X-Frame-Options': 'DENY',
  // URLs of API calls (ids, search terms) don't leak to other sites.
  'Referrer-Policy': 'no-referrer',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) res.setHeader(name, value);
  next();
}
