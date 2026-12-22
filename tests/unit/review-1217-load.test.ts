/**
 * Review of 2026-12-17, the load engine: a redirect to a remote host is refused when the test may only reach local
 * hosts; the steps of a flow that send nothing are not requests; the series of a finished test covers the whole test;
 * a request without an answer has a response time; what a generator in another thread kept is masked on this side.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { composeSnapshot, runLoadTest, type LoadSnapshot, type LoadTally } from '../../packages/core/src/load/load';
import { LatencyRecorder } from '../../packages/core/src/util/stats';
import { maskSnapshot } from '../../packages/core/src/load/parallel';
import { fitSeries } from '../../packages/core/src/load/series';
import { Redactor } from '../../packages/core/src/util/redact';
import { fakeServices, tempDir } from '../helpers.js';

const tmp = tempDir('tp-review-load-');
let server: Server;
let base = '';
let closedPort = 0;
const hits: Record<string, number> = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    hits[path] = (hits[path] ?? 0) + 1;
    // (remote.invalid never resolves: the name is reserved, and with the fix it is never looked up)
    if (path === '/away') return void res.writeHead(302, { location: 'http://remote.invalid/landed' }).end();
    if (path === '/near') return void res.writeHead(302, { location: '/ok' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // a port nothing listens on: every request to it is refused
  const gone = createServer();
  await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
  closedPort = (gone.address() as AddressInfo).port;
  await new Promise((r) => gone.close(r));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  tmp.cleanup();
});

const http = (url: string) => ({ kind: 'http' as const, request: { method: 'GET', url, headers: [] } });

describe('a load test that may only reach local hosts', () => {
  it('refuses a redirect that leads to a remote host: the request fails and nothing is sent there', async () => {
    const s = await runLoadTest({ target: http(`${base}/away`), virtualUsers: 1, durationSec: 1 }, {});
    expect(s.requests).toBeGreaterThan(0);
    expect(s.errors).toBe(s.requests);
    expect(s.errorCauses?.map((c) => c.cause).join('\n')).toMatch(/redirects to the remote host "remote\.invalid"/);
    // never a failed look-up or connection of the remote name: it was not tried
    expect(Object.keys(s.statusCodes)).toEqual(['ConfigurationError']);
  });

  it('refuses it on the full way too (the sample log reads every request whole)', async () => {
    const s = await runLoadTest({ target: http(`${base}/away`), virtualUsers: 1, durationSec: 1, sampleLog: { every: 1 } }, {});
    expect(s.requests).toBeGreaterThan(0);
    expect(s.errors).toBe(s.requests);
    expect(Object.keys(s.statusCodes)).toEqual(['ConfigurationError']);
  });

  it('still follows a redirect that stays on the local host', async () => {
    const before = hits['/ok'] ?? 0;
    const s = await runLoadTest({ target: http(`${base}/near`), virtualUsers: 1, durationSec: 1 }, {});
    expect(s.errors).toBe(0);
    expect(s.statusCodes['200']).toBe(s.requests);
    expect((hits['/ok'] ?? 0) - before).toBeGreaterThanOrEqual(s.requests);
  });
});

describe('a flow as a load-test scenario', () => {
  it('a delay step keeps its row and is not a request: its wait is in no percentile and no status code', async () => {
    const file = join(tmp.dir, 'think.yaml');
    writeFileSync(
      file,
      [
        'tests:',
        `  - { id: a, name: A, url: "${base}/ok" }`,
        '  - { id: think, name: Think, type: delay, ms: 300, dependsOn: [a] }',
        `  - { id: b, name: B, url: "${base}/ok", dependsOn: [think] }`,
        '',
      ].join('\n'),
    );
    const s = await runLoadTest({ target: { kind: 'flow', file: 'think.yaml' }, virtualUsers: 1, durationSec: 1.5 }, { services: fakeServices(), testsDir: tmp.dir });
    expect(s.errors).toBe(0);
    const row = (name: string) => s.perRequest!.find((p) => p.name === name)!;
    expect(row('Think').requests).toBeGreaterThan(0);
    expect(row('Think').latency.p50).toBeGreaterThanOrEqual(250);
    // the requests of the test are the two that were sent
    expect(s.requests).toBe(row('A').requests + row('B').requests);
    expect(s.latency.count).toBe(s.requests);
    expect(s.latency.max).toBeLessThan(250);
    expect(s.statusCodes['200']).toBe(s.requests);
  });
});

describe('the series of a load test', () => {
  const points = (n: number) => Array.from({ length: n }, (_, i) => ({ t: i + 1, rps: 10, p95: i === 4 ? 900 : 20, errors: 1, vus: i < 10 ? 3 : 2 }));

  it('a finished test longer than ten minutes keeps its whole length, in at most 600 points', () => {
    const fitted = fitSeries(points(1500));
    expect(fitted.length).toBeLessThanOrEqual(600);
    expect(fitted[0]).toEqual({ t: 3, rps: 10, p95: 20, errors: 3, vus: 3 });
    expect(fitted[1]!.p95).toBe(900);
    expect(fitted[fitted.length - 1]!.t).toBe(1500);
    expect(fitted.reduce((n, p) => n + p.errors, 0)).toBe(1500);
    expect(fitSeries(points(600))).toEqual(points(600));
  });

  it('the final snapshot has them; a live one has the last ten minutes', () => {
    const empty: LoadTally = {
      requests: 0,
      errors: 0,
      connFail: 0,
      bytes: 0,
      status: {},
      errKinds: {},
      latency: new LatencyRecorder(),
      ttfb: new LatencyRecorder(),
      newConns: 0,
      reused: 0,
      setupSum: 0,
      iterations: 0,
      dropped: 0,
    };
    const at = (done: boolean): LoadSnapshot => composeSnapshot(empty, { elapsed: 1500, done, activeVUs: 0, series: points(1500) });
    expect(at(true).series[0]!.t).toBe(3);
    expect(at(true).series.length).toBe(500);
    expect(at(false).series.length).toBe(600);
    expect(at(false).series[0]!.t).toBe(901);
  });
});

describe('a request that gets no answer', () => {
  it('has a response time: the percentiles are of every request, not only of the answered ones', async () => {
    const s = await runLoadTest({ target: http(`http://127.0.0.1:${closedPort}/x`), virtualUsers: 1, durationSec: 1 }, {});
    expect(s.requests).toBeGreaterThan(0);
    expect(s.errors).toBe(s.requests);
    expect(s.latency.count).toBe(s.requests);
  });
});

describe('what a generator in another thread kept', () => {
  it('is masked with the secret values this side knows', () => {
    const redactor = new Redactor();
    redactor.addSecret('s3cr3t-value-123');
    const snap = {
      samples: [{ url: 'http://127.0.0.1/x?key=s3cr3t-value-123', cause: 'got s3cr3t-value-123' }],
      errorCauses: [{ cause: 'HTTP 500 for s3cr3t-value-123', count: 2 }],
    } as unknown as LoadSnapshot;
    const masked = maskSnapshot(snap, redactor);
    expect(JSON.stringify(masked)).not.toContain('s3cr3t-value-123');
    expect(masked.errorCauses![0]!.count).toBe(2);
    expect(maskSnapshot(snap, undefined)).toBe(snap);
  });
});
