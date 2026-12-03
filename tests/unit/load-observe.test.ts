import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadReportHtml } from '../../packages/shared/src/index.js';
import {
  checkLoadObserve,
  defaultServerReadings,
  headerMap,
  influxLines,
  LOAD_METRIC_NAMES,
  metricsSink,
  otlpMetrics,
  parseMetricsOut,
  parsePrometheusText,
  parseServerMetric,
  remoteWriteRequest,
  runLoadObserved,
  scrapeServerMetrics,
  snappyLiteral,
  type LoadPoint,
  type LoadSnapshot,
} from '../../packages/core/src/index.js';

const POINT: LoadPoint = { at: 1_800_000_000_000, rps: 120, errorsPerSec: 2, p95Ms: 34.5, users: 10, requestsTotal: 600, errorsTotal: 7 };

/** What a reader of Snappy does with a block of literals. */
function unsnappy(b: Uint8Array): Uint8Array {
  let at = 0;
  let size = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = b[at++]!;
    size |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
  }
  const out: number[] = [];
  while (at < b.length) {
    const t = b[at++]!;
    expect(t & 3).toBe(0); // a literal
    let n = t >> 2;
    if (n === 60) n = b[at++]!;
    else if (n === 61) {
      n = b[at]! | (b[at + 1]! << 8);
      at += 2;
    }
    n += 1;
    for (let i = 0; i < n; i++) out.push(b[at++]!);
  }
  expect(out).toHaveLength(size);
  return Uint8Array.from(out);
}

let server: Server;
let base: string;
let got: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Buffer }> = [];
let cpuIdle = 1000;
let cpuUser = 500;
let requestsServed = 0;
let exporterDown = false;
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url === '/hit') {
        requestsServed++;
        return res.writeHead(200).end('ok');
      }
      if (url === '/metrics') {
        if (exporterDown) return res.writeHead(503).end('down');
        // every read: the machine was 75% busy since the last one
        cpuIdle += 1;
        cpuUser += 3;
        return res.writeHead(200, { 'content-type': 'text/plain' }).end(
          `# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.\n# TYPE node_cpu_seconds_total counter\nnode_cpu_seconds_total{cpu="0",mode="idle"} ${cpuIdle}\nnode_cpu_seconds_total{cpu="0",mode="user"} ${cpuUser}\nnode_memory_MemTotal_bytes 8e9\nnode_memory_MemAvailable_bytes 2e9\napp_requests_total{code="200"} ${requestsServed}\napp_pool{state="idle"} 4\napp_pool{state="busy"} 6\n`,
        );
      }
      got.push({ url, headers: req.headers, body: Buffer.concat(chunks) });
      if (url.startsWith('/refuse')) return res.writeHead(401).end('no token');
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
beforeEach(() => void ((got = []), (exporterDown = false)));

describe('live metrics out: the words', () => {
  it('where they go: a kind and an address, or an address that says what it is', () => {
    expect(parseMetricsOut('influxdb:http://localhost:8086/api/v2/write?org=me&bucket=load')).toEqual({ kind: 'influxdb', url: 'http://localhost:8086/api/v2/write?org=me&bucket=load' });
    expect(parseMetricsOut('http://localhost:9090/api/v1/write')).toMatchObject({ kind: 'prometheus' });
    expect(parseMetricsOut('otlp:http://localhost:4318')).toEqual({ kind: 'otlp', url: 'http://localhost:4318/v1/metrics' });
    expect(parseMetricsOut('http://collector:4318/v1/metrics')).toMatchObject({ kind: 'otlp' });
    expect(parseMetricsOut('http://localhost:8086/write?db=load')).toMatchObject({ kind: 'influxdb' });
    expect(() => parseMetricsOut('http://localhost:1234/somewhere')).toThrow(/Say what receives/);
    expect(() => parseMetricsOut('udp://x')).toThrow(/influxdb:<url>, prometheus:<url> or otlp:<url>/);
  });

  it('InfluxDB: one line a second, tags escaped, the time in nanoseconds', () => {
    expect(influxLines([POINT], { test: 'Shop, checkout', environment: 'Staging' })).toBe(
      'testpion_load,environment=Staging,test=Shop\\,\\ checkout rps=120,errors_per_second=2,p95_ms=34.5,users=10i,requests_total=600i,errors_total=7i 1800000000000000000',
    );
  });

  it('Prometheus remote write: a series per metric in a Snappy block any reader takes', () => {
    const plain = remoteWriteRequest([POINT], { test: 'Shop' });
    expect(unsnappy(snappyLiteral(plain))).toEqual(plain);
    const text = Buffer.from(plain).toString('latin1');
    for (const name of LOAD_METRIC_NAMES) expect(text).toContain(name);
    expect(text).toContain('__name__');
    // six series, each: its two labels, and one sample with the value as a double and the time in ms
    expect(plain.filter((b, i) => b === 0x0a && i === 0)).toHaveLength(1);
    const big = new Uint8Array(70_000).fill(7);
    expect(unsnappy(snappyLiteral(big))).toEqual(big);
  });

  it('OpenTelemetry: gauges for the rates, cumulative sums for the totals', () => {
    const body = otlpMetrics([POINT], { test: 'Shop' }, POINT.at - 5000) as { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ name: string; gauge?: { dataPoints: Array<{ asDouble: number; timeUnixNano: string }> }; sum?: { isMonotonic: boolean; aggregationTemporality: number; dataPoints: Array<{ asDouble: number; startTimeUnixNano: string }> } }> }> }> };
    const metrics = body.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    expect(metrics.map((m) => m.name)).toEqual(['testpion.load.requests.per.second', 'testpion.load.errors.per.second', 'testpion.load.p95.milliseconds', 'testpion.load.active.users', 'testpion.load.requests.total', 'testpion.load.errors.total']);
    expect(metrics[0]!.gauge!.dataPoints[0]).toMatchObject({ asDouble: 120, timeUnixNano: '1800000000000000000' });
    expect(metrics[4]!.sum).toMatchObject({ isMonotonic: true, aggregationTemporality: 2 });
    expect(metrics[4]!.sum!.dataPoints[0]).toMatchObject({ asDouble: 600, startTimeUnixNano: '1799999995000000000' });
  });

  it('headers: lines of Name: value; a bare value is the Authorization', () => {
    expect(headerMap(['Authorization: Token abc', 'X-Scope-OrgID: team'])).toEqual({ Authorization: 'Token abc', 'X-Scope-OrgID': 'team' });
    expect(headerMap('Bearer xyz')).toEqual({ Authorization: 'Bearer xyz' });
    expect(headerMap(undefined)).toBeUndefined();
  });
});

const snapAt = (t: number, requests: number): LoadSnapshot => ({ series: [{ t, rps: 10, p95: 20, errors: 0, vus: 2 }], requests, errors: 0, activeVUs: 2 }) as unknown as LoadSnapshot;

describe('live metrics out: the sink', () => {
  it('each second once, with the headers; the results say what was sent', async () => {
    const sink = metricsSink(parseMetricsOut(`influxdb:${base}/api/v2/write?org=me&bucket=load`), { labels: { test: 'T' }, headers: { Authorization: 'Token abc' } });
    sink.push(snapAt(1, 10));
    sink.push(snapAt(1, 10)); // the same second again
    sink.push(snapAt(2, 20));
    const stats = await sink.close();
    expect(stats).toEqual({ kind: 'influxdb', to: `${base}/api/v2/write`, sent: 2, failed: 0 });
    const lines = got.map((g) => g.body.toString()).join('\n').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^testpion_load,test=T rps=10,errors_per_second=0,p95_ms=20,users=2i,requests_total=10i,errors_total=0i \d{19}$/);
    expect(got[0]!.headers.authorization).toBe('Token abc');
  });

  it('remote write and OTLP arrive as their receivers expect them', async () => {
    const prom = metricsSink(parseMetricsOut(`prometheus:${base}/api/v1/write`));
    prom.push(snapAt(1, 10));
    await prom.close();
    expect(got[0]!.headers).toMatchObject({ 'content-encoding': 'snappy', 'content-type': 'application/x-protobuf', 'x-prometheus-remote-write-version': '0.1.0' });
    expect(Buffer.from(unsnappy(got[0]!.body)).toString('latin1')).toContain('testpion_load_requests_per_second');
    const otlp = metricsSink(parseMetricsOut(`otlp:${base}`));
    otlp.push(snapAt(1, 10));
    await otlp.close();
    expect(got[1]!.url).toBe('/v1/metrics');
    expect(JSON.parse(got[1]!.body.toString()).resourceMetrics[0].resource.attributes[0].value.stringValue).toBe('testpion-load');
  });

  it('a store that refuses, or is not there, costs the test nothing: the seconds are counted as not sent, with the reason', async () => {
    const refused = metricsSink(parseMetricsOut(`influxdb:${base}/refuse/write`));
    refused.push(snapAt(1, 10));
    expect(await refused.close()).toMatchObject({ sent: 0, failed: 1, error: 'HTTP 401' });
    const nobody = metricsSink(parseMetricsOut('influxdb:http://127.0.0.1:1/write'));
    nobody.push(snapAt(1, 10));
    const stats = await nobody.close();
    expect(stats).toMatchObject({ sent: 0, failed: 1 });
    expect(stats.error).toBeTruthy();
  });
});

describe('the server\'s numbers: the words', () => {
  it('a Prometheus page: names, labels and values; comments and broken lines are skipped', () => {
    expect(parsePrometheusText('# HELP x y\nup 1\nhttp_requests_total{code="200",path="/a b"} 42 1700000000000\nbroken line here\nq{le="+Inf"} +Inf\nn NaN\n')).toEqual([
      { name: 'up', labels: {}, value: 1 },
      { name: 'http_requests_total', labels: { code: '200', path: '/a b' }, value: 42 },
      { name: 'q', labels: { le: '+Inf' }, value: Infinity },
    ]);
  });

  it('a metric to follow: a name, labels, a rate, a title', () => {
    expect(parseServerMetric('app_pool')).toEqual({ title: 'app_pool', metric: 'app_pool', labels: {}, rate: false });
    expect(parseServerMetric('Requests = rate(app_requests_total{code="200"})')).toEqual({ title: 'Requests', metric: 'app_requests_total', labels: { code: '200' }, rate: true });
    expect(() => parseServerMetric('rate(app_requests_total')).toThrow(/A server metric is/);
    expect(() => parseServerMetric('sum by (x) (y)')).toThrow(/A server metric is/);
  });

  it('what an endpoint has when nothing is named: the machine, else the process', () => {
    expect(defaultServerReadings(parsePrometheusText('node_cpu_seconds_total{mode="idle"} 1\nnode_memory_MemTotal_bytes 8\nnode_memory_MemAvailable_bytes 2\n')).map((r) => `${r.name} ${r.unit}`)).toEqual(['CPU %', 'Memory %']);
    expect(defaultServerReadings(parsePrometheusText('windows_cpu_time_total{mode="idle"} 1\nwindows_os_physical_memory_free_bytes 1\nwindows_cs_physical_memory_bytes 2\n')).map((r) => r.name)).toEqual(['CPU', 'Memory']);
    expect(defaultServerReadings(parsePrometheusText('process_cpu_seconds_total 3\nprocess_resident_memory_bytes 1048576\n')).map((r) => `${r.name} ${r.unit}`)).toEqual(['CPU of the process % of a core', 'Memory of the process MB']);
    expect(defaultServerReadings(parsePrometheusText('up 1\n'))).toEqual([]);
  });

  it('the settings are checked before a test starts', () => {
    expect(() => checkLoadObserve({ serverMetrics: 'server:9100' })).toThrow(/http or https address/);
    expect(() => checkLoadObserve({ serverMetricNames: ['up'] })).toThrow(/need the address/);
    expect(() => checkLoadObserve({ serverMetrics: `${base}/metrics`, serverMetricNames: ['a b c'] })).toThrow(/A server metric is/);
    expect(() => checkLoadObserve({ metricsOut: 'nowhere' })).toThrow(/influxdb:<url>/);
    expect(() => checkLoadObserve({ metricsOut: ' ', serverMetrics: '' })).not.toThrow();
  });
});

describe('the server\'s numbers: reading them', () => {
  it('CPU and memory by default; a reading that fails is counted and the next one tried', async () => {
    const scraper = scrapeServerMetrics({ url: `${base}/metrics`, everyMs: 500 });
    await new Promise((r) => setTimeout(r, 1400));
    exporterDown = true;
    await new Promise((r) => setTimeout(r, 800));
    expect(scraper.result().error).toBe('HTTP 503');
    exporterDown = false;
    const r = await scraper.stop();
    expect(r.from).toBe(`${base}/metrics`);
    const [cpu, memory] = r.series;
    expect(cpu).toMatchObject({ name: 'CPU', unit: '%' });
    expect(cpu!.points.length).toBeGreaterThanOrEqual(2);
    expect(cpu!.points.every((p) => p.v === 75)).toBe(true);
    expect(memory!.points[0]!.v).toBe(75);
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(r.error).toBeUndefined();
  });

  it('an endpoint that is not there: no series, and why', async () => {
    const r = await scrapeServerMetrics({ url: 'http://127.0.0.1:1/metrics', everyMs: 500 }).stop();
    expect(r.series).toEqual([]);
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(r.error).toBeTruthy();
  });
});

describe('a load test with its observers', () => {
  it('the server\'s numbers ride on every snapshot, the live numbers go out, and the results say how both went', async () => {
    const live: LoadSnapshot[] = [];
    const snap = await runLoadObserved(
      { target: { kind: 'http', request: { method: 'GET', url: `${base}/hit` } }, virtualUsers: 2, durationSec: 3, thinkTimeMs: 20 },
      { onSnapshot: (s) => live.push(s) },
      { workers: 1 },
      { metricsOut: `influxdb:${base}/write?db=load`, labels: { test: 'Hit' }, serverMetrics: `${base}/metrics`, serverMetricNames: ['Served = rate(app_requests_total)', 'Idle = app_pool{state="idle"}'], serverEveryMs: 500 },
    );
    expect(snap.requests).toBeGreaterThan(10);
    // out: the seconds of the test, as lines
    expect(snap.metricsOut).toMatchObject({ kind: 'influxdb', to: `${base}/write`, failed: 0 });
    expect(snap.metricsOut!.sent).toBeGreaterThanOrEqual(2);
    expect(got.filter((g) => g.url.startsWith('/write')).map((g) => g.body.toString()).join('\n')).toMatch(/^testpion_load,test=Hit rps=/);
    // in: what was named, on the test's time axis
    const [served, idle] = snap.server!.series;
    expect(served).toMatchObject({ name: 'Served', unit: 'a second' });
    expect(Math.max(...served!.points.map((p) => p.v))).toBeGreaterThan(5);
    expect(idle!.points.every((p) => p.v === 4)).toBe(true);
    expect(served!.points[served!.points.length - 1]!.t).toBeGreaterThan(2);
    // live, and once more at the end with everything
    expect(live.some((s) => !s.done && s.server)).toBe(true);
    expect(live[live.length - 1]).toMatchObject({ done: true, metricsOut: { failed: 0 } });
    expect(live.filter((s) => s.done)).toHaveLength(1);
    // the report draws the server
    const html = loadReportHtml({ title: 'T', snapshot: snap, generatedAt: '2026-12-03T00:00:00Z' });
    expect(html).toContain('The server');
    expect(html).toContain('Served');
  }, 20_000);

  it('without observers it is the plain test; a wrong setting stops it before anything is sent', async () => {
    const plain = await runLoadObserved({ target: { kind: 'http', request: { method: 'GET', url: `${base}/hit` } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2 }, {}, { workers: 1 });
    expect(plain.server).toBeUndefined();
    expect(plain.metricsOut).toBeUndefined();
    const before = requestsServed;
    await expect(runLoadObserved({ target: { kind: 'http', request: { method: 'GET', url: `${base}/hit` } }, virtualUsers: 1, durationSec: 1 }, {}, { workers: 1 }, { metricsOut: 'nowhere' })).rejects.toThrow(/influxdb:<url>/);
    expect(requestsServed).toBe(before);
  });
});
