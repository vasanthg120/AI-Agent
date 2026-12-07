// Startup, shutdown, Redis unavailable and reconnect, over real sockets. The
// "unavailable" and "reconnect" cases need no Redis server. The cases that need
// one are SKIPPED (shown as skipped) unless REDIS_TEST_URL names a THROWAWAY one.

import { createServer, Server, Socket } from 'net';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisCacheService } from './redis-cache.service';

const REAL = process.env.REDIS_TEST_URL ?? '';
const itWithRedis = REAL ? it : it.skip;

const service = (url: string) => new RedisCacheService({ get: () => url } as unknown as ConfigService);
const clientOf = (cache: RedisCacheService) => (cache as unknown as { client: import('ioredis').default }).client;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await pause(20);
  }
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Answers every command with +OK, which is enough to become ready. */
function fakeRedis(port: number): Promise<{ server: Server; sockets: Set<Socket>; connections: () => number }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      // One reply per command, by its name (the first item of each array).
      for (const [, name] of data.toString().matchAll(/\*\d+\r\n\$\d+\r\n([A-Za-z]+)\r\n/g)) {
        socket.write(name.toLowerCase() === 'info' ? '$13\r\nloading:0\r\n\r\n\r\n' : '+OK\r\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, sockets, connections: () => connections })));
}

describe('RedisCacheService lifecycle', () => {
  it('with Redis unavailable, fails open and shutdown stops reconnecting', async () => {
    const cache = service(`redis://127.0.0.1:${await closedPort()}`);
    await expect(cache.get('k')).resolves.toBeNull();
    await expect(cache.set('k', 1, 5)).resolves.toBeUndefined();
    await expect(cache.del('k')).resolves.toBeUndefined();

    // Down long enough to be waiting between two reconnect attempts.
    await until(() => clientOf(cache).status === 'reconnecting');
    let attempts = 0;
    for (const event of ['connecting', 'reconnecting']) clientOf(cache).on(event, () => (attempts += 1));
    await cache.onModuleDestroy();
    await pause(1500);
    expect(attempts).toBe(0);
    await expect(cache.get('k')).resolves.toBeNull(); // answers at once, never queued
  });

  it('shuts down at once while still connecting', async () => {
    const cache = service(`redis://127.0.0.1:${await closedPort()}`);
    await cache.onModuleDestroy();
    await until(() => clientOf(cache).status === 'end');
    await expect(cache.get('k')).resolves.toBeNull();
    await expect(cache.onModuleDestroy()).resolves.toBeUndefined(); // twice is safe
  });

  it('reconnects when Redis comes back, and not after shutdown', async () => {
    const port = await closedPort();
    const first = await fakeRedis(port);
    const cache = service(`redis://127.0.0.1:${port}`);
    await until(() => clientOf(cache).status === 'ready');

    first.sockets.forEach((s) => s.destroy());
    await new Promise((resolve) => first.server.close(resolve));
    await until(() => clientOf(cache).status !== 'ready');

    const second = await fakeRedis(port);
    await until(() => clientOf(cache).status === 'ready');

    await cache.onModuleDestroy();
    await until(() => clientOf(cache).status === 'end');
    const seen = second.connections();
    await pause(500);
    expect(second.connections()).toBe(seen);
    second.sockets.forEach((s) => s.destroy());
    await new Promise((resolve) => second.server.close(resolve));
  });

  itWithRedis('stores, reads and deletes against a real Redis, then closes', async () => {
    const cache = service(REAL);
    const key = `p61:${process.pid}`;
    await cache.set(key, { a: 1 }, 30);
    await expect(cache.get(key)).resolves.toEqual({ a: 1 });
    await cache.del(key);
    await expect(cache.get(key)).resolves.toBeNull();
    await cache.onModuleDestroy();
    await until(() => clientOf(cache).status === 'end');
  });
});

// Redis not running (local development): the cache must step aside at once —
// no request waiting on reconnects (each cached read used to take 0.5–1+ s) —
// and say so once, not every two seconds with an empty message.
describe('RedisCacheService without a Redis', () => {
  let service: RedisCacheService;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // A port nothing listens on.
    service = new RedisCacheService({ get: () => 'redis://:secret@127.0.0.1:6390/0' } as never);
  });

  afterAll(() => {
    service.onModuleDestroy();
    warn.mockRestore();
  });

  it('reads come back at once as a miss, writes are skipped quietly — nothing waits on a reconnect', async () => {
    await new Promise((r) => setTimeout(r, 600)); // let it fail to connect a few times
    // Not a stopwatch (a busy machine makes any time limit flaky): no command is even sent while
    // Redis is away, so none can sit in a queue waiting for it.
    const client = (service as unknown as { client: Record<string, (...args: unknown[]) => unknown> }).client;
    const sent = ['get', 'set', 'del'].map((name) => jest.spyOn(client, name));
    expect(await service.get('anything')).toBeNull();
    expect(await service.get('anything-else')).toBeNull();
    await expect(service.set('k', { a: 1 }, 60)).resolves.toBeUndefined();
    await expect(service.del('k')).resolves.toBeUndefined();
    for (const spy of sent) expect(spy).not.toHaveBeenCalled();
    sent.forEach((spy) => spy.mockRestore());
  });

  it('says so once, in words, without the password', async () => {
    await new Promise((r) => setTimeout(r, 1200)); // more failed reconnects
    const messages = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('Redis cache'));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/Redis cache unavailable \((ECONNREFUSED|connect ECONNREFUSED[^)]*)\) at 127\.0\.0\.1:6390 — carrying on without the cache/);
    expect(messages[0]).not.toMatch(/secret/);
  });
});
