import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mergeSamples, readJtl, Redactor, runLoad, runLoadTest, sampleOptions, samplesJsonl, samplesJtl } from '../../packages/core/src/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server: Server;
let base: string;
let dir: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url?.startsWith('/down')) return res.writeHead(503, { 'content-type': 'application/json', 'set-cookie': 'sid=abc123; Path=/' }).end(JSON.stringify({ error: 'pool exhausted', password: 'hunter2', echo: body.slice(0, 20) }));
      if (req.url === '/big') return res.writeHead(500, { 'content-type': 'text/plain' }).end('x'.repeat(10_000));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-loadsamples-'));
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});

describe('the sample log of a load test', () => {
  it('the options: defaults, bounds, off', () => {
    expect(sampleOptions(undefined)).toEqual({ failures: 100, every: 0, keep: 100, bodyBytes: 2048 });
    expect(sampleOptions({ failures: 5000, keep: -1, bodyBytes: 1e9, every: 2.9 })).toEqual({ failures: 1000, every: 2, keep: 100, bodyBytes: 65536 });
    expect(sampleOptions(false)).toEqual({ failures: 0, every: 0, keep: 0, bodyBytes: 0 });
  });

  it('nothing failed: nothing is kept, and nothing is asked of the test', async () => {
    const s = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/ok` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 5 });
    expect(s.requests).toBe(10);
    expect(s.samples).toBeUndefined();
  });

  it('failures are kept: the first as it was counted, the next ones with what was sent and what came back, secrets masked', async () => {
    const s = await runLoadTest(
      { target: { kind: 'http', request: { method: 'POST', url: `${base}/down?api_key=s3cret`, headers: [{ key: 'Authorization', value: 'Bearer tok-123', enabled: true }], body: { type: 'json', content: '{"name":"Rex","password":"hunter2"}' } } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 4 },
      { redactor: new Redactor() },
    );
    expect(s.samples).toHaveLength(4);
    const [first, second] = s.samples!;
    expect(first).toMatchObject({ user: 1, method: 'POST', status: 503, failed: true, cause: 'HTTP 503' });
    expect(first!.url).not.toContain('s3cret');
    expect(first!.response).toBeUndefined();
    // the sends after a failure are read whole
    expect(s.samples!.slice(1).every((x) => !!x.response)).toBe(true);
    expect(second).toMatchObject({ status: 503, failed: true, method: 'POST', response: { size: expect.any(Number) } });
    expect(second!.response!.body).toContain('pool exhausted');
    const text = JSON.stringify(s.samples);
    for (const secret of ['tok-123', 'hunter2', 's3cret', 'abc123']) expect(text).not.toContain(secret);
    expect(second!.request!.headers.some(([k]) => k.toLowerCase() === 'authorization')).toBe(true);
    expect(s.samples!.map((x) => x.t)).toEqual([...s.samples!.map((x) => x.t)].sort((a, b) => a - b));
    // counted as before
    expect(s).toMatchObject({ requests: 4, errors: 4, errorCauses: [{ cause: 'HTTP 503', count: 4 }] });
  });

  it('bounded: so many failures, so much of a body; off keeps none', async () => {
    const few = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/big` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 10, sampleLog: { failures: 3, bodyBytes: 100 } });
    expect(few.errors).toBe(20);
    expect(few.samples).toHaveLength(3);
    const whole = few.samples!.find((x) => x.response);
    expect(whole!.response).toMatchObject({ size: 10_000, truncated: true });
    expect(whole!.response!.body).toHaveLength(100);
    const off = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/big` } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 3, sampleLog: false });
    expect(off.samples).toBeUndefined();
    expect(off.errors).toBe(3);
  });

  it('one request in N is kept too (the latest), with the request of a collection it was', async () => {
    const s = await runLoadTest({
      target: { kind: 'sequence', requests: [{ name: 'Home', request: { method: 'GET', url: `${base}/ok` } }, { name: 'Pay', request: { method: 'GET', url: `${base}/down` } }] },
      virtualUsers: 1,
      durationSec: 20,
      iterationsPerUser: 6,
      onError: 'continue',
      sampleLog: { every: 3, keep: 2 },
    });
    expect(s.requests).toBe(12);
    const ok = s.samples!.filter((x) => !x.failed);
    const bad = s.samples!.filter((x) => x.failed);
    expect(bad).toHaveLength(6);
    expect(bad.every((x) => x.name === 'Pay' && x.user === 1)).toBe(true);
    expect(ok.length).toBeGreaterThan(0);
    expect(ok.length).toBeLessThanOrEqual(2);
    expect(ok[0]).toMatchObject({ name: 'Home', status: 200, response: { body: '{"ok":true}' } });
  });

  it('a request that never answers is kept with its cause', async () => {
    const s = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: 'http://127.0.0.1:9/none' } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2, allowRemoteHosts: false });
    expect(s.samples!.length).toBeGreaterThan(0);
    expect(s.samples![0]).toMatchObject({ failed: true, method: 'GET', url: 'http://127.0.0.1:9/none' });
    expect(s.samples![0]!.cause).toMatch(/NetworkError|TimeoutError/);
  });

  it('several generators: one log, in time order, within the same bounds', async () => {
    const s = await runLoad({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 4, durationSec: 20, iterationsPerUser: 5, sampleLog: { failures: 6 } }, {}, { workers: 2 });
    expect(s.errors).toBe(20);
    expect(s.samples).toHaveLength(6);
    expect(mergeSamples([[{ t: 2, ms: 1, failed: true }, { t: 5, ms: 1, failed: false }], [{ t: 1, ms: 1, failed: true }, { t: 3, ms: 1, failed: false }]], { failures: 1, keep: 1 }).map((x) => x.t)).toEqual([1, 5]);
  });

  it('written as JSON Lines, and in the columns of a JMeter results file that reads back', async () => {
    const s = await runLoadTest({ target: { kind: 'sequence', requests: [{ name: 'Pay, "now"', request: { method: 'GET', url: `${base}/down` } }] }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 3 });
    const lines = samplesJsonl(s.samples!).trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({ name: 'Pay, "now"', failed: true });
    expect(samplesJsonl([])).toBe('');
    const file = join(dir, 'samples.jtl');
    writeFileSync(file, samplesJtl(s.samples!, '2026-11-02T09:00:00.000Z'));
    const back = await readJtl(file);
    expect(back).toMatchObject({ samples: 3, format: 'csv' });
    expect(back.snapshot).toMatchObject({ requests: 3, errors: 3, statusCodes: { '503': 3 } });
    expect(back.snapshot.perRequest![0]!.name).toBe('Pay, "now"');
    expect(back.snapshot.errorCauses).toEqual([{ step: 'Pay, "now"', cause: 'HTTP 503', count: 3 }]);
  });
});
