// A mock with a rate limit: so many requests in a time, the rest 429 with the headers a client backs off by; and a
// stateful mock whose only example is one item.
import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockRateLimiter, MockState, collectMockRoutes, describeMockFaults, parseMockFaults, parseSimulation, startMockServer, type Collection, type MockServer } from '../../packages/core/src/index.js';
import { rateLimitOf } from '../../packages/shared/src/index.js';

const example = (name: string, path: string, body: string, status = 200, headers: Array<{ key: string; value: string }> = []) => ({
  kind: 'http' as const,
  id: name,
  name,
  request: { method: 'GET', url: `{{baseUrl}}${path}` },
  examples: [{ id: `e-${name}`, name, status, headers: [{ key: 'Content-Type', value: 'application/json' }, ...headers], body }],
});
const collectionOf = (...items: ReturnType<typeof example>[]): Collection => ({ schemaVersion: '1.0', id: 'c', name: 'Shop', version: 1, variables: [], updatedAt: '', items }) as Collection;

describe('a rate limit as it is written', () => {
  it.each([
    ['5/10s', 5, 10],
    ['60/min', 60, 60],
    ['60 / 1 minute', 60, 60],
    ['100 per hour', 100, 3600],
    ['60', 60, 60],
    [60, 60, 60],
    ['3/2m', 3, 120],
    ['10/s', 10, 1],
  ])('%s', (text, requests, windowSeconds) => {
    expect(parseMockFaults({ rateLimit: text })).toEqual({ rateLimit: { requests, windowSeconds } });
    // what was read can be given again (the app sends back what it was told)
    expect(parseMockFaults({ rateLimit: { requests, windowSeconds } })).toEqual({ rateLimit: { requests, windowSeconds } });
  });

  it.each(['0', '', null, undefined, '0/min'])('%s is no limit', (v) => expect(parseMockFaults({ rateLimit: v })).toBeUndefined());

  // 500ms must not be read as 500 minutes
  it.each(['5/500ms', '5/0s', '5/25h', 'five', '-5/min', '1.5/min', '5/week', true, [], { requests: 5, window: 10 }, { requests: 'x' }])('%j is refused', (v) => expect(() => parseMockFaults({ rateLimit: v })).toThrow(/such as 60\/min or 5\/10s/));

  it('in words, and in a simulation', () => {
    expect(describeMockFaults({ errorRate: 5, rateLimit: { requests: 5, windowSeconds: 10 } })).toBe('5% answered 503, at most 5 requests in 10 s');
    expect(describeMockFaults({ rateLimit: { requests: 1, windowSeconds: 60 } })).toBe('at most 1 request a minute');
    expect(parseSimulation('services: [{ name: a, collection: A, faults: { rateLimit: 60/min } }]').services[0]!.faults).toEqual({ rateLimit: { requests: 60, windowSeconds: 60 } });
  });
});

describe('the count', () => {
  it('starts with the first request, and again when the time is over; waiting as long as it says is enough', () => {
    let t = 5000;
    const l = new MockRateLimiter({ requests: 2, windowSeconds: 10 }, () => t);
    expect(l.take()).toEqual({ over: false, remaining: 1, resetSeconds: 10 });
    t += 3500;
    expect(l.take()).toEqual({ over: false, remaining: 0, resetSeconds: 7 });
    const refused = l.take();
    expect(refused).toEqual({ over: true, remaining: 0, resetSeconds: 7 });
    t += refused.resetSeconds * 1000;
    expect(l.take()).toEqual({ over: false, remaining: 1, resetSeconds: 10 });
    l.reset();
    expect(l.take().remaining).toBe(1);
  });
});

describe('a client that does not wait', () => {
  it('is one that sends the refused request again in the same time; equal requests side by side are not', () => {
    let t = 1000;
    const l = new MockRateLimiter({ requests: 1, windowSeconds: 10 }, () => t);
    l.take('a');
    expect(l.take('a').early).toBeUndefined(); // refused for the first time
    expect(l.take('a', t - 5).early).toBeUndefined(); // came in before the answer
    t += 100;
    expect(l.take('b').early).toBeUndefined(); // another request
    expect(l.take('a').early).toBe(true);
    expect(l.take().early).toBeUndefined();
    expect(l.earlyRetries).toBe(1);
    t += 9900;
    expect(l.take('a')).toEqual({ over: false, remaining: 0, resetSeconds: 10 }); // it waited
    expect(l.take('a').early).toBeUndefined(); // a new time, a new refusal
    l.reset();
    expect(l.earlyRetries).toBe(0);
  });

  it('is named by the mock: in the answer, in the log and in the count', async () => {
    const log: Array<boolean | undefined> = [];
    const m = await startMockServer(collectionOf(example('Pet', '/pets/1', '{}')), { faults: { rateLimit: { requests: 1, windowSeconds: 60 } }, onRequest: (e) => log.push(e.early) });
    try {
      const post = async (body: string) => (await fetch(`${m.url}/pets/1`, { method: 'POST', body })).headers.get('x-mock-early-retry');
      expect([await post('1'), await post('1'), await post('2'), await post('1')]).toEqual([null, null, null, 'true']);
      expect(log).toEqual([undefined, undefined, undefined, true]);
      expect(m.earlyRetries).toBe(1);
    } finally {
      await m.close();
    }
    const plain = await startMockServer(collectionOf(example('Pet', '/pets/1', '{}')));
    expect(plain.earlyRetries).toBeUndefined();
    await plain.close();
  });
});

describe('a mock server with a rate limit', () => {
  let mock: MockServer | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('counts down on every answer, then answers 429 with Retry-After', async () => {
    const seen: Array<[number, string | undefined]> = [];
    // the saved answer has the real API's own count: it would contradict the mock's
    mock = await startMockServer(collectionOf(example('Pet', '/pets/1', '{"id":1}', 200, [{ key: 'X-RateLimit-Remaining', value: '4999' }])), { faults: { rateLimit: { requests: 2, windowSeconds: 60 } }, onRequest: (e) => seen.push([e.status, e.example]) });
    const get = (path = '/pets/1', headers: Record<string, string> = {}) => fetch(mock!.url + path, { headers });
    const first = await get();
    expect([first.status, first.headers.get('x-ratelimit-remaining'), first.headers.get('retry-after')]).toEqual([200, '1', null]);
    expect(rateLimitOf(first.headers)?.limits).toEqual([{ name: 'default', limit: 2, remaining: 1, windowSeconds: 60, resetSeconds: 60 }]);
    // a request that is answered 404 counts too
    expect((await get('/nothing')).headers.get('x-ratelimit-remaining')).toBe('0');
    const over = await get();
    expect([over.status, over.headers.get('x-mock-fault')]).toEqual([429, 'rate-limit']);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(50);
    expect(await over.json()).toMatchObject({ error: 'rate_limited', message: expect.stringMatching(/^The mock server allows 2 requests a minute: try again in \d+ s$/) });
    // a request with a fault of its own is not counted and not refused; a word that is no fault is an ordinary request
    expect((await get('/pets/1', { 'x-mock-fault': 'none' })).status).toBe(200);
    expect((await get('/pets/1', { 'x-mock-fault': 'whatever' })).status).toBe(429);
    // a test suite starts clean
    expect((await get('/pets/1', { 'x-mock-state-reset': 'true' })).status).toBe(200);
    expect(seen).toEqual([[200, 'Pet'], [404, undefined], [429, 'fault'], [200, 'Pet'], [429, 'fault'], [200, 'Pet']]);
  });

  it('a request above the limit changes nothing and is not sent on', async () => {
    let forwarded = 0;
    const real = createServer((_, res) => (forwarded++, res.setHeader('X-RateLimit-Remaining', '777'), res.end('{}')));
    await new Promise<void>((ok) => real.listen(0, '127.0.0.1', ok));
    try {
      mock = await startMockServer(collectionOf(example('Pets', '/pets', '[]')), { stateful: true, fallbackUrl: `http://127.0.0.1:${(real.address() as AddressInfo).port}`, faults: { rateLimit: { requests: 1, windowSeconds: 60 } } });
      const r = await fetch(`${mock.url}/other`);
      expect([r.status, r.headers.get('x-ratelimit-remaining'), forwarded]).toEqual([200, '0', 1]);
      expect((await fetch(`${mock.url}/other`)).status).toBe(429);
      expect((await fetch(`${mock.url}/pets`, { method: 'POST', body: '{"name":"Rex"}' })).status).toBe(429);
      expect(forwarded).toBe(1);
      expect(mock.state!.snapshot()).toEqual({});
    } finally {
      real.close();
    }
  });
});

describe('a stateful mock whose examples are single items', () => {
  const state = (...items: ReturnType<typeof example>[]) => new MockState(collectMockRoutes(collectionOf(...items)));
  const body = (a: { body?: string } | undefined) => JSON.parse(a?.body ?? 'null') as unknown;

  it('finds the item the example is saved for, lists it, and numbers new ones after it', () => {
    const s = state(example('One', '/payments/7', '{"id":7,"amount":10}'), example('Not there', '/payments/9', '{"error":"no"}', 404));
    expect(body(s.handle('GET', '/payments/7', undefined))).toEqual({ id: 7, amount: 10 });
    expect(s.handle('GET', '/payments/9', undefined)?.status).toBe(404);
    expect(body(s.handle('POST', '/payments', '{"amount":5}'))).toEqual({ amount: 5, id: 8 });
    expect(body(s.handle('GET', '/payments', undefined))).toEqual([{ id: 7, amount: 10 }, { amount: 5, id: 8 }]);
    expect(s.handle('DELETE', '/payments/7', undefined)?.status).toBe(204);
    expect(s.handle('GET', '/payments/7', undefined)?.status).toBe(404);
    s.reset();
    expect(s.handle('GET', '/payments/7', undefined)?.status).toBe(200);
  });

  it('an answer that wraps the item keeps its form; a path parameter takes the id of the body', () => {
    expect(body(state(example('One', '/orders/3', '{"data":{"id":3}}')).handle('GET', '/orders/3', undefined))).toEqual({ data: { id: 3 } });
    const s = state(example('One', '/orders/:id', '{"id":"12"}'), example('New', '/tickets/:id', '{"id":"{{$guid}}"}'));
    expect(s.handle('GET', '/orders/12', undefined)?.status).toBe(200);
    expect(body(s.handle('GET', '/tickets', undefined))).toEqual([]);
  });

  it('a list example says what there is: items do not add to it, in either order', () => {
    const list = example('All', '/pets', '[{"id":1}]');
    const one = example('One', '/pets/5', '{"id":5}');
    for (const s of [state(list, one), state(one, list)]) expect(body(s.handle('GET', '/pets', undefined))).toEqual([{ id: 1 }]);
  });
});
