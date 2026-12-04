/**
 * Live metrics out: while a load test runs, its per-second numbers go to the time-series store the team already
 * watches, so the load is on the same dashboard as the servers:
 *
 *   influxdb:http://localhost:8086/api/v2/write?org=me&bucket=load     InfluxDB line protocol (v1 /write too)
 *   prometheus:http://localhost:9090/api/v1/write                      Prometheus remote write
 *   otlp:http://localhost:4318                                         OpenTelemetry (OTLP/HTTP, JSON) to /v1/metrics
 *
 * Sending never slows the test: a write that fails or takes too long is dropped and counted, and the results say so.
 * Nothing here needs a library: remote write is a few protobuf fields in a Snappy block made of literals.
 */
import { netFetch } from '../net/proxy.js';
import { ApsError } from '../errors.js';
import type { LoadSnapshot } from './load.js';

export type MetricsOutKind = 'influxdb' | 'prometheus' | 'otlp';

export interface MetricsOutTarget {
  kind: MetricsOutKind;
  url: string;
}

export interface MetricsOutStats {
  kind: MetricsOutKind;
  /** The address without its query (it may hold a token). */
  to: string;
  sent: number;
  failed: number;
  /** The last failure, when there was one. */
  error?: string;
}

/** One second of a load test, as it is sent. */
export interface LoadPoint {
  /** ms since the epoch. */
  at: number;
  rps: number;
  errorsPerSec: number;
  p95Ms: number;
  users: number;
  requestsTotal: number;
  errorsTotal: number;
}

const KINDS: readonly MetricsOutKind[] = ['influxdb', 'prometheus', 'otlp'];

/**
 * An address with a user and a password in it (http://user:pass@host/…) as the address without them and the Basic
 * authorization they stand for: a request to an address with a user in it is refused before it is sent.
 */
export function splitUrlCredentials(url: string): { url: string; authorization?: string; secrets: string[] } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { url, secrets: [] };
  }
  if (!u.username && !u.password) return { url, secrets: [] };
  const plain = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const authorization = `Basic ${Buffer.from(`${plain(u.username)}:${plain(u.password)}`, 'utf8').toString('base64')}`;
  // (the password, as written and as it reads, and the header made of it: never to be shown)
  const secrets = [...new Set([u.password, plain(u.password), authorization.slice(6)])].filter(Boolean);
  u.username = '';
  u.password = '';
  return { url: u.href, authorization, secrets };
}

/** Whether the headers given name an authorization of their own (it wins over a user and password in the address). */
export const hasAuthorization = (headers: Record<string, string> | undefined): boolean => Object.keys(headers ?? {}).some((k) => k.toLowerCase() === 'authorization');

/**
 * A text that may be shown (the reason a write or a read failed) without what an address in it may hold: no user and
 * password, no query (a token). `secrets` are taken out wherever they stand (the password of the address itself).
 */
export function redactUrls(text: string, secrets: string[] = []): string {
  let out = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (found) => {
    try {
      const u = new URL(found);
      return `${u.origin}${u.pathname}`;
    } catch {
      return found.replace(/\/\/[^/@]*@/, '//').replace(/[?#].*$/, '');
    }
  });
  for (const s of secrets) if (s.length >= 3) out = out.split(s).join('***');
  return out;
}

/** `kind:url`, or a URL whose path says what it is (/api/v1/write, /v1/metrics, /write). */
export function parseMetricsOut(text: string): MetricsOutTarget {
  const t = text.trim();
  const m = /^([a-z]+):(https?:\/\/.+)$/i.exec(t);
  let kind = m && KINDS.includes(m[1]!.toLowerCase() as MetricsOutKind) ? (m[1]!.toLowerCase() as MetricsOutKind) : undefined;
  const raw = kind ? m![2]! : t;
  let url: URL;
  try {
    url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
  } catch {
    throw new ApsError('ValidationError', `Live metrics go to influxdb:<url>, prometheus:<url> or otlp:<url> (an http or https address), not "${text}"`);
  }
  kind ??= /\/api\/v1\/write\/?$/.test(url.pathname) ? 'prometheus' : /\/v1\/metrics\/?$/.test(url.pathname) ? 'otlp' : /\/write\/?$/.test(url.pathname) ? 'influxdb' : undefined;
  if (!kind) throw new ApsError('ValidationError', `Say what receives the metrics: influxdb:${redactUrls(raw)}, prometheus:${redactUrls(raw)} or otlp:${redactUrls(raw)}`);
  if (kind === 'otlp' && (url.pathname === '/' || url.pathname === '')) url.pathname = '/v1/metrics';
  return { kind, url: url.href };
}

/** The last second of a live snapshot as a point (undefined before the first second has ended). */
export function loadPoint(s: Pick<LoadSnapshot, 'series' | 'requests' | 'errors' | 'activeVUs'>, at = Date.now()): LoadPoint | undefined {
  const last = s.series[s.series.length - 1];
  if (!last) return undefined;
  return { at, rps: last.rps, errorsPerSec: last.errors, p95Ms: last.p95, users: last.vus ?? s.activeVUs, requestsTotal: s.requests, errorsTotal: s.errors };
}

/* ------------------------------------------------------------------ InfluxDB */

/**
 * A tag key or value in line protocol: a comma, an equals sign and a space are written with a backslash before them.
 * A line break would end the line, so it becomes a space first (and is then written as one). The protocol has no way
 * to write a backslash itself, and one at the end of a value would be read with the separator after it (the next tag
 * or the fields would join this value): backslashes at the end are dropped.
 */
const tag = (v: string) =>
  v
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\+$/, '')
    .replace(/[,= ]/g, '\\$&');

export function influxLines(points: LoadPoint[], labels: Record<string, string>): string {
  const tags = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [tag(k), tag(v ?? '')] as const)
    .filter(([k, v]) => k && v)
    .map(([k, v]) => `,${k}=${v}`)
    .join('');
  return points.map((p) => `testpion_load${tags} rps=${p.rps},errors_per_second=${p.errorsPerSec},p95_ms=${p.p95Ms},users=${Math.round(p.users)}i,requests_total=${p.requestsTotal}i,errors_total=${p.errorsTotal}i ${p.at}000000`).join('\n');
}

/* ------------------------------------------------------------------ the metrics by name (Prometheus, OpenTelemetry) */

const METRICS: Array<{ name: string; unit: string; help: string; counter?: true; of: (p: LoadPoint) => number }> = [
  { name: 'testpion_load_requests_per_second', unit: '1/s', help: 'Requests answered in the last second', of: (p) => p.rps },
  { name: 'testpion_load_errors_per_second', unit: '1/s', help: 'Requests that failed in the last second', of: (p) => p.errorsPerSec },
  { name: 'testpion_load_p95_milliseconds', unit: 'ms', help: 'The 95th percentile of the response times of the last second', of: (p) => p.p95Ms },
  { name: 'testpion_load_active_users', unit: '1', help: 'Virtual users (or iterations in flight) now', of: (p) => p.users },
  { name: 'testpion_load_requests_total', unit: '1', help: 'Requests since the test began', counter: true, of: (p) => p.requestsTotal },
  { name: 'testpion_load_errors_total', unit: '1', help: 'Failed requests since the test began', counter: true, of: (p) => p.errorsTotal },
];
export const LOAD_METRIC_NAMES = METRICS.map((m) => m.name);

/* ------------------------------------------------------------------ Prometheus remote write */

function varint(n: number, out: number[]): void {
  let v = BigInt(Math.trunc(n));
  if (v < 0n) v += 1n << 64n;
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}
function bytesField(field: number, bytes: number[] | Uint8Array, out: number[]): void {
  out.push((field << 3) | 2);
  varint(bytes.length, out);
  for (const b of bytes) out.push(b);
}
const utf8 = new TextEncoder();

/** A remote-write WriteRequest: a series per metric, a sample per point; the labels sorted by name. */
export function remoteWriteRequest(points: LoadPoint[], labels: Record<string, string>): Uint8Array {
  const out: number[] = [];
  for (const m of METRICS) {
    const series: number[] = [];
    const all = Object.entries({ ...labels, __name__: m.name })
      .filter(([, v]) => v)
      .map(([k, v]) => [k.replace(/[^a-zA-Z0-9_]/g, '_'), v] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [k, v] of all) {
      const label: number[] = [];
      bytesField(1, utf8.encode(k), label);
      bytesField(2, utf8.encode(v), label);
      bytesField(1, label, series);
    }
    for (const p of points) {
      const sample: number[] = [0x09]; // field 1, a 64-bit double
      const d = new DataView(new ArrayBuffer(8));
      d.setFloat64(0, m.of(p), true);
      for (let i = 0; i < 8; i++) sample.push(d.getUint8(i));
      sample.push(0x10); // field 2, the time in ms
      varint(p.at, sample);
      bytesField(2, sample, series);
    }
    bytesField(1, series, out);
  }
  return Uint8Array.from(out);
}

/** A Snappy block that is all literals: valid for any reader, and nothing to compress in a few hundred bytes. */
export function snappyLiteral(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  varint(data.length, out);
  for (let at = 0; at < data.length; at += 65536) {
    const n = Math.min(65536, data.length - at);
    if (n <= 60) out.push((n - 1) << 2);
    else if (n <= 256) out.push(60 << 2, n - 1);
    else out.push(61 << 2, (n - 1) & 0xff, (n - 1) >> 8);
    for (let i = 0; i < n; i++) out.push(data[at + i]!);
  }
  return Uint8Array.from(out);
}

/* ------------------------------------------------------------------ OpenTelemetry */

export function otlpMetrics(points: LoadPoint[], labels: Record<string, string>, startedAt: number): unknown {
  const attributes = Object.entries(labels)
    .filter(([, v]) => v)
    .map(([key, v]) => ({ key, value: { stringValue: v } }));
  const nano = (ms: number) => `${Math.round(ms)}000000`;
  return {
    resourceMetrics: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'testpion-load' } }] },
        scopeMetrics: [
          {
            scope: { name: 'testpion.load' },
            metrics: METRICS.map((m) => {
              const dataPoints = points.map((p) => ({ attributes, startTimeUnixNano: nano(startedAt), timeUnixNano: nano(p.at), asDouble: m.of(p) }));
              return { name: m.name.replace(/^testpion_load_/, 'testpion.load.').replace(/_/g, '.'), unit: m.unit, description: m.help, ...(m.counter ? { sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints } } : { gauge: { dataPoints } }) };
            }),
          },
        ],
      },
    ],
  };
}

/* ------------------------------------------------------------------ the sink */

export interface MetricsSink {
  /** A live snapshot: its last second is queued and sent. The last snapshot of a test (`done`): what was counted after the last second sent. */
  push(s: LoadSnapshot): void;
  /** Send what is left (a short wait), and say how it went. */
  close(): Promise<MetricsOutStats>;
}

const MAX_QUEUE = 120;
const SEND_TIMEOUT_MS = 3000;

/**
 * A sink for a test's live numbers. `headers`: what the receiver needs (Authorization: Token …). `fetchFn` is for tests.
 * One write is in flight at a time; while it is, the seconds queue up (the oldest are dropped past two minutes).
 */
export function metricsSink(target: MetricsOutTarget, o: { labels?: Record<string, string>; headers?: Record<string, string>; fetchFn?: typeof fetch; now?: () => number } = {}): MetricsSink {
  const labels = o.labels ?? {};
  const send = o.fetchFn ?? (netFetch as typeof fetch);
  const now = o.now ?? Date.now;
  const startedAt = now();
  const u = new URL(target.url);
  const stats: MetricsOutStats = { kind: target.kind, to: `${u.origin}${u.pathname}`, sent: 0, failed: 0 };
  // a user and password in the address go as a Basic authorization (unless one is given), never in the address sent
  const to = splitUrlCredentials(target.url);
  const basic = to.authorization && !hasAuthorization(o.headers) ? { authorization: to.authorization } : {};
  let queue: LoadPoint[] = [];
  let flight: Promise<void> | undefined;
  let lastT = -1;
  /** The totals of the last point queued and when it was: what the end of a test still has to send is counted from them. */
  let sentRequests = 0;
  let sentErrors = 0;
  let sentAt = startedAt;

  const body = (points: LoadPoint[]): { body: string | Uint8Array; headers: Record<string, string> } =>
    target.kind === 'influxdb'
      ? { body: influxLines(points, labels), headers: { 'content-type': 'text/plain; charset=utf-8' } }
      : target.kind === 'prometheus'
        ? { body: snappyLiteral(remoteWriteRequest(points, labels)), headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'snappy', 'x-prometheus-remote-write-version': '0.1.0' } }
        : { body: JSON.stringify(otlpMetrics(points, labels, startedAt)), headers: { 'content-type': 'application/json' } };

  const flush = (): Promise<void> | undefined => {
    if (flight || !queue.length) return flight;
    const points = queue;
    queue = [];
    const b = body(points);
    flight = send(to.url, { method: 'POST', headers: { ...b.headers, ...basic, ...o.headers }, body: b.body as NonNullable<RequestInit['body']>, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })
      .then(async (res) => {
        await res.arrayBuffer().catch(() => undefined);
        if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
        stats.sent += points.length;
      })
      .catch((e: Error) => {
        stats.failed += points.length;
        // (the reason may quote the address: its user, password and query are never kept)
        stats.error = e.name === 'TimeoutError' ? `no answer within ${SEND_TIMEOUT_MS / 1000} s` : redactUrls((e.cause as Error | undefined)?.message || e.message, to.secrets);
      })
      .finally(() => {
        flight = undefined;
      });
    return flight;
  };

  return {
    push: (s) => {
      const last = s.series[s.series.length - 1];
      const at = now();
      let p: LoadPoint | undefined;
      if (last && last.t !== lastT) {
        // (a snapshot may come more than once a second: each second goes out once)
        lastT = last.t;
        p = loadPoint(s, at);
      } else if (s.done && (s.requests !== sentRequests || s.errors !== sentErrors)) {
        // the end of a test: its last, unfinished second has no point of its own. What was counted since the last
        // point goes out as one more, so the totals the store has are the totals of the test
        const sec = Math.max(1, (at - sentAt) / 1000);
        p = { at, rps: Math.round(((s.requests - sentRequests) / sec) * 100) / 100, errorsPerSec: Math.round(((s.errors - sentErrors) / sec) * 100) / 100, p95Ms: last?.p95 ?? 0, users: last?.vus ?? s.activeVUs, requestsTotal: s.requests, errorsTotal: s.errors };
      }
      if (!p) return;
      sentRequests = s.requests;
      sentErrors = s.errors;
      sentAt = at;
      queue.push(p);
      if (queue.length > MAX_QUEUE) {
        stats.failed += queue.length - MAX_QUEUE;
        queue = queue.slice(-MAX_QUEUE);
      }
      void flush();
    },
    close: async () => {
      await flight;
      await flush();
      return { ...stats };
    },
  };
}
