// A mock's rate limit for each client, path or header value, a quota that never comes back, and the passwords of
// database addresses in what is shown.
import { describe, expect, it } from 'vitest';
import { MockRateLimiter, describeMockFaults, parseMockFaults, parseSimulation, startMockServer, type Collection } from '../../packages/core/src/index.js';
import { rateLimitBucket } from '../../packages/core/src/mock/mock-faults.js';
import { redactDbUrl } from '../../packages/core/src/runner/db-datasets.js';
import { rateLimitOf } from '../../packages/shared/src/index.js';

const shop = {
  schemaVersion: '1.0',
  id: 'c',
  name: 'Shop',
  version: 1,
  variables: [],
  updatedAt: '',
  items: ['/pets', '/orders'].map((path) => ({ kind: 'http', id: path, name: path, request: { method: 'GET', url: `{{baseUrl}}${path}` }, examples: [{ id: `e${path}`, name: 'ok', status: 200, headers: [], body: '[]' }] })),
} as unknown as Collection;

describe('a limit for each, and a quota, as they are written', () => {
  it.each([
    ['5/10s per client', { requests: 5, windowSeconds: 10, per: 'client' }],
    ['60 per minute per path', { requests: 60, windowSeconds: 60, per: 'path' }],
    ['60 per Client', { requests: 60, windowSeconds: 60, per: 'client' }],
    ['5/10s per header X-Tenant', { requests: 5, windowSeconds: 10, per: 'header x-tenant' }],
    ['5/10s per header:X-Tenant', { requests: 5, windowSeconds: 10, per: 'header x-tenant' }],
    ['100 total', { requests: 100, total: true }],
    ['100 in total per client', { requests: 100, total: true, per: 'client' }],
  ])('%s', (text, limit) => {
    expect(parseMockFaults({ rateLimit: text })).toEqual({ rateLimit: limit });
    expect(parseMockFaults({ rateLimit: limit })).toEqual({ rateLimit: limit });
  });

  it.each(['5/10s per user', '5/10s per header', '5/10s per header a b', '100 totals', { requests: 5, total: true, windowSeconds: 10 }, { requests: 5, total: 'yes' }, { requests: 5, per: 'ip' }])('%j is refused', (v) =>
    expect(() => parseMockFaults({ rateLimit: v })).toThrow(/per client, per path, per header x-tenant/),
  );

  it('in words, and in a simulation', () => {
    const words = (rateLimit: string) => describeMockFaults(parseMockFaults({ rateLimit }));
    expect(words('5/10s per client')).toBe('at most 5 requests in 10 s for each client');
    expect(words('1 total per header x-tenant')).toBe('at most 1 request in total for each value of x-tenant');
    expect(parseSimulation('services: [{ name: a, collection: A, faults: { rateLimit: 60/min per path } }]').services[0]!.faults).toEqual({ rateLimit: { requests: 60, windowSeconds: 60, per: 'path' } });
  });
});

describe('the counts', () => {
  it('each has its own time, its own refusals and its own retries', () => {
    let t = 1000;
    const l = new MockRateLimiter({ requests: 1, windowSeconds: 10, per: 'client' }, () => t);
    expect(l.take('x', t, 'a').over).toBe(false);
    t += 4000;
    expect(l.take('x', t, 'b')).toEqual({ over: false, remaining: 0, resetSeconds: 10 });
    expect(l.take('x', t, 'a')).toEqual({ over: true, remaining: 0, resetSeconds: 6 });
    t += 1000;
    expect(l.take('x', t, 'b').early).toBeUndefined(); // refused to b for the first time, though a was refused it before
    expect(l.take('x', t, 'a').early).toBe(true);
    t += 5000;
    expect(l.take('x', t, 'a').over).toBe(false);
    expect(l.take('x', t, 'b').over).toBe(true);
    expect(l.earlyRetries).toBe(2);
  });

  it('no more are kept than 5000: the one that started first starts again', () => {
    const l = new MockRateLimiter({ requests: 1, total: true, per: 'path' }, () => 1);
    for (let i = 0; i < 5000; i++) l.take(undefined, 1, `p${i}`);
    expect(l.take(undefined, 1, 'p0').over).toBe(true);
    l.take(undefined, 1, 'one more');
    expect(l.take(undefined, 1, 'p1').over).toBe(true);
    expect(l.take(undefined, 1, 'p0').over).toBe(false);
  });

  it('a client is told by its credentials, which are not kept', () => {
    const of = (headers: Record<string, string>) => rateLimitBucket({ requests: 1, windowSeconds: 1, per: 'client' }, { path: '/', header: (n) => headers[n] });
    expect(of({ authorization: 'Bearer abc' })).toMatch(/^[0-9a-f]{40}$/);
    expect(of({ authorization: 'Bearer abc' })).not.toBe(of({ authorization: 'Bearer abd' }));
    expect(of({ 'x-api-key': 'k', cookie: 'a=1' })).toBe(of({ 'x-api-key': 'k', cookie: 'a=2' }));
    expect(of({ 'x-api-key': 'k' })).not.toBe(of({ authorization: 'k' }));
    expect(of({})).toBe('');
  });
});

describe('a mock server', () => {
  const statuses = async (rateLimit: string, sent: Array<[string, Record<string, string>?]>) => {
    const m = await startMockServer(shop, { faults: parseMockFaults({ rateLimit }) });
    try {
      const out: number[] = [];
      for (const [path, headers] of sent) out.push((await fetch(m.url + path, { headers })).status);
      return out;
    } finally {
      await m.close();
    }
  };

  it('counts for each client, path or header value', async () => {
    const a = { authorization: 'Bearer a' };
    const b = { authorization: 'Bearer b' };
    expect(await statuses('1/h per client', [['/pets', a], ['/orders', a], ['/pets', b], ['/pets'], ['/pets']])).toEqual([200, 429, 200, 200, 429]);
    // (the query is no part of the path)
    expect(await statuses('1/h per path', [['/pets', a], ['/pets?page=2', b], ['/orders', b]])).toEqual([200, 429, 200]);
    expect(await statuses('1/h per header X-Tenant', [['/pets', { 'x-tenant': '1' }], ['/pets', { 'X-TENANT': '1' }], ['/pets', { 'x-tenant': '2' }]])).toEqual([200, 429, 200]);
  });

  it('a quota names no time to wait, and only a reset brings it back', async () => {
    const m = await startMockServer(shop, { faults: parseMockFaults({ rateLimit: '1 total' }) });
    try {
      const first = await fetch(`${m.url}/pets`);
      expect(rateLimitOf(first.headers)?.limits).toEqual([{ name: 'default', limit: 1, remaining: 0 }]);
      for (let i = 0; i < 2; i++) {
        const over = await fetch(`${m.url}/pets`);
        expect([over.status, over.headers.get('retry-after'), over.headers.get('x-ratelimit-reset'), over.headers.get('x-mock-early-retry')]).toEqual([429, null, null, null]);
        expect(await over.json()).toEqual({ error: 'rate_limited', message: 'The mock server allows 1 request in total: the quota is used up' });
      }
      expect(m.earlyRetries).toBe(0);
      expect((await fetch(`${m.url}/pets`, { headers: { 'x-mock-state-reset': 'true' } })).status).toBe(200);
    } finally {
      await m.close();
    }
  });
});

describe('the password of a database address', () => {
  it.each([
    ['postgres://joe:p@ss@db.example/shop', 'postgres://joe:***@db.example/shop'],
    // (no address can be read from these: still nothing of the password is shown)
    ['postgres://joe:p@s/s@db.example:port/shop', 'postgres://joe:***@db.example:port/shop'],
    ['mysql://:p@ss@db.example:port/shop', 'mysql://:***@db.example:port/shop'],
  ])('%s', (url, shown) => expect(redactDbUrl(url)).toBe(shown));
});
