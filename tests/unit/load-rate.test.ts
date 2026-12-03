import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLoadPlan, loadPlan, runLoadTest } from '../../packages/core/src/index.js';
import { loadOf, stepWaits } from '../../packages/core/src/runner/load-keys.js';

describe('rate targets and users going together', () => {
  it('the keys are read and checked', () => {
    expect(loadOf({ load: { rate: 5 } })).toEqual({ rate: 5 });
    expect(loadOf({ load: { rate: '300/m' } })).toEqual({ rate: 5 });
    expect(loadOf({ load: { rate: '2 / s' } })).toEqual({ rate: 2 });
    expect(loadOf({ load: { rate: 'fast' } })).toMatch(/most of this step a second/);
    expect(loadOf({ load: { rate: 0 } })).toMatch(/most of this step a second/);
    expect(loadOf({ load: { together: 10 } })).toEqual({ together: 10 });
    expect(loadOf({ load: { together: 10, within: '5s' } })).toEqual({ together: 10, withinMs: 5000 });
    expect(loadOf({ load: { together: 3, within: 250 } })).toEqual({ together: 3, withinMs: 250 });
    expect(loadOf({ load: { together: 1 } })).toMatch(/2 or more/);
    expect(loadOf({ load: { within: '5s' } })).toMatch(/goes with load.together/);
    expect(loadOf({ load: { together: 4, within: 'soon' } })).toMatch(/longest a user waits/);
    expect(loadOf({ load: { once: true, together: 4 } })).toMatch(/cannot gather/);
  });

  it('the plan takes a rate as a number or as a schedule', () => {
    expect(loadPlan({ rate: 50 })).toEqual({ requestsPerSecond: 50 });
    expect(loadPlan({ rate: ' 12.5 ' })).toEqual({ requestsPerSecond: 12.5 });
    expect(loadPlan({ rate: '30s:10, 2m:100, 1m:100!' })).toEqual({ rateStages: [{ durationSec: 30, target: 10 }, { durationSec: 120, target: 100 }, { durationSec: 60, target: 100, mode: 'step' }] });
    expect(loadPlan({ rate: '' })).toEqual({});
    expect(() => loadPlan({ rate: 'quick' })).toThrow(/not a number or a schedule/);
    expect(() => loadPlan({ rate: '30s:0' })).toThrow(/not a number or a schedule/);
    expect(applyLoadPlan({ target: { kind: 'http', request: { method: 'GET', url: 'http://localhost/' } }, virtualUsers: 2, durationSec: 5, requestsPerSecond: 9 }, { rate: '5s:20' })).toMatchObject({ requestsPerSecond: 9, rateStages: [{ durationSec: 5, target: 20 }] });
  });

  it('together: users wait until so many are there, then go at once; after the wait whoever is there goes', async () => {
    const wait = stepWaits();
    const order: string[] = [];
    const go = (who: string, load = { together: 3, withinMs: 5000 }) => wait('Pay', load).then(() => void order.push(who));
    const a = go('a');
    const b = go('b');
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual([]);
    await Promise.all([a, b, go('c')]);
    expect(order.sort()).toEqual(['a', 'b', 'c']);
    // the next group starts empty; a lone user goes after the wait
    const t0 = performance.now();
    await go('d', { together: 3, withinMs: 60 });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(50);
    expect(performance.now() - t0).toBeLessThan(2000);
    // another step is another group; a stopped test lets everybody go
    const ctrl = new AbortController();
    const held = wait('Other', { together: 5, withinMs: 60_000 }, ctrl.signal);
    ctrl.abort();
    await held;
    // several generators: each gathers its share
    const shared = stepWaits(2);
    await Promise.all([shared('Pay', { together: 4, withinMs: 60_000 }), shared('Pay', { together: 4, withinMs: 60_000 })]);
  });

  it('a step rate: its turns are spaced, across the users', async () => {
    const wait = stepWaits();
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 5 }, () => wait('Search', { rate: 50 })));
    const took = performance.now() - t0;
    // five at 50 a second: the fifth starts 80 ms after the first
    expect(took).toBeGreaterThanOrEqual(70);
    expect(took).toBeLessThan(1500);
  });
});

describe('under load', () => {
  let server: Server;
  let base: string;
  let dir: string;
  let hits: Array<{ url: string; at: number }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push({ url: req.url ?? '', at: performance.now() });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'tp-loadrate-'));
    writeFileSync(join(dir, 'spike.yaml'), `tests:\n  - name: Browse\n    url: "{{base}}/browse"\n  - name: Buy\n    url: "{{base}}/buy"\n    dependsOn: [spike:browse]\n    load: { together: 4, within: 3s }\n`);
    writeFileSync(join(dir, 'paced.yaml'), `tests:\n  - name: Search\n    url: "{{base}}/search"\n    load: { rate: 20 }\n  - name: Home\n    url: "{{base}}/home"\n`);
  });
  afterAll(async () => {
    await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => void (hits = []));

  it('a schedule of rates holds the test to the rate of the moment', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/r` } }, virtualUsers: 4, durationSec: 2, rateStages: [{ durationSec: 1, target: 10, mode: 'step' }, { durationSec: 1, target: 60, mode: 'step' }] });
    const first = hits.filter((h) => h.at - hits[0]!.at < 1000).length;
    const second = hits.length - first;
    expect(snap.requests).toBe(hits.length);
    // about 10 in the first second, about 60 in the second (wide bounds: a loaded machine)
    expect(first).toBeGreaterThanOrEqual(4);
    expect(first).toBeLessThanOrEqual(22);
    expect(second).toBeGreaterThan(first * 1.5);
    expect(hits.length).toBeLessThanOrEqual(95);
  });

  it('together: the users of a flow reach the step at once', async () => {
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'spike.yaml' }, virtualUsers: 4, durationSec: 30, iterationsPerUser: 2 }, { services: fakeServices({ vars: { base }, timeoutMs: 5000 }), testsDir: dir });
    expect(snap.errors).toBe(0);
    const buys = hits.filter((h) => h.url === '/buy').map((h) => h.at);
    expect(buys).toHaveLength(8);
    // two waves of four, each within a few milliseconds
    for (const wave of [buys.slice(0, 4), buys.slice(4)]) expect(Math.max(...wave) - Math.min(...wave)).toBeLessThan(150);
  });

  it('a step rate holds that step, not the others', async () => {
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'paced.yaml' }, virtualUsers: 4, durationSec: 1 }, { services: fakeServices({ vars: { base }, timeoutMs: 5000 }), testsDir: dir });
    expect(snap.errors).toBe(0);
    const search = hits.filter((h) => h.url === '/search').length;
    expect(search).toBeGreaterThanOrEqual(10);
    expect(search).toBeLessThanOrEqual(30);
  });
});
