// What the review of 0.59.0 found in the load generator: each case failed before its fix.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { VariableScope, feedVariants, runLoadTest, type LoadTestConfig } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let seen: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.url!);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
beforeEach(() => void (seen = []));

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ user: `u${i}` }));
const vars = () => {
  const v = new VariableScope();
  v.set('base', base);
  return v;
};
const fed = (n: number): LoadTestConfig['target'] => {
  const request = { method: 'GET' as const, url: '{{base}}/hi?u={{user}}' };
  return { kind: 'http', request: vars().resolveDeep(request), variants: feedVariants(request, vars(), rows(n)) };
};
const plain = (): LoadTestConfig['target'] => ({ kind: 'http', request: { method: 'GET', url: `${base}/hi` } });
const users = () => new Set(seen.map((u) => u.split('u=')[1]));

describe('the load generator after the review of 0.59.0', () => {
  it('a number that is not one is refused, not run', async () => {
    await expect(runLoadTest({ target: plain(), virtualUsers: Number('ten'), durationSec: 1 })).rejects.toThrow(/positive numbers/);
    await expect(runLoadTest({ target: plain(), virtualUsers: 1, durationSec: Number('soon') })).rejects.toThrow(/positive numbers/);
  });

  it('a stop that came before the test began is not lost', async () => {
    const stop = new AbortController();
    stop.abort();
    const t0 = Date.now();
    await runLoadTest({ target: plain(), virtualUsers: 2, durationSec: 20 }, { signal: stop.signal });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a long pacing does not hold the end of the test back', async () => {
    const t0 = Date.now();
    const snap = await runLoadTest({ target: plain(), virtualUsers: 1, durationSec: 1, pacingMs: 30_000 });
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(snap.requests).toBe(1);
  });

  it('a low request rate does not hold the end of the test back', async () => {
    const t0 = Date.now();
    await runLoadTest({ target: plain(), virtualUsers: 3, durationSec: 1, rps: 0.05 });
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it('fewer rows than generators, going round: every generator still sends', async () => {
    // generator 2 of 3 has no row of a two-row feed for itself
    const snap = await runLoadTest({ target: fed(2), feed: {}, virtualUsers: 3, durationSec: 20, maxIterations: 12 }, { shard: { index: 2, count: 3 } });
    expect(snap.requests).toBeGreaterThan(0);
    expect(users()).toEqual(new Set(['u0', 'u1']));
  });

  it('fewer rows than generators, each row once: the generator with no row sends nothing', async () => {
    const snap = await runLoadTest({ target: fed(2), feed: { atEnd: 'stop' }, virtualUsers: 3, durationSec: 5 }, { shard: { index: 2, count: 3 } });
    expect(snap.requests).toBe(0);
  });

  it('arrivals: the users take their turn, so a row for each user reaches every user', async () => {
    // quick answers: the user that just finished used to be taken again every time, and only the first row was ever sent
    await runLoadTest({ target: fed(4), feed: { per: 'user' }, virtualUsers: 1, durationSec: 1, model: 'arrivals', maxUsers: 4, maxIterations: 40, stages: [{ durationSec: 20, target: 40, mode: 'step' }] });
    expect(users()).toEqual(new Set(['u0', 'u1', 'u2', 'u3']));
  });
});
