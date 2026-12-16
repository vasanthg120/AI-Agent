import type { NextFunction, Request, Response } from 'express';

/**
 * Refuses a query string that smuggles a MongoDB operator.
 *
 * Express parses `?status[$ne]=x` into `{ status: { $ne: 'x' } }`. A route
 * that reads `@Query('status') status: string` gets that object despite its
 * TypeScript type (the type isn't checked at runtime unless a DTO is), and a
 * filter built from it becomes `{ status: { $ne: 'x' } }`: an operator
 * injection that can widen what a query returns. The API has hundreds of such
 * named query parameters, so this one check covers all of them: no query key,
 * at any depth, may start with `$`. Ordinary arrays and nested values still
 * pass; no route of this API uses a `$` key in its query string.
 *
 * Request bodies are not checked here: they go through DTO validation
 * (ValidationPipe, whitelist + forbidNonWhitelisted), and some webhooks
 * legitimately carry arbitrary JSON keys.
 */
const MAX_DEPTH = 8;

export function findOperatorKey(value: unknown, depth = 0): string | null {
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key.startsWith('$')) return key;
    const nested = findOperatorKey(child, depth + 1);
    if (nested) return nested;
  }
  return null;
}

export function queryOperatorGuard(req: Request, res: Response, next: NextFunction): void {
  if (findOperatorKey(req.query)) {
    res.status(400).json({ statusCode: 400, message: 'Query parameters may not contain operators.', error: 'Bad Request' });
    return;
  }
  next();
}
