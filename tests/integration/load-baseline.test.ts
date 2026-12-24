// A load test beside an earlier one: testpion load --baseline, --tolerance and --fail-on-regression.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { baselineFromHistory, compareLoadRuns, loadNumbersOf, parseTolerance, type LoadRunRecord } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

let server: Server;
let base: string;
const t = tempDir('tp-load-baseline-');
beforeAll(async () => {
  server = createServer((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  t.cleanup();
});

const numbers = (more: Partial<ReturnType<typeof loadNumbersOf>> = {}) => ({ p50: 20, p95: 100, p99: 200, throughput: 500, errorRate: 0.01, ...more });

describe('the comparison', () => {
  it('a change within the tolerance is not a regression; slower, fewer or more errors is', () => {
    const same = compareLoadRuns(numbers(), numbers({ p95: 109, throughput: 460, errorRate: 0.019 }));
    expect(same.regressed).toBe(false);
    expect(same.rows.find((r) => r.metric === 'p95')).toMatchObject({ base: 100, now: 109, change: 9, unit: '%', regressed: false });
    expect(compareLoadRuns(numbers(), numbers({ p95: 111 })).rows.filter((r) => r.regressed).map((r) => r.metric)).toEqual(['p95']);
    expect(compareLoadRuns(numbers(), numbers({ throughput: 440 })).rows.filter((r) => r.regressed).map((r) => r.metric)).toEqual(['throughput']);
    const errors = compareLoadRuns(numbers(), numbers({ errorRate: 0.025 }));
    expect(errors.rows.find((r) => r.metric === 'errorRate')).toMatchObject({ base: 1, now: 2.5, change: 1.5, unit: 'points', regressed: true });
    // faster and more is never one
    expect(compareLoadRuns(numbers(), numbers({ p50: 5, p95: 20, p99: 30, throughput: 5000, errorRate: 0 })).regressed).toBe(false);
  });

  it('a millisecond is noise, the tolerance is yours, and other users or another duration is said', () => {
    expect(compareLoadRuns(numbers({ p50: 1.2 }), numbers({ p50: 1.9 })).regressed).toBe(false);
    expect(compareLoadRuns(numbers(), numbers({ p95: 140 }), 50).regressed).toBe(false);
    expect(compareLoadRuns(numbers(), numbers({ p95: 102 }), 0).regressed).toBe(true);
    const c = compareLoadRuns(numbers({ virtualUsers: 10, durationSec: 30 }), numbers({ virtualUsers: 20, durationSec: 30 }));
    expect(c.notes).toEqual(['the baseline ran 10 users, this run 20']);
    expect(parseTolerance('15%')).toBe(15);
    expect(() => parseTolerance('a lot')).toThrow(/--tolerance is a percentage/);
  });

  it('reads a results file and a history record; the last run is the latest of the same test', () => {
    expect(loadNumbersOf({ latency: { p50: 1, p95: 2, p99: 3 }, throughput: 9, errorRate: 0, source: 'GET x' })).toMatchObject({ p50: 1, p95: 2, p99: 3, throughput: 9, name: 'GET x' });
    expect(() => loadNumbersOf({ hello: 1 })).toThrow(/not the results of a load test/);
    const rec = (id: string, name: string, startedAt: string, savedId?: string) => ({ id, name, startedAt, savedId, p50: 1, p95: 2, p99: 3, throughput: 1, errorRate: 0 }) as unknown as LoadRunRecord;
    const history = [rec('a', 'GET x', '2026-01-01'), rec('b', 'GET x', '2026-01-03'), rec('c', 'GET y', '2026-01-04'), rec('d', 'Saved', '2026-01-02', 's1')];
    expect(baselineFromHistory(history, 'last', { name: 'GET x' })?.id).toBe('b');
    expect(baselineFromHistory(history, 'last', { savedId: 's1', name: 'other' })?.id).toBe('d');
    expect(baselineFromHistory(history, 'a', {})?.id).toBe('a');
    expect(baselineFromHistory(history, 'last', { name: 'GET z' })).toBeUndefined();
  });

  it('last:N is the median of the last runs of the same test and shape; a stopped run is no baseline', () => {
    const rec = (day: number, p95: number, over = {}) => ({ id: `r${day}`, name: 'GET x', startedAt: `2026-01-0${day}`, p50: 1, p95, p99: p95, throughput: 100 + day, errorRate: 0, requests: 10, virtualUsers: 5, durationSec: 10, ...over }) as unknown as LoadRunRecord;
    const history = [rec(1, 500), rec(2, 100), rec(3, 104), rec(4, 900), rec(5, 102), rec(6, 1, { stopped: true }), rec(7, 7, { virtualUsers: 50 })];
    expect(baselineFromHistory(history, 'last:3', { name: 'GET x', virtualUsers: 5, durationSec: 10 })).toMatchObject({ id: 'median of 3 runs', startedAt: '2026-01-03', p95: 104, throughput: 104 });
    expect(baselineFromHistory(history, 'last:4', { name: 'GET x', virtualUsers: 5, durationSec: 10 })?.p95).toBe(103);
    expect(baselineFromHistory(history.slice(0, 6), 'last', { name: 'GET x' })?.id).toBe('r5');
    expect(baselineFromHistory(history.slice(0, 1), 'last:5', { name: 'GET x' })?.id).toBe('r1');
    expect(baselineFromHistory([], 'last:5', { name: 'GET x' })).toBeUndefined();
    expect(() => baselineFromHistory(history, 'last:1', { name: 'GET x' })).toThrow(/from 2 to 50/);
  });
});

describe('testpion load --baseline', () => {
  const run = (...more: string[]) => runCli(['load', `${base}/x`, '--vus', '2', '--duration', '1', ...more], { cwd: t.real, home: join(t.real, 'home') });

  it('a run is compared with the results file of an earlier one, and the comparison is in --json', async () => {
    const first = await run('--json', 'base.json');
    expect(first.status, first.out + first.err).toBe(0);
    const again = await run('--baseline', 'base.json', '--tolerance', '1000', '--fail-on-regression', '--json', 'now.json');
    expect(again.status, again.out + again.err).toBe(0);
    expect(again.out).toMatch(/Against the baseline of \d{4}-.* \(tolerance 1000%\)/);
    expect(again.out).toMatch(/✓ p95 latency \(ms\)/);
    const now = JSON.parse(readFileSync(join(t.real, 'now.json'), 'utf8'));
    expect(now.baseline).toMatchObject({ tolerancePct: 1000, regressed: false });
    expect(now.baseline.rows.map((r: { metric: string }) => r.metric)).toEqual(['p50', 'p95', 'p99', 'throughput', 'errorRate']);
    expect(now.virtualUsers).toBe(2);
  }, 120_000);

  it('a run that is slower than its baseline fails the pipeline only when asked to', async () => {
    // a baseline no real run can match: a hundred times the throughput
    const b = JSON.parse(readFileSync(join(t.real, 'base.json'), 'utf8'));
    writeFileSync(join(t.real, 'fast.json'), JSON.stringify({ ...b, throughput: b.throughput * 100 }));
    const told = await run('--baseline', 'fast.json');
    expect(told.status, told.out + told.err).toBe(0);
    expect(told.out).toMatch(/✗ throughput \(req\/s\)/);
    const failed = await run('--baseline', 'fast.json', '--fail-on-regression');
    expect(failed.status).toBe(1);
  }, 120_000);

  it('what cannot be a baseline is said before anything is sent', async () => {
    writeFileSync(join(t.real, 'other.json'), '{"hello":1}');
    const notResults = await run('--baseline', 'other.json');
    expect(notResults.status).not.toBe(0);
    expect(notResults.err + notResults.out).toMatch(/not the results of a load test/);
    expect(notResults.out).not.toMatch(/Load test results/);
    const alone = await run('--fail-on-regression');
    expect(alone.err + alone.out).toMatch(/give it with --baseline/);
    const tol = await run('--baseline', 'base.json', '--tolerance', 'much');
    expect(tol.err + tol.out).toMatch(/--tolerance is a percentage/);
    const missing = await run('--baseline', 'load-nosuchrun');
    expect(missing.err + missing.out).toMatch(/no such file, and no run with this id/);
  }, 120_000);
});
