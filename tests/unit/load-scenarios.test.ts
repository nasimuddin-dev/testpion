import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadReportHtml } from '../../packages/shared/src/index.js';
import { checkScenarios, parseScenario, runLoadTest, scenarioOfUser } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let dir: string;
let seen: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url?.startsWith('/pay')) return res.writeHead(500).end('no');
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-loadscen-'));
  writeFileSync(join(dir, 'browse.yaml'), `tests:\n  - name: Home\n    url: "${base}/home?s={{$scenario}}&u={{$user}}"\n  - name: Search\n    url: "${base}/search"\n`);
  writeFileSync(join(dir, 'buy.yaml'), `tests:\n  - name: Cart\n    url: "${base}/cart?s={{$scenario}}&u={{$user}}"\n  - name: Pay\n    url: "${base}/pay"\n    load: { transaction: Checkout }\n    assertions: [{ type: status, expected: 200 }]\n`);
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => void (seen = []));

describe('several scenarios: the words', () => {
  it('a scenario is a file, with a weight and a name when given', () => {
    expect(parseScenario('rest/browse.yaml')).toEqual({ file: 'rest/browse.yaml' });
    expect(parseScenario('rest/browse.yaml:70')).toEqual({ file: 'rest/browse.yaml', weight: 70 });
    expect(parseScenario(' Buyers = rest/checkout.yaml:30% ')).toEqual({ name: 'Buyers', file: 'rest/checkout.yaml', weight: 30 });
    expect(() => parseScenario(' ')).toThrow(/file:weight/);
  });

  it('names come from the files and are told apart; one scenario, or a weight of zero, is refused', () => {
    expect(checkScenarios([{ file: 'a/flow.yaml' }, { file: 'b/flow.yaml', weight: 3 }, { file: 'c.yml', name: 'Buy' }])).toEqual([
      { file: 'a/flow.yaml', name: 'flow', weight: 1 },
      { file: 'b/flow.yaml', name: 'flow 2', weight: 3 },
      { file: 'c.yml', name: 'Buy', weight: 1 },
    ]);
    expect(() => checkScenarios([{ file: 'a.yaml' }])).toThrow(/at least two/);
    expect(() => checkScenarios([{ file: 'a.yaml' }, { file: 'b.yaml', weight: 0 }])).toThrow(/above zero/);
  });

  it('the users are shared out by weight, evenly from the first user on, the same every time', () => {
    const of = scenarioOfUser([3, 1]);
    const first = Array.from({ length: 8 }, (_, i) => of(i));
    expect(first.filter((x) => x === 0)).toHaveLength(6);
    expect(first.slice(0, 4).filter((x) => x === 1)).toHaveLength(1);
    expect(Array.from({ length: 8 }, (_, i) => scenarioOfUser([3, 1])(i))).toEqual(first);
    // 70 / 30 over a hundred users
    const big = scenarioOfUser([70, 30]);
    expect(Array.from({ length: 100 }, (_, i) => big(i)).filter((x) => x === 1)).toHaveLength(30);
  });
});

describe('several scenarios in one load test', () => {
  it('together: every user belongs to one scenario; a row per scenario, the steps named after theirs', async () => {
    const snap = await runLoadTest(
      { target: { kind: 'flow', file: 'browse.yaml', scenarios: [{ file: 'browse.yaml', name: 'Browse', weight: 3 }, { file: 'buy.yaml', weight: 1 }] }, virtualUsers: 4, durationSec: 30, iterationsPerUser: 2 },
      { services: fakeServices({ timeoutMs: 5000 }), testsDir: dir },
    );
    expect(snap.scenarioOrder).toBe('together');
    expect(snap.scenarios!.map((s) => [s.name, s.share, s.iterations, s.failed, s.requests, s.errors])).toEqual([
      ['Browse', 0.75, 6, 0, 12, 0],
      ['buy', 0.25, 2, 2, 4, 2],
    ]);
    expect(snap.perRequest!.map((p) => [p.name, p.requests, p.errors])).toEqual([
      ['Browse / Home', 6, 0],
      ['Browse / Search', 6, 0],
      ['buy / Cart', 2, 0],
      ['buy / Pay', 2, 2],
      ['buy / Checkout', 2, 2],
    ]);
    expect(snap.iteration).toMatchObject({ count: 8, failed: 2 });
    expect(snap.errorCauses![0]).toMatchObject({ step: 'buy / Pay', count: 2 });
    // a user keeps its scenario, and the flow knows its name
    const who = (path: string) => new Set(seen.filter((u) => u.startsWith(path)).map((u) => u.split('?')[1]));
    expect(who('/home').size).toBe(3);
    expect([...who('/home')].every((q) => q!.startsWith('s=Browse&'))).toBe(true);
    expect(who('/cart').size).toBe(1);
    expect([...who('/cart')][0]).toMatch(/^s=buy&u=\d$/);
    // the report has the table
    expect(loadReportHtml({ title: 'T', snapshot: snap, generatedAt: '2026-12-03T00:00:00Z' })).toContain('Per scenario');
  });

  it('in sequence: all the users run the first, then the next, each for its share of the time', async () => {
    const snap = await runLoadTest(
      { target: { kind: 'flow', file: 'browse.yaml', scenarios: [{ file: 'browse.yaml' }, { file: 'buy.yaml' }], order: 'sequence' }, virtualUsers: 2, durationSec: 2, thinkTimeMs: 50 },
      { services: fakeServices({ timeoutMs: 5000 }), testsDir: dir },
    );
    expect(snap.scenarioOrder).toBe('sequence');
    const [browse, buy] = snap.scenarios!;
    expect(browse!.iterations).toBeGreaterThan(2);
    expect(buy!.iterations).toBeGreaterThan(2);
    expect(seen[0]).toMatch(/^\/home/);
    expect(seen[seen.length - 1]).toMatch(/^\/(cart|pay)/);
    // the first scenario's requests end where the second one's begin (a run in flight may finish)
    const lastHome = seen.map((u) => u.startsWith('/home')).lastIndexOf(true);
    const firstCart = seen.findIndex((u) => u.startsWith('/cart'));
    expect(lastHome).toBeLessThan(firstCart + 4);
  }, 20_000);

  it('one scenario alone, or a file outside tests/, is refused before anything is sent', async () => {
    const run = (scenarios: Array<{ file: string }>) => runLoadTest({ target: { kind: 'flow', file: 'browse.yaml', scenarios }, virtualUsers: 1, durationSec: 1 }, { services: fakeServices(), testsDir: dir });
    await expect(run([{ file: 'browse.yaml' }])).rejects.toThrow(/at least two/);
    await expect(run([{ file: 'browse.yaml' }, { file: '../outside.yaml' }])).rejects.toThrow(/inside tests/);
    expect(seen).toEqual([]);
  });
});
