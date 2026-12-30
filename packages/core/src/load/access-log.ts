/**
 * Replay a server access log as a load test (planning/jmeter-gap-backlog.md, JM-604).
 *
 * `parseAccessLog` reads the lines of a log into entries (when, method, path, status …). The format is found line by
 * line, so a file needs no option:
 *
 *  - Apache / nginx common and combined, with a virtual host before the client (vhost_combined) and a request time or
 *    a host after the user agent;
 *  - JSON lines (nginx `log_format … escape=json`, Caddy, any logger with keys such as time, method, path, status);
 *  - AWS Application Load Balancer lines;
 *  - W3C extended logs with a `#Fields:` line (CloudFront, IIS).
 *
 * `accessLogToPlan` turns the entries into what the load engine runs: the arrivals model (`model: 'arrivals'`) with
 * step stages that hold the recorded number of requests a second, and a data feed with one row per request, read in
 * order and stopped after the last row. So request N starts at about the time it had in the log (to the width of a
 * stage: one second for logs of up to 200 seconds, wider for longer ones, since a plan has at most 200 stages). The
 * exact offsets are kept in `rows[].offsetMs`.
 *
 * Only the method and the path of a line are replayed. Cookies, authorization and user agents are never read from a
 * log, and query values that look like a credential (token=, api_key=, signature= …) are left out.
 *
 * The log is read line by line: the text is never split into an array of lines, and `accessLogParser` takes lines from
 * a stream, so a large file is in memory once at most.
 */
import { ApsError } from '../errors.js';
import type { HttpRequestSpec } from '../model/types.js';
import type { LoadTestConfig } from './load.js';
import type { LoadStage } from './profile.js';

export type AccessLogFormat = 'common' | 'combined' | 'json' | 'alb' | 'w3c' | 'unknown';

export interface AccessLogEntry {
  /** When the request was logged, in ms since 1970. */
  time: number;
  method: string;
  /** The path with its query, as logged. */
  path: string;
  status?: number;
  bytes?: number;
  durationMs?: number;
  host?: string;
  userAgent?: string;
  referer?: string;
  client?: string;
}

export interface AccessLogResult {
  entries: AccessLogEntry[];
  /** The format of the lines that were read (`combined` when a common log line carries a referer and a user agent). */
  format: AccessLogFormat;
  /** The first lines that were not read, with the reason (at most 50; `skippedCount` has them all). */
  skipped: Array<{ line: number; reason: string }>;
  skippedCount: number;
  /** Lines seen (empty lines and `#` lines included). */
  lines: number;
  /** The log has more entries than `maxEntries`: the rest was not read. */
  truncated?: true;
}

export interface AccessLogParseOptions {
  /** What a duration without a unit is in: seconds (nginx $request_time), ms or microseconds (Apache %D). Default: a number with a decimal point is seconds, a whole number is microseconds in a common log line and ms elsewhere. */
  durationUnit?: 's' | 'ms' | 'us';
  /** The most entries kept (default 1,000,000). */
  maxEntries?: number;
  /** Keep only what a replay reads of an entry (time, method, path), as texts of their own: a large log then takes a fraction of the memory. */
  slim?: boolean;
}

const MAX_SKIPPED = 50;
const DEFAULT_MAX_ENTRIES = 1_000_000;
const METHOD = /^[A-Z]{3,12}$/;
const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** `10/Oct/2000:13:55:36 -0700` (the time of a common log line) as ms, NaN when it is not one. */
export function parseClfTime(text: string): number {
  const m = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?(?:\s*([+-])(\d{2}):?(\d{2}))?$/.exec(text.trim());
  if (!m) return NaN;
  const month = MONTHS[m[2]!.toLowerCase()];
  if (month === undefined) return NaN;
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), m[7] ? Number(m[7].padEnd(3, '0')) : 0);
  const offset = m[8] ? (m[8] === '-' ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10])) * 60_000 : 0;
  return utc - offset;
}

/** A time as loggers write it: seconds, ms, microseconds or ns since 1970, an ISO text, or the common log form. */
function timeOf(v: unknown): number {
  if (typeof v === 'number') return !Number.isFinite(v) || v <= 0 ? NaN : v < 1e11 ? Math.round(v * 1000) : v < 1e14 ? Math.round(v) : v < 1e17 ? Math.round(v / 1000) : Math.round(v / 1e6);
  if (typeof v !== 'string' || !v.trim()) return NaN;
  const t = v.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return timeOf(Number(t));
  const clf = parseClfTime(t);
  if (!Number.isNaN(clf)) return clf;
  // (a date and a time with a space between them and no zone is UTC, as servers log it)
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?([.,]\d+)?$/.test(t) ? `${t.replace(' ', 'T').replace(',', '.')}Z` : t;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? NaN : ms;
}

/** A duration as ms. `whole`: what a whole number without a unit is in. */
function durationOf(v: unknown, unit: AccessLogParseOptions['durationUnit'], whole: 'ms' | 'us', known?: 's' | 'ms' | 'us' | 'ns'): number | undefined {
  let n: number;
  let u: 's' | 'ms' | 'us' | 'ns' | undefined = known;
  let fraction = false;
  if (typeof v === 'number') {
    n = v;
    fraction = !Number.isInteger(v);
  } else if (typeof v === 'string') {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*(ns|us|µs|μs|ms|s)?\s*$/.exec(v);
    if (!m) return undefined;
    n = Number(m[1]);
    fraction = m[1]!.includes('.');
    if (m[2]) u = m[2] === 'µs' || m[2] === 'μs' ? 'us' : (m[2] as 's' | 'ms' | 'us' | 'ns');
  } else return undefined;
  if (!Number.isFinite(n) || n < 0) return undefined;
  u ??= unit ?? (fraction ? 's' : whole);
  const ms = u === 's' ? n * 1000 : u === 'ms' ? n : u === 'us' ? n / 1000 : n / 1e6;
  return Math.round(ms * 1000) / 1000;
}

const int = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};
const text = (v: unknown): string | undefined => {
  const s = Array.isArray(v) ? v[0] : v;
  return (typeof s === 'string' || typeof s === 'number') && String(s).trim() && String(s) !== '-' ? String(s) : undefined;
};

/** `GET /a?b HTTP/1.1` as method and path; an absolute URL gives its host too. */
function requestLine(line: string): { method: string; path: string; host?: string } | undefined {
  const m = /^([A-Za-z]+)\s+(\S+)(?:\s+\S+)?$/.exec(line.trim());
  if (!m) return undefined;
  const method = m[1]!.toUpperCase();
  if (!METHOD.test(method)) return undefined;
  const at = target(m[2]!);
  return at ? { method, ...at } : undefined;
}

/** A logged request target: a path, or an absolute URL as its path and host. */
function target(raw: string): { path: string; host?: string } | undefined {
  if (raw.startsWith('/')) return { path: raw };
  const m = /^https?:\/\/([^/?#]+)([^#]*)/i.exec(raw);
  if (!m) return undefined;
  const rest = m[2] ?? '';
  // (a load balancer logs the port with the host: host:443)
  return { path: rest.startsWith('/') ? rest : `/${rest}`, host: m[1]!.replace(/:(80|443)$/, '') };
}

/** The parts of a line: words, "quoted texts" (with \" inside) and [bracketed] ones. */
function tokens(line: string): Array<{ v: string; q: '"' | '[' | '' }> {
  const out: Array<{ v: string; q: '"' | '[' | '' }> = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i]!;
    if (c === ' ' || c === '\t') {
      i++;
    } else if (c === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < n && line[j] !== '"') {
        if (line[j] === '\\' && j + 1 < n) {
          escaped = true;
          j++;
        }
        j++;
      }
      const v = line.slice(i + 1, j);
      out.push({ v: escaped ? v.replace(/\\(["\\])/g, '$1') : v, q: '"' });
      i = j + 1;
    } else if (c === '[') {
      const j = line.indexOf(']', i + 1);
      const end = j < 0 ? n : j;
      out.push({ v: line.slice(i + 1, end), q: '[' });
      i = end + 1;
    } else {
      let j = i + 1;
      while (j < n && line[j] !== ' ' && line[j] !== '\t') j++;
      out.push({ v: line.slice(i, j), q: '' });
      i = j;
    }
  }
  return out;
}

type Parsed = { entry: AccessLogEntry; format: AccessLogFormat } | string;

/** A common or combined log line: [vhost] client ident user [time] "request" status bytes ["referer" "user agent"] [more]. */
function clfLine(line: string, o: AccessLogParseOptions): Parsed {
  const t = tokens(line);
  const at = t.findIndex((x) => x.q === '[');
  if (at < 1 || t.length < at + 3) return 'not an access log line';
  const time = parseClfTime(t[at]!.v);
  if (Number.isNaN(time)) return `its time is not a date (${t[at]!.v.slice(0, 40)})`;
  const req = t[at + 1]!;
  if (req.q !== '"') return 'no request in quotes after the time';
  const r = requestLine(req.v);
  if (!r) return `its request is not "METHOD /path" (${req.v.slice(0, 60) || 'empty'})`;
  const entry: AccessLogEntry = { time, method: r.method, path: r.path };
  const status = int(t[at + 2]?.v);
  if (status !== undefined && status >= 100 && status <= 599) entry.status = status;
  const bytes = int(t[at + 3]?.v);
  if (bytes !== undefined) entry.bytes = bytes;
  // before the time: the client, or a virtual host and then the client (four words: vhost_combined)
  const head = t.slice(0, at);
  const client = head.length >= 4 ? head[1]!.v : head[0]!.v;
  if (client && client !== '-') entry.client = client;
  let host = r.host ?? (head.length >= 4 ? head[0]!.v.replace(/:(80|443)$/, '') : undefined);
  let format: AccessLogFormat = 'common';
  let rest = at + 4;
  if (t[rest]?.q === '"' && t[rest + 1]?.q === '"') {
    format = 'combined';
    if (t[rest]!.v && t[rest]!.v !== '-') entry.referer = t[rest]!.v;
    if (t[rest + 1]!.v && t[rest + 1]!.v !== '-') entry.userAgent = t[rest + 1]!.v;
    rest += 2;
  }
  // after that: a request time (seconds with a point, or Apache's microseconds) and maybe the host
  for (const x of t.slice(rest)) {
    if (entry.durationMs === undefined && x.q === '' && /^\d+(\.\d+)?$/.test(x.v)) entry.durationMs = durationOf(x.v, o.durationUnit, 'us');
    else if (!host && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?$/.test(x.v) && /[A-Za-z]/.test(x.v)) host = x.v;
  }
  if (host && host !== '-') entry.host = host;
  return { entry, format };
}

const lower = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
const pick = (o: Record<string, unknown>, keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
};

const TIME_KEYS = ['time', 'ts', '@timestamp', 'timestamp', 'time_iso8601', 'time_local', 'datetime', 'date', 'msec', 'start_time', 'starttime'];
const METHOD_KEYS = ['method', 'request_method', 'http_method', 'httpmethod', 'verb'];
const PATH_KEYS = ['path', 'uri', 'url', 'request_uri', 'requesturi', 'request_path', 'request', 'http_path'];
const STATUS_KEYS = ['status', 'status_code', 'statuscode', 'response_code', 'http_status', 'code'];
const BYTES_KEYS = ['bytes', 'body_bytes_sent', 'bytes_sent', 'size', 'response_size', 'content_length'];
const DURATION_KEYS: Array<[string, 's' | 'ms' | 'us' | 'ns' | undefined]> = [
  ['duration_ms', 'ms'],
  ['durationms', 'ms'],
  ['response_time_ms', 'ms'],
  ['latency_ms', 'ms'],
  ['elapsed_ms', 'ms'],
  ['time_taken_ms', 'ms'],
  ['duration_us', 'us'],
  ['duration_ns', 'ns'],
  ['request_time', 's'],
  ['duration_s', 's'],
  ['duration', undefined],
  ['response_time', undefined],
  ['latency', undefined],
  ['elapsed', undefined],
  ['took', undefined],
];
const HOST_KEYS = ['host', 'http_host', 'vhost', 'server_name'];
const UA_KEYS = ['user_agent', 'http_user_agent', 'useragent', 'agent', 'ua'];
const REFERER_KEYS = ['referer', 'http_referer', 'referrer'];
const CLIENT_KEYS = ['remote_addr', 'client_ip', 'clientip', 'remote_ip', 'client', 'ip', 'remote_host', 'remote'];

/** A JSON line: the keys loggers use, at the top or (Caddy) under `request`. */
function jsonLine(line: string, o: AccessLogParseOptions): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return 'not valid JSON';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not a JSON object';
  const top = lower(raw as Record<string, unknown>);
  const inner = top.request && typeof top.request === 'object' && !Array.isArray(top.request) ? lower(top.request as Record<string, unknown>) : undefined;
  const headers = inner?.headers && typeof inner.headers === 'object' ? lower(inner.headers as Record<string, unknown>) : {};
  const both = inner ? { ...inner, ...Object.fromEntries(Object.entries(top).filter(([k]) => k !== 'request')) } : top;
  const time = timeOf(pick(both, TIME_KEYS));
  if (Number.isNaN(time)) return `no time (one of ${TIME_KEYS.slice(0, 4).join(', ')} …)`;
  let method = text(pick(both, METHOD_KEYS))?.toUpperCase();
  let path: string | undefined;
  let host: string | undefined;
  const where = text(pick(both, PATH_KEYS));
  if (where) {
    // a whole request line ("GET /a HTTP/1.1"), a path, or an absolute URL
    const whole = /\s/.test(where) ? requestLine(where) : undefined;
    const at = whole ?? target(where);
    if (at) {
      path = at.path;
      host = at.host;
      method ??= whole?.method;
    }
  }
  if (!path) return 'no path (path, uri, url or request)';
  if (!method || !METHOD.test(method)) return 'no method';
  // (nginx logs the path and the query apart when asked to)
  const query = text(pick(both, ['query', 'query_string', 'args']));
  if (query && !path.includes('?')) path = `${path}?${query.replace(/^\?/, '')}`;
  const entry: AccessLogEntry = { time, method, path };
  const status = int(pick(both, STATUS_KEYS));
  if (status !== undefined && status >= 100 && status <= 599) entry.status = status;
  const bytes = int(pick(both, BYTES_KEYS));
  if (bytes !== undefined) entry.bytes = bytes;
  for (const [k, unit] of DURATION_KEYS) {
    if (both[k] === undefined || both[k] === null || both[k] === '') continue;
    const d = durationOf(both[k], unit ? undefined : o.durationUnit, 'ms', unit);
    if (d !== undefined) entry.durationMs = d;
    break;
  }
  host ??= text(pick(both, HOST_KEYS));
  if (host) entry.host = host;
  const ua = text(pick(both, UA_KEYS)) ?? text(headers['user-agent']);
  if (ua) entry.userAgent = ua;
  const referer = text(pick(both, REFERER_KEYS)) ?? text(headers.referer);
  if (referer) entry.referer = referer;
  const client = text(pick(both, CLIENT_KEYS));
  if (client) entry.client = client;
  return { entry, format: 'json' };
}

const ALB_LINE = /^(https?|h2|grpcs|wss?) \d{4}-\d\d-\d\dT/;

/** An AWS Application Load Balancer line: type time elb client target three-times status status received sent "request" "user agent" … */
function albLine(line: string): Parsed {
  const t = tokens(line);
  if (t.length < 14) return 'an incomplete load balancer line';
  const time = timeOf(t[1]!.v);
  if (Number.isNaN(time)) return 'its time is not a date';
  const r = requestLine(t[12]!.v);
  if (!r) return `its request is not "METHOD URL" (${t[12]!.v.slice(0, 60)})`;
  const entry: AccessLogEntry = { time, method: r.method, path: r.path };
  const status = int(t[8]!.v);
  if (status !== undefined && status >= 100 && status <= 599) entry.status = status;
  const bytes = int(t[11]!.v);
  if (bytes !== undefined) entry.bytes = bytes;
  // (-1: the balancer could not send the request on)
  const times = [t[5]!.v, t[6]!.v, t[7]!.v].map(Number);
  if (times.every((x) => Number.isFinite(x) && x >= 0)) entry.durationMs = Math.round(times.reduce((a, b) => a + b, 0) * 1e6) / 1000;
  if (r.host) entry.host = r.host;
  if (t[13]!.v && t[13]!.v !== '-') entry.userAgent = t[13]!.v;
  const client = t[3]!.v.replace(/:\d+$/, '');
  if (client && client !== '-') entry.client = client;
  return { entry, format: 'alb' };
}

const unescapeW3c = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** A line of a W3C extended log, read with the names of its `#Fields:` line (CloudFront: tabs; IIS: spaces). */
function w3cLine(line: string, fields: string[], o: AccessLogParseOptions): Parsed {
  const cells = line.includes('\t') ? line.split('\t') : line.split(' ');
  const get = (...names: string[]): string | undefined => {
    for (const n of names) {
      const i = fields.indexOf(n);
      if (i >= 0 && cells[i] !== undefined && cells[i] !== '-' && cells[i] !== '') return cells[i];
    }
    return undefined;
  };
  const date = get('date');
  const time = timeOf(date ? `${date} ${get('time') ?? '00:00:00'}` : get('timestamp', 'time'));
  if (Number.isNaN(time)) return 'no date and time';
  const method = get('cs-method')?.toUpperCase();
  const stem = get('cs-uri-stem', 'cs-uri');
  if (!method || !METHOD.test(method)) return 'no method (cs-method)';
  if (!stem?.startsWith('/')) return 'no path (cs-uri-stem)';
  const query = get('cs-uri-query');
  const entry: AccessLogEntry = { time, method, path: query && !stem.includes('?') ? `${stem}?${query}` : stem };
  const status = int(get('sc-status'));
  if (status !== undefined && status >= 100 && status <= 599) entry.status = status;
  const bytes = int(get('sc-bytes'));
  if (bytes !== undefined) entry.bytes = bytes;
  // CloudFront writes seconds with a point, IIS whole ms
  const took = get('time-taken');
  if (took) entry.durationMs = durationOf(took, o.durationUnit, 'ms');
  const host = get('x-host-header', 'cs(host)', 'cs-host');
  if (host) entry.host = host;
  const ua = get('cs(user-agent)');
  if (ua) entry.userAgent = unescapeW3c(ua);
  const referer = get('cs(referer)');
  if (referer) entry.referer = unescapeW3c(referer);
  const client = get('c-ip');
  if (client) entry.client = client;
  return { entry, format: 'w3c' };
}

export interface AccessLogParser {
  /** One line of the log (without its line break). */
  push(line: string): void;
  /** A line that is not given (one too long to hold): counted, and named with the reason. */
  skip(reason: string): void;
  /** The most entries are read: more lines add nothing (a reader may stop). */
  readonly full: boolean;
  end(): AccessLogResult;
}

/** A text of its own: a part cut from a line keeps the whole line in memory otherwise. */
const own = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');

/** A parser that takes the log a line at a time (a file read through `readline`, a stream of any size). */
export function accessLogParser(opts: AccessLogParseOptions = {}): AccessLogParser {
  const max = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const entries: AccessLogEntry[] = [];
  const skipped: Array<{ line: number; reason: string }> = [];
  let skippedCount = 0;
  let lines = 0;
  let format: AccessLogFormat = 'unknown';
  let fields: string[] | undefined;
  let truncated = false;
  const skip = (reason: string) => {
    skippedCount++;
    if (skipped.length < MAX_SKIPPED) skipped.push({ line: lines, reason });
  };
  return {
    get full() {
      return truncated;
    },
    skip(reason) {
      lines++;
      if (!truncated) skip(reason);
    },
    push(raw) {
      lines++;
      if (truncated) return;
      const line = raw.charCodeAt(raw.length - 1) === 13 ? raw.slice(0, -1) : raw;
      // (a byte order mark before the first line)
      const s = (lines === 1 && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line).trim();
      if (!s) return;
      if (s[0] === '#') {
        const m = /^#\s*Fields:\s*(.+)$/i.exec(s);
        if (m) fields = m[1]!.trim().toLowerCase().split(/\s+/);
        return;
      }
      if (entries.length >= max) {
        truncated = true;
        return;
      }
      const r = s[0] === '{' ? jsonLine(s, opts) : ALB_LINE.test(s) ? albLine(s) : fields ? w3cLine(s, fields, opts) : clfLine(s, opts);
      if (typeof r === 'string') return skip(r);
      entries.push(opts.slim ? { time: r.entry.time, method: own(r.entry.method), path: own(r.entry.path) } : r.entry);
      if (format === 'unknown' || (format === 'common' && r.format === 'combined')) format = r.format;
    },
    end: () => ({ entries, format, skipped, skippedCount, lines, ...(truncated ? { truncated: true as const } : {}) }),
  };
}

/** The lines of a text, one at a time (the text is not split into an array). */
export function* linesOf(input: string): Generator<string> {
  let from = 0;
  while (from < input.length) {
    const at = input.indexOf('\n', from);
    if (at < 0) {
      yield input.slice(from);
      return;
    }
    yield input.slice(from, at);
    from = at + 1;
  }
}

/** A log (its text, or its lines) as entries. */
export function parseAccessLog(input: string | Iterable<string>, opts: AccessLogParseOptions = {}): AccessLogResult {
  const p = accessLogParser(opts);
  for (const line of typeof input === 'string' ? linesOf(input) : input) p.push(line);
  return p.end();
}

/** A log from a stream of lines (`readline.createInterface({ input: createReadStream(file) })`). */
export async function parseAccessLogLines(lines: AsyncIterable<string>, opts: AccessLogParseOptions = {}): Promise<AccessLogResult> {
  const p = accessLogParser(opts);
  for await (const line of lines) {
    p.push(line);
    // (the rest of a log that has more than the most entries is not read)
    if (p.full) break;
  }
  return p.end();
}

/* ------------------------------------------------------------------ the plan */

export interface AccessLogPlanOptions {
  /** Where the requests go: an origin with an optional path before the logged one (http://localhost:8080), or one `{{variable}}` that holds it. */
  baseUrl: string;
  /** 2 replays the log twice as fast, 0.5 at half the speed (default 1). */
  speed?: number;
  /** The most requests replayed: the first ones in time (default 10,000, which is also the most rows a data feed has). */
  maxRequests?: number;
  /** The methods replayed (default GET and HEAD). Any other needs `allowWrites`. */
  methods?: string[];
  /** Replay methods that change data (POST, PUT, PATCH, DELETE). A log has no bodies: they are sent without one. */
  allowWrites?: boolean;
  /** Only the paths that match one of these; `*` is anything but a slash, `**` anything; a pattern with no `*` is that path and all below it. */
  include?: Array<string | RegExp>;
  exclude?: Array<string | RegExp>;
  /** Leave out images, styles, scripts, fonts and media (default true). */
  dropStatic?: boolean;
  /** In the summary, count /users/17 and /users/42 as /users/{id} (default true). The requests keep their paths. */
  collapseIds?: boolean;
}

export interface AccessLogRow {
  method: string;
  path: string;
  /** When the request starts, in ms from the start of the replay. */
  offsetMs: number;
}

export interface AccessLogPlan {
  /**
   * The load test: one request `{{method}} {{baseUrl}}{{path}}` in the arrivals model, with the rows as its data feed
   * (in order, stopped after the last). With a `{{variable}}` as base URL the target has no `variants`: make them with
   * `feedVariants(config.target.request, variables, rows)` once the environment is known.
   */
  config: Pick<LoadTestConfig, 'target' | 'virtualUsers' | 'durationSec' | 'model' | 'stages' | 'feed' | 'maxIterations'>;
  /** The data feed: one row per request, in the order they start. */
  rows: AccessLogRow[];
  summary: {
    requests: number;
    durationMs: number;
    /** The most requests in one second of the replay. */
    peakRps: number;
    meanRps: number;
    byMethod: Record<string, number>;
    /** The 20 paths with the most requests (without their query). */
    byPath: Array<{ path: string; count: number }>;
    /** What was left out, by reason. */
    dropped: Record<string, number>;
  };
  notes: string[];
}

const SAFE_METHODS = ['GET', 'HEAD'];
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const STATIC_PATH = /\.(png|jpe?g|gif|svg|ico|webp|avif|bmp|tiff?|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|m4a|wasm)$/i;
const SECRET_PARAM = /(token|secret|passw(or)?d|pwd|signature|^sig$|api[-_]?key|^key$|auth(?!or)|session|^sid$|^code$|jwt|credential)/i;
const MAX_STAGES = 200;
/** A request this far from the middle one in time is not part of the same log. */
const FAR_MS = 366 * 86_400_000;
const FAR_REASON = 'a time far from the others';
/** A replay longer than this is said in the notes. */
const LONG_REPLAY_SEC = 24 * 3600;
/** A path as the text it is: no {{template}} is left in it for a variable scope to fill in. */
const literalPath = (path: string): string => (path.includes('{') || path.includes('}') ? path.replace(/\{/g, '%7B').replace(/\}/g, '%7D') : path);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function matcher(patterns: Array<string | RegExp> | undefined): ((path: string) => boolean) | undefined {
  if (!patterns?.length) return undefined;
  const res = patterns.map((p) => {
    if (p instanceof RegExp) return new RegExp(p.source, p.flags.replace(/[gy]/g, ''));
    const t = p.trim();
    if (!t.includes('*')) return new RegExp(`^${escapeRe(t.replace(/\/+$/, ''))}(/.*)?$`);
    return new RegExp(
      `^${t
        .split('**')
        .map((part) => part.split('*').map(escapeRe).join('[^/]*'))
        .join('.*')}$`,
    );
  });
  return (path) => res.some((r) => r.test(path));
}

/** A path with its ids as {id}: numbers, UUIDs, long hex texts and long tokens with digits. */
export function collapsePathIds(path: string): string {
  return path
    .split('/')
    .map((s) =>
      /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s) || (s.length >= 20 && /\d/.test(s) && /^[\w~.-]+$/.test(s))
        ? '{id}'
        : s,
    )
    .join('/');
}

/** The path without the query values that look like a credential; `removed` says whether one was there. */
function withoutSecrets(path: string): { path: string; removed: boolean } {
  const q = path.indexOf('?');
  if (q < 0) return { path, removed: false };
  const pairs = path.slice(q + 1).split('&');
  const kept = pairs.filter((p) => {
    const raw = p.split('=')[0] ?? '';
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {
      /* as logged */
    }
    return !SECRET_PARAM.test(name);
  });
  if (kept.length === pairs.length) return { path, removed: false };
  return { path: kept.length ? `${path.slice(0, q)}?${kept.join('&')}` : path.slice(0, q), removed: true };
}

/** Entries of a log as a load test that sends them again at the times they had (see the top of the file). */
export function accessLogToPlan(entries: Iterable<AccessLogEntry>, opts: AccessLogPlanOptions): AccessLogPlan {
  const base = (opts.baseUrl ?? '').trim().replace(/\/+$/, '');
  const variable = /^\{\{[^{}]+\}\}$/.test(base);
  if (!variable) {
    let u: URL | undefined;
    try {
      u = new URL(base);
    } catch {
      u = undefined;
    }
    if (!u || !/^https?:$/.test(u.protocol))
      throw new ApsError('ValidationError', `The base URL is where the requests of the log are sent, not "${opts.baseUrl ?? ''}"`, {
        suggestions: ['Give an http or https address (http://localhost:8080), or one variable ({{baseUrl}}).'],
      });
    if (u.username || u.password) throw new ApsError('ValidationError', 'The base URL must not hold a user name or password', { suggestions: ['Set the authorization on the load test instead.'] });
    // (the logged path and its query come after it)
    if (u.search || u.hash || base.includes('?') || base.includes('#'))
      throw new ApsError('ValidationError', `The base URL must not hold a query or a fragment: "${opts.baseUrl}"`, { suggestions: ['Give the address up to the path (http://localhost:8080/api): the path and the query of each logged request come after it.'] });
  }
  const speed = opts.speed ?? 1;
  if (!Number.isFinite(speed) || speed <= 0) throw new ApsError('ValidationError', `The speed is a number above 0 (1 is as recorded, 2 twice as fast), not ${String(opts.speed)}`);
  const maxRequests = Math.max(1, Math.floor(opts.maxRequests ?? 10_000));
  const methods = new Set((opts.methods?.length ? opts.methods : opts.allowWrites ? [...SAFE_METHODS, 'OPTIONS', ...WRITE_METHODS] : SAFE_METHODS).map((m) => m.trim().toUpperCase()));
  const writes = [...methods].filter((m) => !SAFE_METHODS.includes(m) && m !== 'OPTIONS');
  if (writes.length && !opts.allowWrites)
    throw new ApsError('ValidationError', `Replaying ${writes.join(', ')} can change data on the server`, {
      suggestions: ['Say so with allowWrites (--allow-writes), and replay against a test system. A log has no request bodies: they are sent without one.'],
    });
  const include = matcher(opts.include);
  const exclude = matcher(opts.exclude);
  const dropStatic = opts.dropStatic !== false;
  const collapse = opts.collapseIds !== false;

  const dropped: Record<string, number> = {};
  const drop = (why: string) => void (dropped[why] = (dropped[why] ?? 0) + 1);
  let secrets = 0;
  let templates = 0;
  let kept: Array<{ time: number; method: string; path: string }> = [];
  let sorted = true;
  for (const e of entries) {
    const method = (e.method ?? '').toUpperCase();
    if (!Number.isFinite(e.time) || !method || typeof e.path !== 'string' || !e.path.startsWith('/')) {
      drop('not a request with a time and a path');
      continue;
    }
    if (!methods.has(method)) {
      drop(`method ${METHOD.test(method) ? method : 'unknown'}`);
      continue;
    }
    const plain = e.path.replace(/[?#].*$/, '');
    if (dropStatic && STATIC_PATH.test(plain)) {
      drop('static file');
      continue;
    }
    if ((include && !include(plain)) || exclude?.(plain)) {
      drop('path left out');
      continue;
    }
    const clean = withoutSecrets(e.path.replace(/#.*$/, ''));
    if (clean.removed) secrets++;
    // A logged path is text, never a template: whoever sent a request to the logged server chose it, so {{name}} in
    // it must not be filled in with a variable or a secret of the workspace. Braces are sent percent-encoded.
    if (clean.path.includes('{{')) templates++;
    if (kept.length && e.time < kept[kept.length - 1]!.time) sorted = false;
    kept.push({ time: e.time, method, path: literalPath(clean.path) });
  }
  if (!kept.length) {
    const why = Object.entries(dropped).map(([k, n]) => `${n} ${k}`);
    throw new ApsError('ValidationError', `Nothing to replay${why.length ? `: every request was left out (${why.join(', ')})` : ': the log has no requests'}`, {
      suggestions: ['GET and HEAD are replayed unless you name other methods; static files are left out unless dropStatic is false.'],
    });
  }
  // (several workers write a log: its lines are near time order, not in it)
  if (!sorted) kept.sort((a, b) => a.time - b.time);
  // a time far from the others (a counter read as a date, a clock that was not set) would stretch the replay over years
  const middle = kept[Math.floor(kept.length / 2)]!.time;
  const near = kept.filter((k) => Math.abs(k.time - middle) <= FAR_MS);
  if (near.length < kept.length) {
    dropped[FAR_REASON] = kept.length - near.length;
    kept = near;
  }
  if (kept.length > maxRequests) {
    dropped['over the most requests'] = kept.length - maxRequests;
    kept.length = maxRequests;
  }

  const t0 = kept[0]!.time;
  const rows: AccessLogRow[] = kept.map((k) => ({ method: k.method, path: k.path, offsetMs: Math.round((k.time - t0) / speed) }));
  const lastMs = rows[rows.length - 1]!.offsetMs;
  // a log has whole seconds: the last second counts as one
  const durationSec = Math.max(1, Math.floor(lastMs / 1000) + 1);

  // the requests of each second, then stages of equal width that hold the same number of arrivals
  const width = Math.max(1, Math.ceil(durationSec / MAX_STAGES));
  const perSecond = new Map<number, number>();
  const perStage: number[] = new Array<number>(Math.ceil(durationSec / width)).fill(0);
  const byMethod: Record<string, number> = {};
  const paths = new Map<string, number>();
  for (const r of rows) {
    const sec = Math.floor(r.offsetMs / 1000);
    perSecond.set(sec, (perSecond.get(sec) ?? 0) + 1);
    perStage[Math.floor(sec / width)]!++;
    byMethod[r.method] = (byMethod[r.method] ?? 0) + 1;
    const plain = r.path.replace(/\?.*$/, '');
    const key = collapse ? collapsePathIds(plain) : plain;
    paths.set(key, (paths.get(key) ?? 0) + 1);
  }
  const stages: LoadStage[] = [];
  perStage.forEach((count, i) => {
    const sec = Math.min(width, durationSec - i * width);
    // never rounded down: a stage starts all of its requests (a rate rounded to 0 would start none of a sparse log)
    const rate = count ? Math.ceil((count / sec) * 1e6 - 1e-9) / 1e6 : 0;
    const last = stages[stages.length - 1];
    if (last && last.target === rate) last.durationSec += sec;
    else stages.push({ durationSec: sec, target: rate, mode: 'step' });
  });
  let peakRps = 0;
  for (const n of perSecond.values()) if (n > peakRps) peakRps = n;

  const request: HttpRequestSpec = { method: '{{method}}', url: `${variable ? base : '{{baseUrl}}'}{{path}}` };
  const variants: HttpRequestSpec[] | undefined = variable ? undefined : rows.map((r) => ({ method: r.method, url: `${base}${r.path}` }));
  const notes: string[] = [];
  notes.push(
    `The requests start at the recorded rate, second by second${width > 1 ? ` (in stages of ${width} s: a plan has at most ${MAX_STAGES} stages)` : ''}; each one's own time is in rows[].offsetMs.`,
  );
  notes.push('Only the method and the path are replayed: a log has no cookies, authorization or bodies. Set the authorization on the load test if the server needs one.');
  if (secrets) notes.push(`${secrets} ${secrets === 1 ? 'request had' : 'requests had'} a query value that looks like a credential (token, key, signature …): it was left out.`);
  if (writes.length) notes.push(`${writes.join(', ')} are replayed without a body: expect the server to refuse some of them.`);
  if (dropped['over the most requests'])
    notes.push(`Only the first ${maxRequests} requests are replayed (${dropped['over the most requests']} more are in the log): raise maxRequests, or narrow the paths.`);
  if (templates) notes.push(`${templates} ${templates === 1 ? 'request has' : 'requests have'} {{…}} in the path: it is sent as that text (its braces percent-encoded), not filled in from a variable.`);
  if (dropped[FAR_REASON])
    notes.push(`${dropped[FAR_REASON]} ${dropped[FAR_REASON] === 1 ? 'request has' : 'requests have'} a time more than a year from the others: ${dropped[FAR_REASON] === 1 ? 'it is' : 'they are'} left out.`);
  if (durationSec > LONG_REPLAY_SEC)
    notes.push(`The replay lasts ${Math.round(durationSec / 3600)} hours, as the log does: give a speed above 1 to shorten it, or narrow the requests.`);
  if (variable) notes.push(`The base URL is the variable ${base}: the requests are made from the rows once the environment gives it a value.`);

  return {
    config: {
      target: { kind: 'http', request, ...(variants ? { variants } : {}) },
      virtualUsers: Math.max(1, Math.ceil(Math.max(...stages.map((s) => s.target)))),
      durationSec,
      model: 'arrivals',
      stages,
      feed: { per: 'iteration', order: 'sequential', atEnd: 'stop' },
      maxIterations: rows.length,
    },
    rows,
    summary: {
      requests: rows.length,
      durationMs: lastMs,
      peakRps,
      meanRps: Math.round((rows.length / durationSec) * 100) / 100,
      byMethod,
      byPath: [...paths]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 20)
        .map(([path, count]) => ({ path, count })),
      dropped,
    },
    notes,
  };
}
