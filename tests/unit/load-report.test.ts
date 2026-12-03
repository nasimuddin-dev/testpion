import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateThresholds, LatencyRecorder, readJtl, runLoad, runLoadTest } from '../../packages/core/src/index.js';
import { apdexRating, loadReportHtml } from '../../packages/shared/src/index.js';

let server: Server;
let base: string;
let dir: string;
const T0 = Date.UTC(2026, 10, 2, 9, 0, 0);
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/down') return res.writeHead(503).end('down');
    if (req.url === '/slow') return void setTimeout(() => res.writeHead(200).end('ok'), 120);
    res.writeHead(200).end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-loadreport-'));
  // 10 seconds, 20 samples a second: Home (100 ms) and Pay (300 ms); every 10th Pay fails
  const lines = ['timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect'];
  let n = 0;
  for (let s = 0; s < 10; s++)
    for (let i = 0; i < 20; i++) {
      const pay = i % 2 === 1;
      const fail = pay && ++n % 10 === 0;
      lines.push([T0 + s * 1000 + i * 50, pay ? 300 : 100, pay ? 'Pay <b>' : 'Home', fail ? 503 : 200, fail ? 'Service Unavailable' : 'OK', 'Buyers 1-1', 'text', !fail, '', 1200, 150, 5, 5, 'http://shop.test/x', pay ? 280 : 90, 0, 0].join(','));
    }
  writeFileSync(join(dir, 'run.jtl'), lines.join('\n') + '\n');
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});

describe('the load report: APDEX, the distribution, the page', () => {
  it('a recorder counts the samples at or below a bound: exact, then within a bucket', () => {
    const exact = new LatencyRecorder();
    for (const v of [5, 10, 10, 20, 400]) exact.record(v);
    expect(exact.countsBelow([1, 10, 100, 400, 1000])).toEqual([0, 3, 4, 5, 5]);
    expect(new LatencyRecorder().countsBelow([10])).toEqual([0]);
    const approx = new LatencyRecorder({ exactUpTo: 100 });
    for (let i = 0; i < 10_000; i++) approx.record(i % 2 ? 300 : 100);
    expect(approx.approximate).toBe(true);
    expect(approx.countsBelow([50, 200, 1000])).toEqual([0, 5000, 10_000]);
    // a recorder taken apart and put together again counts the same
    const again = new LatencyRecorder({ exactUpTo: 100 });
    again.absorb(approx.dump());
    expect(again.countsBelow([200])).toEqual([5000]);
  });

  it('APDEX: satisfied within T, tolerated within 4 T, a failed request never counts', async () => {
    const s = (await readJtl(join(dir, 'run.jtl'), { apdexMs: 200 })).snapshot;
    // 100 Home at 100 ms; 100 Pay at 300 ms, 10 of them failed
    expect(s.apdex).toEqual({ t: 200, score: 0.725, satisfied: 100, tolerating: 90, frustrated: 10 });
    expect((await readJtl(join(dir, 'run.jtl'))).snapshot.apdex).toMatchObject({ t: 500, satisfied: 190, tolerating: 0, frustrated: 10, score: 0.95 });
    expect((await readJtl(join(dir, 'run.jtl'), { apdexMs: 50 })).snapshot.apdex).toMatchObject({ satisfied: 0, tolerating: 100, score: 0.25 });
    expect(evaluateThresholds(['apdex>=0.7', 'apdex>0.9', 'apdex[Home]>0.5'], s).map((t) => [t.passed, t.actual])).toEqual([[true, 0.73], [false, 0.73], [false, undefined]]);
    expect([1, 0.9, 0.75, 0.6, 0.2].map(apdexRating)).toEqual(['excellent', 'good', 'fair', 'poor', 'unacceptable']);
  });

  it('the distribution: round bounds from the fastest to the slowest request, every request once', async () => {
    const s = (await readJtl(join(dir, 'run.jtl'))).snapshot;
    expect(s.distribution).toEqual([{ upTo: 100, count: 100 }, { upTo: 200, count: 0 }, { upTo: 300, count: 100 }]);
  });

  it('a test that ran: failed answers are frustrated, and several threads add up', async () => {
    const bad = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 3 });
    expect(bad.apdex).toEqual({ t: 500, score: 0, satisfied: 0, tolerating: 0, frustrated: 6 });
    const slow = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/slow` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 3, apdexMs: 100 });
    expect(slow.apdex).toMatchObject({ t: 100, satisfied: 0, tolerating: 6, score: 0.5 });
    expect(slow.distribution!.reduce((n, b) => n + b.count, 0)).toBe(6);
    const mixed = await runLoadTest({
      target: { kind: 'sequence', requests: [{ name: 'Ok', request: { method: 'GET', url: `${base}/ok` } }, { name: 'Down', request: { method: 'GET', url: `${base}/down` } }] },
      virtualUsers: 1,
      durationSec: 20,
      iterationsPerUser: 5,
    });
    expect(mixed.apdex).toMatchObject({ satisfied: 5, frustrated: 5, score: 0.5 });
    const threads = await runLoad({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 3 }, {}, { workers: 2 });
    expect(threads.apdex).toMatchObject({ satisfied: 0, frustrated: threads.requests, score: 0 });
    expect(threads.requests).toBeGreaterThan(0);
  });

  it('the page: self-contained, no scripts, the verdict, charts, tables; every value escaped', async () => {
    const r = await readJtl(join(dir, 'run.jtl'));
    const html = loadReportHtml({ title: 'Shop <checkout>', snapshot: r.snapshot, target: 'GET http://shop.test/x', environment: 'staging', startedAt: r.startedAt, thresholds: evaluateThresholds(['p95<400', 'errors<1%'], r.snapshot), config: [['Users', 5], ['Ramp up', '']], generatedAt: '2026-12-03T10:00:00.000Z' });
    expect(html).toContain('<title>Shop &lt;checkout&gt;</title>');
    expect(html).not.toMatch(/<script|https?:\/\/(?!shop\.test)/);
    expect(html).toContain('✗ Failed');
    expect(html).toContain('<td>errors&lt;1%</td><td class="n">5%</td><td class="bad">✗ lost</td>');
    for (const chart of ['Throughput', 'Response time (p95)', 'Errors', 'Users', 'Response time distribution']) expect(html).toContain(`<h3>${chart} <small>`);
    expect(html.match(/<svg /g)).toHaveLength(5);
    expect(html).toContain('<b>0.95</b><i>excellent, satisfied within 500 ms</i>');
    expect(html).toContain('<td>Pay &lt;b&gt;</td><td class="n">100</td><td class="n">10</td><td class="n">10%</td>');
    expect(html).toContain('<td>HTTP 503</td><td>Pay &lt;b&gt;</td><td class="n">10</td>');
    expect(html).toContain('<td>503</td><td class="n">10</td><td class="n">5%</td>');
    expect(html).toContain('<td>Users</td><td>5</td>');
    expect(html).not.toContain('Ramp up');
    // a hover target names its time and value
    expect(html).toContain('<title>1 s: 20 requests a second</title>');
    expect(html).toContain('<title>200 ms to 300 ms: 100 requests (50%)</title>');
    // no errors: no error chart, no verdict without rules
    const clean = loadReportHtml({ title: 'Ok', snapshot: { ...r.snapshot, errors: 0, errorCauses: undefined } });
    expect(clean).not.toContain('<h3>Errors');
    expect(clean).not.toContain('class="verdict');
  });
});
