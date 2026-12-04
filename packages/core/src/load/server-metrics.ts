/**
 * The server's numbers beside the load: while a test runs, a Prometheus endpoint of the system under test is read every
 * few seconds (node_exporter, windows_exporter, or the application's own /metrics), and its CPU, memory and any metric
 * you name are kept on the test's time axis. The exporter is the agent: it runs on your server, and nothing is hosted.
 *
 * Without names, what the endpoint has is used: the machine's CPU and memory (node / windows exporter), else the
 * process's (`process_cpu_seconds_total`, `process_resident_memory_bytes`). A name is a metric of the endpoint:
 *   http_requests_in_flight            a gauge: the sum of its series
 *   rate(http_requests_total)          a counter: its increase per second
 *   db_pool_connections{state="idle"}  only the series with these labels
 *   "Pool = db_pool_connections"       with a title
 */
import { netFetch } from '../net/proxy.js';
import { ApsError } from '../errors.js';
import { hasAuthorization, redactUrls, splitUrlCredentials } from './metrics-out.js';

export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** A sample line without its exemplar (OpenMetrics: `… 5 # {trace_id="abc"} 0.67`): cut at the # that is outside the labels and their quotes. */
function withoutExemplar(line: string): string {
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '#' && depth <= 0 && i > 0 && /\s/.test(line[i - 1]!)) return line.slice(0, i).trimEnd();
  }
  return line;
}

/** The samples of a Prometheus text exposition (comments, timestamps and exemplars are skipped). */
export function parsePrometheusText(text: string): PromSample[] {
  const out: PromSample[] = [];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = withoutExemplar(trimmed);
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)/.exec(line);
    if (!m) continue;
    const value = m[4] === '+Inf' ? Infinity : m[4] === '-Inf' ? -Infinity : Number(m[4]);
    if (Number.isNaN(value)) continue;
    const labels: Record<string, string> = {};
    if (m[3]) for (const l of m[3].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) labels[l[1]!] = l[2]!.replace(/\\(.)/g, (_x, c: string) => (c === 'n' ? '\n' : c));
    out.push({ name: m[1]!, labels, value });
  }
  return out;
}

export interface ServerMetricSpec {
  title: string;
  metric: string;
  labels: Record<string, string>;
  rate: boolean;
}

/** `Title = rate(name{label="v"})`: a metric to follow, or the reason it cannot be read. */
export function parseServerMetric(text: string): ServerMetricSpec {
  const eq = /^([^={}()]+?)\s*=\s*(.+)$/.exec(text.trim());
  const expr = (eq ? eq[2]! : text).trim();
  const m = /^(rate\()?\s*([a-zA-Z_:][a-zA-Z0-9_:]*)\s*(\{(.*)\})?\s*(\))?$/.exec(expr);
  if (!m || !!m[1] !== !!m[5]) throw new ApsError('ValidationError', `A server metric is a name, name{label="value"} or rate(name), with a title if you like ("Pool = db_connections"): ${text}`);
  const labels: Record<string, string> = {};
  if (m[4]) for (const l of m[4].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"([^"]*)"/g)) labels[l[1]!] = l[2]!;
  return { title: eq ? eq[1]!.trim() : expr, metric: m[2]!, labels, rate: !!m[1] };
}

export interface ServerSeries {
  name: string;
  unit: string;
  points: Array<{ t: number; v: number }>;
}

export interface ServerMetrics {
  /** The endpoint, without its query. */
  from: string;
  series: ServerSeries[];
  /** Reads that failed, and why the last one did. */
  failed?: number;
  error?: string;
}

const sum = (samples: PromSample[], name: string, where: Record<string, string> = {}): number | undefined => {
  let total: number | undefined;
  for (const s of samples) {
    if (s.name !== name || !Number.isFinite(s.value)) continue;
    if (Object.entries(where).some(([k, v]) => s.labels[k] !== v)) continue;
    total = (total ?? 0) + s.value;
  }
  return total;
};

type Reading = (now: PromSample[], before: PromSample[] | undefined, dtSec: number) => number | undefined;
const perSecond = (name: string, where?: Record<string, string>): Reading => (now, before, dt) => {
  const a = sum(now, name, where);
  const b = before && sum(before, name, where);
  // (a counter that went down was reset: no point for that step)
  return a === undefined || b === undefined || dt <= 0 || a < b ? undefined : (a - b) / dt;
};
const busy = (name: string): Reading => (now, before, dt) => {
  const total = perSecond(name)(now, before, dt);
  const idle = perSecond(name, { mode: 'idle' })(now, before, dt);
  return total === undefined || idle === undefined || total <= 0 ? undefined : Math.max(0, Math.min(100, (1 - idle / total) * 100));
};
const round = (v: number) => Math.round(v * 100) / 100;

/** What an endpoint has, when nothing is named: the machine's CPU and memory, else the process's. */
export function defaultServerReadings(samples: PromSample[]): Array<{ name: string; unit: string; read: Reading }> {
  const has = (n: string) => samples.some((s) => s.name === n);
  const out: Array<{ name: string; unit: string; read: Reading }> = [];
  if (has('node_cpu_seconds_total')) out.push({ name: 'CPU', unit: '%', read: busy('node_cpu_seconds_total') });
  else if (has('windows_cpu_time_total')) out.push({ name: 'CPU', unit: '%', read: busy('windows_cpu_time_total') });
  else if (has('process_cpu_seconds_total')) out.push({ name: 'CPU of the process', unit: '% of a core', read: (n, b, dt) => ((v) => (v === undefined ? undefined : v * 100))(perSecond('process_cpu_seconds_total')(n, b, dt)) });
  if (has('node_memory_MemAvailable_bytes') && has('node_memory_MemTotal_bytes'))
    out.push({ name: 'Memory', unit: '%', read: (n) => ((free, all) => (free === undefined || !all ? undefined : (1 - free / all) * 100))(sum(n, 'node_memory_MemAvailable_bytes'), sum(n, 'node_memory_MemTotal_bytes')) });
  else if (has('windows_os_physical_memory_free_bytes') && has('windows_cs_physical_memory_bytes'))
    out.push({ name: 'Memory', unit: '%', read: (n) => ((free, all) => (free === undefined || !all ? undefined : (1 - free / all) * 100))(sum(n, 'windows_os_physical_memory_free_bytes'), sum(n, 'windows_cs_physical_memory_bytes')) });
  else if (has('process_resident_memory_bytes')) out.push({ name: 'Memory of the process', unit: 'MB', read: (n) => ((v) => (v === undefined ? undefined : v / 1048576))(sum(n, 'process_resident_memory_bytes')) });
  return out;
}

export interface ServerMetricsScraper {
  /** What was read so far (the same arrays grow: a copy is made). */
  result(): ServerMetrics;
  stop(): Promise<ServerMetrics>;
}

const MAX_POINTS = 3600;

/**
 * Read `url` now and every `everyMs` (default 2 s, at least 500 ms) until stopped. A read that fails is counted and the
 * next one tried: the test never waits for it.
 */
export function scrapeServerMetrics(o: { url: string; metrics?: string[]; everyMs?: number; headers?: Record<string, string>; fetchFn?: typeof fetch; now?: () => number }): ServerMetricsScraper {
  let u: URL;
  try {
    u = new URL(o.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
  } catch {
    throw new ApsError('ValidationError', `The server's metrics are read from an http or https address (a Prometheus endpoint such as http://server:9100/metrics), not "${o.url}"`);
  }
  const named = (o.metrics ?? []).filter((m) => m.trim()).map(parseServerMetric);
  const every = Math.max(500, o.everyMs ?? 2000);
  const get = o.fetchFn ?? (netFetch as typeof fetch);
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  const out: ServerMetrics = { from: `${u.origin}${u.pathname}`, series: [] };
  // a user and password in the address go as a Basic authorization (unless one is given), never in the address read
  const from = splitUrlCredentials(o.url);
  const basic = from.authorization && !hasAuthorization(o.headers) ? { authorization: from.authorization } : {};
  let readings: Array<{ name: string; unit: string; read: Reading }> | undefined = named.length
    ? named.map((s) => ({ name: s.title, unit: s.rate ? 'a second' : '', read: s.rate ? perSecond(s.metric, s.labels) : (n: PromSample[]) => sum(n, s.metric, s.labels) }))
    : undefined;
  let before: { at: number; samples: PromSample[] } | undefined;
  let stopped = false;
  let flight: Promise<void> | undefined;

  const read = async (): Promise<void> => {
    try {
      const res = await get(from.url, { headers: { accept: 'text/plain', ...basic, ...o.headers }, signal: AbortSignal.timeout(5000) });
      const text = await res.text();
      if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
      const at = now();
      const samples = parsePrometheusText(text);
      if (!samples.length) throw new Error('the answer has no Prometheus metrics');
      readings ??= defaultServerReadings(samples);
      if (!readings.length) throw new Error('none of the CPU and memory metrics TestPion knows are there: name the metrics to follow');
      if (!out.series.length) out.series = readings.map((r) => ({ name: r.name, unit: r.unit, points: [] }));
      const dt = before ? (at - before.at) / 1000 : 0;
      readings.forEach((r, i) => {
        const v = r.read(samples, before?.samples, dt);
        const points = out.series[i]!.points;
        if (v !== undefined && Number.isFinite(v) && points.length < MAX_POINTS) points.push({ t: Math.round(((at - t0) / 1000) * 10) / 10, v: round(v) });
      });
      before = { at, samples };
      delete out.error;
    } catch (e) {
      if (stopped) return;
      out.failed = (out.failed ?? 0) + 1;
      // (the reason may quote the address: its user, password and query are never kept)
      out.error = (e as Error).name === 'TimeoutError' ? 'no answer in time' : redactUrls(((e as Error).cause as Error | undefined)?.message || (e as Error).message, from.secrets);
    }
  };
  const tick = () => {
    if (stopped || flight) return;
    flight = read().finally(() => {
      flight = undefined;
    });
  };
  tick();
  const timer = setInterval(tick, every);
  (timer as { unref?: () => void }).unref?.();
  const result = (): ServerMetrics => ({ ...out, series: out.series.map((s) => ({ ...s, points: [...s.points] })) });
  return {
    result,
    stop: async () => {
      clearInterval(timer);
      await flight;
      // one more reading, so a short test has its end
      if (!stopped) await read();
      stopped = true;
      return result();
    },
  };
}
