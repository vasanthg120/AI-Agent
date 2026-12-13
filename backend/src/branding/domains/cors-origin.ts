// The CORS origin check for the REST API: the configured CORS_ORIGIN exactly as
// before, plus any origin CustomDomainService vouches for. A custom domain only
// widens which browser pages may call the API — every request is still
// authenticated and authorized on its own; CORS is not an access control.

type OriginCallback = (err: Error | null, allow?: boolean | string) => void;

export interface OriginAllowList {
  isAllowedOrigin(origin: string): Promise<boolean>;
}

export function corsOriginCallback(configured: string | undefined, domains: OriginAllowList) {
  const fixed = (configured ?? '').trim();
  return (origin: string | undefined, callback: OriginCallback): void => {
    // Non-browser clients (curl, server-to-server, same-origin) send no Origin.
    if (!origin) return callback(null, true);
    if (fixed === '*' || origin === fixed) return callback(null, origin);
    domains
      .isAllowedOrigin(origin)
      .then((allowed) => callback(null, allowed ? origin : false))
      .catch(() => callback(null, false));
  };
}
