// Faults of a mock server: a share of the requests answered with an error, a share cut off, answers late by a random time.
import { afterEach, describe, expect, it } from 'vitest';
import { describeMockFaults, mockFaultFor, parseMockFaults, startMockServer, type Collection, type MockServer } from '../../packages/core/src/index.js';

const collection: Collection = {
  schemaVersion: '1.0',
  id: 'c',
  name: 'Pets',
  version: 1,
  variables: [],
  updatedAt: '',
  items: [
    {
      kind: 'http',
      id: 'get',
      name: 'Get pet',
      request: { method: 'GET', url: '{{baseUrl}}/pets/1' },
      examples: [{ id: 'e1', name: 'Found', status: 200, headers: [{ key: 'Content-Type', value: 'application/json' }], body: '{"id":1}' }],
    },
  ],
};

/** Numbers in turn, for a chance that is not one. */
const seq = (...values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

describe('what was asked for', () => {
  it('numbers, text and percent signs; nothing asked is no faults', () => {
    expect(parseMockFaults({ errorRate: '10%', errorStatus: '429', dropRate: 2, jitterMs: '300' })).toEqual({ errorRate: 10, errorStatus: 429, dropRate: 2, jitterMs: 300 });
    expect(parseMockFaults(undefined)).toBeUndefined();
    expect(parseMockFaults({})).toBeUndefined();
    expect(parseMockFaults({ errorRate: 0, errorStatus: 500 })).toBeUndefined();
    expect(parseMockFaults({ errorRate: '', dropRate: '', jitterMs: '' })).toBeUndefined();
  });

  it('refuses what cannot be meant', () => {
    expect(() => parseMockFaults({ errorRate: 120 })).toThrow(/The error rate is a percentage of the requests, 0 to 100, not "120"/);
    expect(() => parseMockFaults({ dropRate: 'many' })).toThrow(/The drop rate is a percentage/);
    expect(() => parseMockFaults({ errorRate: 60, dropRate: 50 })).toThrow(/together are more than 100%/);
    expect(() => parseMockFaults({ errorRate: 5, errorStatus: 200 })).toThrow(/an HTTP status from 400 to 599, not "200"/);
    expect(() => parseMockFaults({ jitterMs: -1 })).toThrow(/The jitter is a time in ms/);
  });

  it('says them in one line', () => {
    expect(describeMockFaults({ errorRate: 10, dropRate: 2, jitterMs: 300 })).toBe('10% answered 503, 2% dropped, up to 300 ms late');
    expect(describeMockFaults({ errorRate: 5, errorStatus: 429 })).toBe('5% answered 429');
    expect(describeMockFaults(undefined)).toBe('');
  });
});

describe('what happens to one request', () => {
  it('by chance: dropped first, then an error, else answered; late by a share of the jitter', () => {
    const faults = { errorRate: 20, dropRate: 10, errorStatus: 500, jitterMs: 200 };
    expect(mockFaultFor(faults, undefined, seq(0.5, 0.05))).toEqual({ fault: { kind: 'drop' }, delayMs: 100 });
    expect(mockFaultFor(faults, undefined, seq(0, 0.25))).toEqual({ fault: { kind: 'error', status: 500 }, delayMs: 0 });
    expect(mockFaultFor(faults, undefined, seq(1, 0.3))).toEqual({ delayMs: 200 });
    expect(mockFaultFor(undefined, undefined)).toEqual({ delayMs: 0 });
  });

  it('the share is the share: 10% of ten thousand requests', () => {
    let s = 7;
    const random = () => ((s = (s * 16807) % 2147483647), s / 2147483647);
    let errors = 0;
    for (let i = 0; i < 10_000; i++) if (mockFaultFor({ errorRate: 10 }, undefined, random).fault) errors++;
    expect(errors).toBeGreaterThan(850);
    expect(errors).toBeLessThan(1150);
  });

  it('the request asks for its own: x-mock-fault', () => {
    expect(mockFaultFor(undefined, 'drop')).toEqual({ fault: { kind: 'drop' }, delayMs: 0 });
    expect(mockFaultFor(undefined, 'error')).toEqual({ fault: { kind: 'error', status: 503 }, delayMs: 0 });
    expect(mockFaultFor({ errorRate: 1, errorStatus: 502 }, 'Error')).toEqual({ fault: { kind: 'error', status: 502 }, delayMs: 0 });
    expect(mockFaultFor(undefined, 'error=429')).toEqual({ fault: { kind: 'error', status: 429 }, delayMs: 0 });
    expect(mockFaultFor(undefined, 'error=200')).toEqual({ fault: { kind: 'error', status: 503 }, delayMs: 0 });
    expect(mockFaultFor(undefined, 'delay=800')).toEqual({ delayMs: 800 });
    expect(mockFaultFor(undefined, 'delay=999999')).toEqual({ delayMs: 60_000 });
    // none: this request is answered whatever the server's faults are
    expect(mockFaultFor({ errorRate: 100 }, 'none')).toEqual({ delayMs: 0 });
    // a word that is not one of them is not a fault
    expect(mockFaultFor(undefined, 'whatever')).toEqual({ delayMs: 0 });
  });
});

describe('a mock server with faults', () => {
  let mock: MockServer | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('every request fails when the error rate is 100, and says it is a fault', async () => {
    const seen: Array<{ status: number; example?: string }> = [];
    mock = await startMockServer(collection, { faults: { errorRate: 100, errorStatus: 429 }, onRequest: (e) => seen.push({ status: e.status, example: e.example }) });
    const r = await fetch(`${mock.url}/pets/1`);
    expect(r.status).toBe(429);
    expect(r.headers.get('x-mock-fault')).toBe('error');
    expect(await r.json()).toEqual({ error: 'mock_fault', message: 'The mock server answered 429 on purpose (a fault)' });
    // a request that asks for none is answered from the example
    const ok = await fetch(`${mock.url}/pets/1`, { headers: { 'x-mock-fault': 'none' } });
    expect([ok.status, await ok.json()]).toEqual([200, { id: 1 }]);
    expect(seen).toEqual([
      { status: 429, example: 'fault' },
      { status: 200, example: 'Found' },
    ]);
  });

  it('a dropped request gets no answer: the connection is closed', async () => {
    const seen: Array<{ status: number; example?: string }> = [];
    mock = await startMockServer(collection, { faults: { dropRate: 100 }, onRequest: (e) => seen.push({ status: e.status, example: e.example }) });
    await expect(fetch(`${mock.url}/pets/1`)).rejects.toThrow();
    expect(seen).toEqual([{ status: 0, example: 'fault' }]);
  });

  it('without faults a request can still ask for one, and for a late answer', async () => {
    mock = await startMockServer(collection);
    expect((await fetch(`${mock.url}/pets/1`)).status).toBe(200);
    expect((await fetch(`${mock.url}/pets/1`, { headers: { 'x-mock-fault': 'error=502' } })).status).toBe(502);
    await expect(fetch(`${mock.url}/pets/1`, { headers: { 'x-mock-fault': 'drop' } })).rejects.toThrow();
    const t0 = Date.now();
    expect((await fetch(`${mock.url}/pets/1`, { headers: { 'x-mock-fault': 'delay=150' } })).status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
  });

  it('a page in a browser may read the fault (CORS) and a preflight is never a fault', async () => {
    mock = await startMockServer(collection, { faults: { errorRate: 100 } });
    const pre = await fetch(`${mock.url}/pets/1`, { method: 'OPTIONS', headers: { 'access-control-request-method': 'GET', origin: 'http://localhost:5173' } });
    expect(pre.status).toBe(204);
    const r = await fetch(`${mock.url}/pets/1`, { headers: { origin: 'http://localhost:5173' } });
    expect([r.status, r.headers.get('access-control-allow-origin')]).toEqual([503, '*']);
  });
});
