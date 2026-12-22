import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { findOperatorKey, queryOperatorGuard } from './query-operator-guard';

// Real Express query parsing (the same `qs` the app uses), over real HTTP.
describe('queryOperatorGuard (MongoDB operator injection through query strings)', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(queryOperatorGuard);
    app.get('/echo', (req, res) => res.json(req.query));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const get = (qs: string) => fetch(`${base}/echo?${qs}`);

  it.each([
    'status[$ne]=won',
    'email[$regex]=.*',
    'ownerId[$in][]=a&ownerId[$in][]=b',
    'filter[deep][$gt]=0',
    '$where=1',
  ])('refuses %s', async (qs) => {
    const res = await get(qs);
    expect(res.status).toBe(400);
  });

  it.each(['status=won&page=2', 'ids[]=a&ids[]=b', 'range[from]=2026-01-01&range[to]=2026-02-01', 'search=%24100%20deal'])(
    'lets ordinary query strings through: %s',
    async (qs) => {
      const res = await get(qs);
      expect(res.status).toBe(200);
    },
  );

  it('a "$" inside a value (not a key) is fine', () => {
    expect(findOperatorKey({ search: '$100' })).toBeNull();
    expect(findOperatorKey({ a: { b: ['$x'] } })).toBeNull();
    expect(findOperatorKey({ a: { $gt: 1 } })).toBe('$gt');
  });
});
