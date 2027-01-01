import { afterEach, describe, expect, it } from 'vitest';
import { startMockServer, type Collection, type MockServer } from '../../packages/core/src/index.js';
import { MockFailFirst, describeMockFaults, parseMockFaults } from '../../packages/core/src/mock/mock-faults.js';

// A mock whose requests fail the first times and work then: what a client that tries again sees, and one that gives up.
const collection = {
  schemaVersion: 1,
  id: 'c',
  name: 'Shop',
  items: ['GET', 'POST'].map((method) => ({
    kind: 'http',
    id: method,
    name: `${method} orders`,
    request: { method, url: '{{baseUrl}}/orders' },
    examples: [{ id: `e-${method}`, name: 'ok', status: 200, headers: [], body: '{}' }],
  })),
} as unknown as Collection;

const open: MockServer[] = [];
afterEach(async () => void (await Promise.all(open.splice(0).map((m) => m.close()))));
const mock = async (faults: Record<string, unknown>) => {
  const m = await startMockServer(collection, { port: 0, faults: parseMockFaults(faults) });
  open.push(m);
  const send = async (init: RequestInit = {}, path = '/orders') => {
    const r = await fetch(m.url + path, init);
    await r.text();
    return r.status;
  };
  return { m, send };
};

describe('a mock that fails each request the first times', () => {
  it('reads and describes it', () => {
    expect(parseMockFaults({ failFirst: '2' })).toEqual({ failFirst: 2 });
    expect(parseMockFaults({ failFirst: 0 })).toBeUndefined();
    expect(parseMockFaults({ failFirst: '' })).toBeUndefined();
    for (const bad of ['x', -1, 1.5, 101]) expect(() => parseMockFaults({ failFirst: bad })).toThrow(/how many times/);
    expect(describeMockFaults({ failFirst: 2, errorStatus: 502 })).toBe('each request answered 502 the first 2 times');
    expect(describeMockFaults({ failFirst: 1 })).toBe('each request answered 503 the first time');
  });

  it('fails twice, works once, and starts again; another request has a count of its own', async () => {
    const { m, send } = await mock({ failFirst: 2, errorStatus: 502 });
    expect([await send(), await send(), await send(), await send()]).toEqual([502, 502, 200, 502]);
    const post = (body: string) => send({ method: 'POST', body });
    expect([await post('a'), await post('b'), await post('a'), await post('a')]).toEqual([502, 502, 502, 200]);
    // GET (the fourth) and POST b failed and did not get through
    expect(m.gaveUp).toBe(2);
  });

  it('a request with a fault of its own is not counted, and a reset starts again', async () => {
    const { m, send } = await mock({ failFirst: 1 });
    expect(await send({ headers: { 'x-mock-fault': 'none' } })).toBe(200);
    expect([await send(), m.gaveUp]).toEqual([503, 1]);
    expect(await send({ headers: { 'x-mock-state-reset': 'true' } })).toBe(503);
    expect(await send()).toBe(200);
    expect(m.gaveUp).toBe(0);
    expect((await mock({ errorRate: 0, jitterMs: 1 })).m.gaveUp).toBeUndefined();
  });

  it('keeps a bounded number of requests', () => {
    const f = new MockFailFirst(1, 3);
    for (const k of ['a', 'b', 'c', 'd']) expect(f.take(k)).toBe(true);
    expect(f.gaveUp).toBe(3);
    expect(f.take('d')).toBe(false);
  });
});
