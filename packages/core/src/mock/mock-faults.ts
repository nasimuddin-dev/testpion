import { ApsError } from '../errors.js';
import { sha1Hex } from '../util/hash.js';

/**
 * Faults of a mock server: what a real dependency does on a bad day, so the client's retries, timeouts and error
 * handling can be tested without one. A share of the requests is answered with an error status, a share has its
 * connection cut before any answer, and every answer can be late by a random time. A rate limit lets so many requests
 * through in a time and answers the rest 429, with the headers a client backs off by.
 *
 * A request can also ask for its own fault with the header `x-mock-fault` (`error`, `error=429`, `drop`, `delay=800`):
 * a test that must see the failure every time does not depend on chance.
 */
export interface MockFaults {
  /** Percent of the requests answered with `errorStatus` (0 to 100). */
  errorRate?: number;
  /** The status of those answers (400 to 599, in GraphQL also 200; default 503). */
  errorStatus?: number;
  /** Each request is answered with `errorStatus` this many times before it works (1 to 100): what a client that tries again needs. */
  failFirst?: number;
  /** The error answers say to come back after so many seconds (`Retry-After`, 1 to 3600). */
  retryAfter?: number;
  /** Percent of the requests whose connection is closed without an answer (0 to 100). */
  dropRate?: number;
  /** A random extra delay before every answer, up to this many ms. */
  jitterMs?: number;
  /** So many requests in a time; the ones above it are answered 429 (gRPC: RESOURCE_EXHAUSTED) until the time is over. */
  rateLimit?: MockRateLimit;
}

export interface MockRateLimit {
  requests: number;
  /** How long the count lasts. Without it the limit is a quota: once used up, nothing more is let through. */
  windowSeconds?: number;
  /** Said with a quota. */
  total?: true;
  /** Who has a count of its own: `client` (the credentials a request sends), `path`, or `header <name>`. Without it all requests share one. */
  per?: string;
}

export type MockFault = { kind: 'error'; status: number } | { kind: 'drop' };

/** A GraphQL server says most errors in a 200. */
const isErrorStatus = (s: number, graphql: boolean) => Number.isInteger(s) && ((s >= 400 && s <= 599) || (graphql && s === 200));

const percent = (v: unknown, what: string): number => {
  const n = Number(String(v ?? '').replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new ApsError('ValidationError', `${what} is a percentage of the requests, 0 to 100, not "${String(v).slice(0, 30)}"`);
  return n;
};

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };
const MAX_WINDOW_SECONDS = 86_400;

/** `client`, `path` or `header <name>` as it is kept; undefined: something else. */
function perOf(v: string): string | undefined {
  const m = /^(?:(client|path)|header[\s:]\s*([!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}))$/i.exec(v.trim());
  return m ? (m[1]?.toLowerCase() ?? `header ${m[2]!.toLowerCase()}`) : undefined;
}

/** `5/10s`, `60/min`, `60` (a minute), `100 total` (a quota), each with `per client`, `per path` or `per header <name>` behind it, or an object as this answers it. 0: no limit. */
function rateLimit(v: unknown): MockRateLimit | undefined {
  const wrong = () => new ApsError('ValidationError', `The rate limit is a number of requests and a time (up to 24 h), such as 60/min or 5/10s, or a quota (100 total), for all or for each: per client, per path, per header x-tenant; not "${(typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 40)}"`);
  let requests: number;
  let windowSeconds: number | undefined;
  let per: string | undefined;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Object.keys(o).some((k) => !['requests', 'windowSeconds', 'total', 'per'].includes(k))) throw wrong();
    requests = Number(o.requests);
    if (o.total !== undefined && (o.total !== true || o.windowSeconds !== undefined)) throw wrong();
    windowSeconds = o.total ? undefined : o.windowSeconds === undefined ? 60 : Number(o.windowSeconds);
    if (o.per !== undefined && !(per = perOf(String(o.per)))) throw wrong();
  } else {
    let text = String(v).trim();
    const each = /^(.*?\S)\s+per\s+(client|path|header[\s:].*)$/i.exec(text);
    if (each) {
      if (!(per = perOf(each[2]!))) throw wrong();
      text = each[1]!;
    }
    const quota = /^(\d{1,9})\s+(?:in\s+)?total$/i.exec(text);
    const m = quota ?? /^(\d{1,9})(?:\s*(?:\/|per\s)\s*(\d{1,6})?\s*(s|secs?|seconds?|m|mins?|minutes?|h|hours?))?$/i.exec(text);
    if (!m) throw wrong();
    requests = Number(m[1]);
    windowSeconds = quota ? undefined : Number(m[2] ?? 1) * UNIT_SECONDS[m[3]?.[0]!.toLowerCase() ?? 'm']!;
  }
  if (!Number.isInteger(requests) || requests < 0) throw wrong();
  if (windowSeconds !== undefined && (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > MAX_WINDOW_SECONDS)) throw wrong();
  // (a quota says `total`: an object with neither that nor a time is a limit for a minute)
  return requests ? { requests, ...(windowSeconds !== undefined ? { windowSeconds } : { total: true as const }), ...(per ? { per } : {}) } : undefined;
}

/** Checked faults from what a person or an agent gave (numbers or text, percent signs allowed). Undefined: none. `graphql`: the error status may be 200 too. */
export function parseMockFaults(o: { errorRate?: unknown; errorStatus?: unknown; dropRate?: unknown; jitterMs?: unknown; rateLimit?: unknown; failFirst?: unknown; retryAfter?: unknown } | undefined, graphql = false): MockFaults | undefined {
  if (!o) return undefined;
  const out: MockFaults = {};
  if (o.errorRate !== undefined && o.errorRate !== '') out.errorRate = percent(o.errorRate, 'The error rate');
  if (o.dropRate !== undefined && o.dropRate !== '') out.dropRate = percent(o.dropRate, 'The drop rate');
  if ((out.errorRate ?? 0) + (out.dropRate ?? 0) > 100) throw new ApsError('ValidationError', 'The error rate and the drop rate together are more than 100% of the requests');
  if (o.errorStatus !== undefined && o.errorStatus !== '') {
    const s = Number(o.errorStatus);
    if (!isErrorStatus(s, graphql)) throw new ApsError('ValidationError', `The error status is an HTTP status from 400 to 599${graphql ? ', or 200 for errors in a normal answer' : ''}, not "${String(o.errorStatus).slice(0, 30)}"`);
    out.errorStatus = s;
  }
  if (o.jitterMs !== undefined && o.jitterMs !== '') {
    const j = Number(o.jitterMs);
    if (!Number.isFinite(j) || j < 0 || j > 60_000) throw new ApsError('ValidationError', `The jitter is a time in ms, 0 to 60000, not "${String(o.jitterMs).slice(0, 30)}"`);
    out.jitterMs = j;
  }
  if (o.failFirst !== undefined && o.failFirst !== '') {
    const n = Number(o.failFirst);
    if (!Number.isInteger(n) || n < 0 || n > 100) throw new ApsError('ValidationError', `Fail first is how many times each request fails before it works, 0 to 100, not "${String(o.failFirst).slice(0, 30)}"`);
    if (n) out.failFirst = n;
  }
  if (o.retryAfter !== undefined && o.retryAfter !== '') {
    const n = Number(o.retryAfter);
    if (!Number.isInteger(n) || n < 0 || n > 3600) throw new ApsError('ValidationError', `Retry after is how many seconds the error answers ask to wait, 0 to 3600, not "${String(o.retryAfter).slice(0, 30)}"`);
    if (n) out.retryAfter = n;
  }
  if (o.rateLimit !== undefined && o.rateLimit !== null && o.rateLimit !== '') {
    const limit = rateLimit(o.rateLimit);
    if (limit) out.rateLimit = limit;
  }
  return out.errorRate || out.dropRate || out.jitterMs || out.rateLimit || out.failFirst ? out : undefined;
}

/** Whether a request says what is to happen to it (`x-mock-fault`): the server's own faults and its rate limit leave it alone. */
export const asksOwnFault = (header: string | undefined): boolean => /^\s*(error|drop|delay|none)\s*(=|$)/i.test(header ?? '');

export interface RateLimitState {
  /** This request is above the limit. */
  over: boolean;
  remaining: number;
  /** Seconds until the count starts again, rounded up: a client that waits so long is let through. A quota has none. */
  resetSeconds?: number;
  /** The same request was refused in this time already, and came again before the wait it was told was over. */
  early?: true;
}

/** How many refused requests are remembered to tell a repeated one: more in one window are not told apart any more. */
const MAX_REFUSED = 5000;
/** How many clients (or paths) have a count of their own at once: with more, the one that started first starts again. */
const MAX_COUNTS = 5000;

/** The headers that say who a client is, the first one a request has. */
const CREDENTIALS = ['authorization', 'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'cookie'];

/** Whose count a request is on: a short name for its client, its path or its header (never the credentials themselves). */
export function rateLimitBucket(limit: MockRateLimit, r: { path: string; header(name: string): string | undefined }): string {
  if (!limit.per) return '';
  if (limit.per === 'path') return sha1Hex(r.path);
  if (limit.per !== 'client') return sha1Hex(r.header(limit.per.slice('header '.length)) ?? '');
  const name = CREDENTIALS.find((h) => r.header(h));
  return name ? sha1Hex(`${name}:${r.header(name)}`) : '';
}

interface RateCount {
  used: number;
  startedAt: number;
  /** The refused requests of this time, and when each was told to wait. */
  refused: Map<string, number>;
}

/**
 * Counts the requests of a rate limit. The time starts with the first request, not with the clock, so a test sees the
 * same thing every time. `now` is a clock in ms that only goes forward (a test passes its own).
 */
export class MockRateLimiter {
  private readonly counts = new Map<string, RateCount>(); // bounded: MAX_COUNTS, the oldest first
  private refusedKept = 0;
  /** How many requests came again before their wait was over. */
  earlyRetries = 0;

  constructor(
    readonly limit: MockRateLimit,
    readonly now: () => number = () => performance.now(),
  ) {}

  /**
   * Count a request. `key` says which one it is (method, address and body) and `arrivedAt` when it came in: two equal
   * requests sent side by side are no retry, the second one came before the first was answered. `bucket` says whose
   * count it is on (`rateLimitBucket`).
   */
  take(key?: string, arrivedAt = this.now(), bucket = ''): RateLimitState {
    const t = this.now();
    const windowMs = this.limit.windowSeconds === undefined ? undefined : this.limit.windowSeconds * 1000;
    let c = this.counts.get(bucket);
    if (!c || (windowMs !== undefined && t - c.startedAt >= windowMs)) {
      if (c) this.drop(bucket, c);
      else if (this.counts.size >= MAX_COUNTS) {
        const [first, oldest] = this.counts.entries().next().value!;
        this.drop(first, oldest);
      }
      // (put in last: the first of the map is always the one that started first)
      this.counts.set(bucket, (c = { used: 0, startedAt: t, refused: new Map() }));
    }
    const over = c.used >= this.limit.requests;
    if (!over) c.used++;
    let early = false;
    // (a quota names no time to wait, so nothing can come before it is over)
    if (over && key !== undefined && windowMs !== undefined) {
      const told = c.refused.get(key);
      early = told !== undefined && arrivedAt > told;
      if (early) this.earlyRetries++;
      if (told === undefined && this.refusedKept < MAX_REFUSED) {
        c.refused.set(key, t);
        this.refusedKept++;
      }
    }
    return { over, remaining: this.limit.requests - c.used, ...(windowMs !== undefined ? { resetSeconds: Math.max(1, Math.ceil((c.startedAt + windowMs - t) / 1000)) } : {}), ...(early ? { early } : {}) };
  }

  private drop(bucket: string, c: RateCount): void {
    this.refusedKept -= c.refused.size;
    this.counts.delete(bucket);
  }

  /** Start again with nothing used. */
  reset(): void {
    this.counts.clear();
    this.refusedKept = 0;
    this.earlyRetries = 0;
  }
}

/**
 * Each request (`key`: method, address and body) fails `times` times, then works once, and its count starts again: a
 * client that tries often enough always gets through, without chance.
 */
export class MockFailFirst {
  private readonly failed = new Map<string, number>(); // bounded: `max`, the oldest first

  constructor(
    readonly times: number,
    private readonly max = MAX_REFUSED,
  ) {}

  /** Whether this request fails. */
  take(key: string): boolean {
    const n = this.failed.get(key) ?? 0;
    if (n >= this.times) {
      this.failed.delete(key);
      return false;
    }
    if (!n && this.failed.size >= this.max) this.failed.delete(this.failed.keys().next().value!);
    this.failed.set(key, n + 1);
    return true;
  }

  /** The requests that failed and did not get through: the client has stopped trying, or is about to try again. */
  get gaveUp(): number {
    return this.failed.size;
  }

  reset(): void {
    this.failed.clear();
  }
}

/** Remembers which request was told to wait (`retryAfter`), to count the ones that came again before the time was over. */
export class MockRetryAfter {
  private readonly told = new Map<string, number>(); // bounded: `max`, the oldest first
  earlyRetries = 0;

  constructor(
    readonly seconds: number,
    private readonly max = MAX_REFUSED,
  ) {}

  /** A request came in at `arrivedAt` (ms): did it come too early? One sent side by side with the first is no retry. */
  arrived(key: string, arrivedAt: number): boolean {
    const at = this.told.get(key);
    if (at === undefined || arrivedAt <= at) return false;
    this.told.delete(key);
    const early = arrivedAt < at + this.seconds * 1000;
    if (early) this.earlyRetries++;
    return early;
  }

  /** The request was answered with an error and told to wait. */
  tell(key: string, now: number): void {
    this.told.delete(key);
    if (this.told.size >= this.max) this.told.delete(this.told.keys().next().value!);
    this.told.set(key, now);
  }

  reset(): void {
    this.told.clear();
    this.earlyRetries = 0;
  }
}

/** The headers of a rate limit, in the spelling of the IETF draft and in the older one (`X-RateLimit-Reset` as the time in seconds, like GitHub). */
export function rateLimitHeaders(limit: MockRateLimit, s: RateLimitState, now = Date.now()): Record<string, string> {
  const reset = s.resetSeconds;
  return {
    'ratelimit-policy': `"default";q=${limit.requests}${limit.windowSeconds === undefined ? '' : `;w=${limit.windowSeconds}`}`,
    ratelimit: `"default";r=${s.remaining}${reset === undefined ? '' : `;t=${reset}`}`,
    'x-ratelimit-limit': String(limit.requests),
    'x-ratelimit-remaining': String(s.remaining),
    ...(reset === undefined ? {} : { 'x-ratelimit-reset': String(Math.ceil(now / 1000) + reset), ...(s.over ? { 'retry-after': String(reset) } : {}) }),
  };
}

const windowText = (s: number) => (s === 60 ? 'a minute' : s === 3600 ? 'an hour' : s % 3600 === 0 ? `in ${s / 3600} h` : s % 60 === 0 ? `in ${s / 60} min` : s === 1 ? 'a second' : `in ${s} s`);
/** `5 requests in 10 s`, `100 requests in total for each client` */
export const rateLimitWords = (l: MockRateLimit): string =>
  `${l.requests} request${l.requests === 1 ? '' : 's'} ${l.windowSeconds === undefined ? 'in total' : windowText(l.windowSeconds)}${l.per ? ` for each ${l.per.startsWith('header ') ? `value of ${l.per.slice('header '.length)}` : l.per}` : ''}`;

/** What a refused request is told: `The mock server allows 5 requests in 10 s: try again in 7 s`. */
export const rateLimitRefusal = (what: string, l: MockRateLimit, s: RateLimitState): string => `The ${what} allows ${rateLimitWords(l)}: ${s.resetSeconds === undefined ? 'the quota is used up' : `try again in ${s.resetSeconds} s`}`;

/**
 * What happens to one request: the fault its own `x-mock-fault` header asks for, else one by chance under the server's
 * faults, and how long the answer waits. `random` gives numbers in [0, 1) (Math.random; a test passes its own).
 */
export function mockFaultFor(faults: MockFaults | undefined, header: string | undefined, random: () => number = Math.random, graphql = false): { fault?: MockFault; delayMs: number } {
  const asked = (header ?? '').trim().toLowerCase();
  if (asked) {
    const [name, value] = asked.split('=').map((x) => x.trim());
    if (name === 'drop') return { fault: { kind: 'drop' }, delayMs: 0 };
    if (name === 'error') {
      const s = Number(value);
      return { fault: { kind: 'error', status: isErrorStatus(s, graphql) ? s : (faults?.errorStatus ?? 503) }, delayMs: 0 };
    }
    if (name === 'delay') return { delayMs: Math.min(Math.max(Number(value) || 0, 0), 60_000) };
    if (name === 'none') return { delayMs: 0 };
  }
  if (!faults) return { delayMs: 0 };
  const delayMs = faults.jitterMs ? Math.round(random() * faults.jitterMs) : 0;
  const roll = random() * 100;
  if (roll < (faults.dropRate ?? 0)) return { fault: { kind: 'drop' }, delayMs };
  if (roll < (faults.dropRate ?? 0) + (faults.errorRate ?? 0)) return { fault: { kind: 'error', status: faults.errorStatus ?? 503 }, delayMs };
  return { delayMs };
}

/** One line for a log or a start message: `10% answered 503, 2% dropped, up to 300 ms late`. */
export function describeMockFaults(f: MockFaults | undefined): string {
  if (!f) return '';
  const status = f.errorStatus === 200 ? '200 with errors' : String(f.errorStatus ?? 503);
  return [f.failFirst ? `each request answered ${status} the first ${f.failFirst === 1 ? 'time' : `${f.failFirst} times`}` : '', f.errorRate ? `${f.errorRate}% answered ${status}` : '', f.retryAfter && (f.failFirst || f.errorRate) ? `with Retry-After: ${f.retryAfter}` : '', f.dropRate ? `${f.dropRate}% dropped` : '', f.jitterMs ? `up to ${f.jitterMs} ms late` : '', f.rateLimit ? `at most ${rateLimitWords(f.rateLimit)}` : '']
    .filter(Boolean)
    .join(', ');
}
