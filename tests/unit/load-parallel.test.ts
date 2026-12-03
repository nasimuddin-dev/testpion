import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { findLoadWorkerFile, LatencyRecorder, loadWorkerCount, mergeLoadRaw, runLoad, runLoadTest, type LoadRaw, type LoadTestConfig } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let sid = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/login') return res.writeHead(200, { 'set-cookie': `sid=u${++sid}; Path=/` }).end('{}');
    if (req.url === '/me') return res.writeHead(req.headers.cookie ? 200 : 401).end('{}');
    if (req.url === '/fail') return res.writeHead(503).end('down');
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
const http = (path = '/ok'): LoadTestConfig['target'] => ({ kind: 'http', request: { method: 'GET', url: base + path } });

describe('latency recorders add up', () => {
  it('exact while the total fits: the same numbers as one recorder', () => {
    const one = new LatencyRecorder();
    const a = new LatencyRecorder();
    const b = new LatencyRecorder();
    for (let i = 1; i <= 1000; i++) (one.record(i), (i % 2 ? a : b).record(i));
    expect(new LatencyRecorder().absorb(a.dump()).absorb(b.dump()).stats()).toEqual(one.stats());
    expect(new LatencyRecorder().absorb(new LatencyRecorder().dump()).stats().count).toBe(0);
  });

  it('histograms from then on: percentiles within 1 %, count, mean, min and max exact', () => {
    const one = new LatencyRecorder();
    const parts = [new LatencyRecorder({ exactUpTo: 100 }), new LatencyRecorder({ exactUpTo: 100 }), new LatencyRecorder()];
    for (let i = 1; i <= 30_000; i++) {
      const v = 1 + ((i * 7919) % 5000) / 10;
      one.record(v);
      parts[i % 3]!.record(v);
    }
    const sum = new LatencyRecorder({ exactUpTo: 1000 });
    for (const p of parts) sum.absorb(p.dump());
    const [x, y] = [sum.stats(), one.stats()];
    expect(sum.approximate).toBe(true);
    expect(x).toMatchObject({ count: y.count, min: y.min, max: y.max, mean: y.mean });
    for (const k of ['p50', 'p90', 'p95', 'p99'] as const) expect(Math.abs(x[k] - y[k]) / y[k]).toBeLessThan(0.01);
  });
});

describe('how many generators a test gets', () => {
  const cfg = (virtualUsers: number, target = http()): LoadTestConfig => ({ target, virtualUsers, durationSec: 1 });
  it('one unless asked; auto: one per 50 users up to half the cores; a number: at most the cores and the users', () => {
    expect(loadWorkerCount(cfg(1000), undefined, 16)).toBe(1);
    expect(loadWorkerCount(cfg(40), 'auto', 16)).toBe(1);
    expect(loadWorkerCount(cfg(120), 'auto', 16)).toBe(2);
    expect(loadWorkerCount(cfg(5000), 'auto', 16)).toBe(8);
    expect(loadWorkerCount(cfg(5000), 'auto', 1)).toBe(1);
    expect(loadWorkerCount(cfg(5000), 6, 16)).toBe(6);
    expect(loadWorkerCount(cfg(5000), 64, 16)).toBe(16);
    expect(loadWorkerCount(cfg(3), 8, 16)).toBe(3);
  });
  it('one for a target that does not cross a thread', () => {
    expect(loadWorkerCount(cfg(5000, { kind: 'flow', file: 'a.yaml' }), 'auto', 16)).toBe(1);
    expect(loadWorkerCount(cfg(5000, { kind: 'grpc', request: { target: 'localhost:1', method: 'a.B/C' } } as LoadTestConfig['target']), 8, 16)).toBe(1);
  });
});

describe('one part of a test (a shard)', () => {
  it('has the users whose number is its index modulo the count, and its share of the iterations in all', async () => {
    const part = async (index: number, extra: Partial<LoadTestConfig>) => (await runLoadTest({ target: http(), virtualUsers: 5, durationSec: 5, ...extra }, { shard: { index, count: 2 } })).requests;
    // five users: 0, 2, 4 and 1, 3
    expect(await part(0, { iterationsPerUser: 1 })).toBe(3);
    expect(await part(1, { iterationsPerUser: 1 })).toBe(2);
    // eleven iterations in all: six and five
    expect(await part(0, { maxIterations: 11 })).toBe(6);
    expect(await part(1, { maxIterations: 11 })).toBe(5);
  });

  it('posts its counts as plain data that add up', async () => {
    const raws: LoadRaw[] = [];
    for (const index of [0, 1]) await runLoadTest({ target: http(), virtualUsers: 4, durationSec: 5, iterationsPerUser: 10 }, { shard: { index, count: 2 }, onRaw: (raw, done) => done && raws.push(structuredClone(raw)) });
    const t = mergeLoadRaw(raws);
    expect(t.requests).toBe(40);
    expect(t.status).toEqual({ '200': 40 });
    expect(t.latency.stats().count).toBe(40);
    expect(t.newConns + t.reused).toBe(40);
  });
});

// (The worker file is packages/core/dist/load/load-worker.js: run the build first.)
const d = findLoadWorkerFile() ? describe : describe.skip;
d('a load test in several worker threads', () => {
  it('counts as one test: requests, statuses, connections, the plan', async () => {
    const snap = await runLoad({ target: http(), virtualUsers: 8, durationSec: 5, stages: [{ durationSec: 1.2, target: 8, mode: 'step' }] }, {}, { workers: 2 });
    expect(snap.generators).toBe(2);
    expect(snap.requests).toBeGreaterThan(50);
    expect(snap.statusCodes).toEqual({ '200': snap.requests });
    expect(snap.latency.count).toBe(snap.requests);
    expect(snap.http!.newConnections + snap.http!.reused).toBe(snap.requests);
    expect(snap.model).toBe('users');
    expect(snap.elapsedSec).toBeGreaterThanOrEqual(1.1);
    expect(snap.elapsedSec).toBeLessThan(3);
  });

  it('the iterations in all are exact across the threads, and the test says it ended early', async () => {
    const snap = await runLoad({ target: http(), virtualUsers: 6, durationSec: 20, maxIterations: 101 }, {}, { workers: 3 });
    expect(snap.requests).toBe(101);
    expect(snap.stopped).toEqual({ reason: 'iterations' });
  });

  it('a sequence keeps a session per user in every thread, with numbers per request', async () => {
    const snap = await runLoad({ target: { kind: 'sequence', requests: [{ name: 'Login', request: { method: 'POST', url: `${base}/login` } }, { name: 'Me', request: { method: 'GET', url: `${base}/me` } }] }, virtualUsers: 6, durationSec: 20, iterationsPerUser: 5 }, {}, { workers: 2 });
    expect(snap.errors).toBe(0);
    expect(snap.iterations).toBe(30);
    expect(snap.perRequest!.map((p) => [p.name, p.requests, p.errors])).toEqual([['Login', 30, 0], ['Me', 30, 0]]);
  });

  it('arrivals: the rate is shared out, so the whole test starts what was asked', async () => {
    const snap = await runLoad({ target: http(), virtualUsers: 1, durationSec: 1, model: 'arrivals', maxUsers: 40, stages: [{ durationSec: 2, target: 50, mode: 'step' }] }, {}, { workers: 2 });
    expect(snap.requests).toBeGreaterThanOrEqual(90);
    expect(snap.requests).toBeLessThanOrEqual(102);
    expect(snap.dropped).toBe(0);
  });

  it('rules of the whole test are kept by the coordinator: a lost threshold, an error that stops the test', async () => {
    const lost = await runLoad({ target: http('/fail'), virtualUsers: 4, durationSec: 30, abortOn: ['errors<1%'], abortGraceSec: 1 }, {}, { workers: 2 });
    expect(lost.stopped).toEqual({ reason: 'threshold', rule: 'errors<1%' });
    expect(lost.elapsedSec).toBeLessThan(8);
    const err = await runLoad({ target: http('/fail'), virtualUsers: 4, durationSec: 30, onError: 'stopTest' }, {}, { workers: 2 });
    expect(err.stopped).toEqual({ reason: 'error' });
    expect(err.elapsedSec).toBeLessThan(5);
  });

  it('stopping the run ends every thread; a refused test starts none', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 400);
    const t0 = performance.now();
    const snap = await runLoad({ target: http(), virtualUsers: 6, durationSec: 30 }, { signal: ctrl.signal }, { workers: 2 });
    expect(performance.now() - t0).toBeLessThan(4000);
    expect(snap.done).toBe(true);
    await expect(runLoad({ target: { kind: 'http', request: { method: 'GET', url: 'https://example.com/' } }, virtualUsers: 6, durationSec: 1 }, {}, { workers: 2 })).rejects.toThrow(/requires explicit opt-in/);
  });
});
