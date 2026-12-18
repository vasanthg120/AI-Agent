/**
 * Where the browser is sent after Meta's OAuth callback: the validated app (frontend) URL — never a raw CORS_ORIGIN, which
 * may hold several comma-separated origins. Returns '' (a same-host relative redirect) when nothing valid is configured.
 * `http` is accepted only for localhost and only outside production.
 */
export function resolveFrontendUrl(appUrl: string | undefined, corsOrigin: string | undefined, nodeEnv: string | undefined): string {
  const candidates = [appUrl ?? '', ...(corsOrigin ?? '').split(',')].map((c) => c.trim()).filter(Boolean);
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      const secure = url.protocol === 'https:';
      const localDev = url.protocol === 'http:' && nodeEnv !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
      if (secure || localDev) return url.origin + url.pathname.replace(/\/+$/, '');
    } catch {
      // not a URL — try the next candidate
    }
  }
  return '';
}
