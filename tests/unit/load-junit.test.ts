import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadJunitXml, WorkspaceStore } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const snap = (errorRate: number) => ({ requests: 200, errorRate }) as never;
const at = '2026-01-01T00:00:00.000Z';

describe('a load test as JUnit', () => {
  it('a test case per rule, with what it was', () => {
    const rule = (expr: string, passed: boolean, actual: number, percent = false) => ({ expr, metric: 'x', op: '<' as const, value: 1, passed, actual, percent });
    const x = loadJunitXml({ name: 'A & B', snapshot: snap(0.5), startedAt: at, durationSec: 10, thresholds: [rule('p95<500', true, 100), rule('errors<1%', false, 50, true)] });
    expect(x).toContain('<testsuites name="A &amp; B" tests="2" failures="1"');
    expect(x).toContain('<failure message="errors&lt;1%: it was 50%"/>');
  });

  it('without rules the error rate decides, as the exit code does; a stop or a regression is a case of its own', () => {
    expect(loadJunitXml({ name: 'L', snapshot: snap(0.05), startedAt: at, durationSec: 1 })).toContain('failures="0"');
    expect(loadJunitXml({ name: 'L', snapshot: snap(0.06), startedAt: at, durationSec: 1 })).toContain('6.00% of 200 requests failed');
    expect(loadJunitXml({ name: 'L', snapshot: snap(0), startedAt: at, durationSec: 1, failure: 'Worse than the baseline' })).toContain('tests="2" failures="1"');
  });
});

describe('testpion load --saved --junit (what a pipeline runs)', () => {
  const t = tempDir('tp-load-junit-');
  const server = createServer((_q, r) => void r.end('ok'));
  let ws = '';
  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const store = WorkspaceStore.create((ws = join(t.dir, 'ws')), 'Load');
    store.saveLibrary('load-tests', { schemaVersion: '1.0', folders: [], items: [{ id: 'l1', name: 'Quick', data: { kind: 'http', method: 'GET', url, vus: 1, duration: 1, thresholds: 'errors<1%\np95<0.0001' } }] } as never);
    store.close();
  });
  afterAll(() => {
    server.close();
    t.cleanup();
  });

  it('writes the file and exits as its rules say', async () => {
    const file = join(t.dir, 'junit.xml');
    const r = await runCli(['load', '--saved', 'Quick', '-w', ws, '--junit', file], { home: join(t.dir, 'home') });
    expect(r.status, r.err).toBe(1);
    expect(existsSync(file)).toBe(true);
    const x = readFileSync(file, 'utf8');
    expect(x).toContain('<testsuites name="Quick" tests="2" failures="1"');
    expect(x).toContain('p95&lt;0.0001: it was');
  }, 60_000);
});
