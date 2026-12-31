import { ApsError } from '../errors.js';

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
  /** The status of those answers (400 to 599; default 503). */
  errorStatus?: number;
  /** Percent of the requests whose connection is closed without an answer (0 to 100). */
  dropRate?: number;
  /** A random extra delay before every answer, up to this many ms. */
  jitterMs?: number;
  /** So many requests in a time; the ones above it are answered 429 (gRPC: RESOURCE_EXHAUSTED) until the time is over. */
  rateLimit?: MockRateLimit;
}

export interface MockRateLimit {
  requests: number;
  windowSeconds: number;
}

export type MockFault = { kind: 'error'; status: number } | { kind: 'drop' };

const percent = (v: unknown, what: string): number => {
  const n = Number(String(v ?? '').replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new ApsError('ValidationError', `${what} is a percentage of the requests, 0 to 100, not "${String(v).slice(0, 30)}"`);
  return n;
};

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };
const MAX_WINDOW_SECONDS = 86_400;

/** `5/10s`, `60/min`, `60` (a minute), or an object as this answers it. 0: no limit. */
function rateLimit(v: unknown): MockRateLimit | undefined {
  const wrong = () => new ApsError('ValidationError', `The rate limit is a number of requests and a time (up to 24 h), such as 60/min or 5/10s, not "${(typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 40)}"`);
  let requests: number;
  let windowSeconds: number;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'requests' && k !== 'windowSeconds')) throw wrong();
    requests = Number(o.requests);
    windowSeconds = o.windowSeconds === undefined ? 60 : Number(o.windowSeconds);
  } else {
    const m = /^(\d{1,9})(?:\s*(?:\/|per\s)\s*(\d{1,6})?\s*(s|secs?|seconds?|m|mins?|minutes?|h|hours?))?$/i.exec(String(v).trim());
    if (!m) throw wrong();
    requests = Number(m[1]);
    windowSeconds = Number(m[2] ?? 1) * UNIT_SECONDS[m[3]?.[0]!.toLowerCase() ?? 'm']!;
  }
  if (!Number.isInteger(requests) || requests < 0 || !Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > MAX_WINDOW_SECONDS) throw wrong();
  return requests ? { requests, windowSeconds } : undefined;
}

/** Checked faults from what a person or an agent gave (numbers or text, percent signs allowed). Undefined: none. */
export function parseMockFaults(o: { errorRate?: unknown; errorStatus?: unknown; dropRate?: unknown; jitterMs?: unknown; rateLimit?: unknown } | undefined): MockFaults | undefined {
  if (!o) return undefined;
  const out: MockFaults = {};
  if (o.errorRate !== undefined && o.errorRate !== '') out.errorRate = percent(o.errorRate, 'The error rate');
  if (o.dropRate !== undefined && o.dropRate !== '') out.dropRate = percent(o.dropRate, 'The drop rate');
  if ((out.errorRate ?? 0) + (out.dropRate ?? 0) > 100) throw new ApsError('ValidationError', 'The error rate and the drop rate together are more than 100% of the requests');
  if (o.errorStatus !== undefined && o.errorStatus !== '') {
    const s = Number(o.errorStatus);
    if (!Number.isInteger(s) || s < 400 || s > 599) throw new ApsError('ValidationError', `The error status is an HTTP status from 400 to 599, not "${String(o.errorStatus).slice(0, 30)}"`);
    out.errorStatus = s;
  }
  if (o.jitterMs !== undefined && o.jitterMs !== '') {
    const j = Number(o.jitterMs);
    if (!Number.isFinite(j) || j < 0 || j > 60_000) throw new ApsError('ValidationError', `The jitter is a time in ms, 0 to 60000, not "${String(o.jitterMs).slice(0, 30)}"`);
    out.jitterMs = j;
  }
  if (o.rateLimit !== undefined && o.rateLimit !== null && o.rateLimit !== '') {
    const limit = rateLimit(o.rateLimit);
    if (limit) out.rateLimit = limit;
  }
  return out.errorRate || out.dropRate || out.jitterMs || out.rateLimit ? out : undefined;
}

/** Whether a request says what is to happen to it (`x-mock-fault`): the server's own faults and its rate limit leave it alone. */
export const asksOwnFault = (header: string | undefined): boolean => /^\s*(error|drop|delay|none)\s*(=|$)/i.test(header ?? '');

export interface RateLimitState {
  /** This request is above the limit. */
  over: boolean;
  remaining: number;
  /** Seconds until the count starts again, rounded up: a client that waits so long is let through. */
  resetSeconds: number;
  /** The same request was refused in this time already, and came again before the wait it was told was over. */
  early?: true;
}

/** How many refused requests are remembered to tell a repeated one: more in one window are not told apart any more. */
const MAX_REFUSED = 5000;

/**
 * Counts the requests of a rate limit. The time starts with the first request, not with the clock, so a test sees the
 * same thing every time. `now` is a clock in ms that only goes forward (a test passes its own).
 */
export class MockRateLimiter {
  private used = 0;
  private startedAt: number | undefined;
  /** The refused requests of this window, and when each was told to wait. */
  private readonly refused = new Map<string, number>(); // bounded: MAX_REFUSED
  /** How many requests came again before their wait was over. */
  earlyRetries = 0;

  constructor(
    readonly limit: MockRateLimit,
    readonly now: () => number = () => performance.now(),
  ) {}

  /**
   * Count a request. `key` says which one it is (method, address and body) and `arrivedAt` when it came in: two equal
   * requests sent side by side are no retry, the second one came before the first was answered.
   */
  take(key?: string, arrivedAt = this.now()): RateLimitState {
    const t = this.now();
    const windowMs = this.limit.windowSeconds * 1000;
    if (this.startedAt === undefined || t - this.startedAt >= windowMs) {
      this.startedAt = t;
      this.used = 0;
      this.refused.clear();
    }
    const over = this.used >= this.limit.requests;
    if (!over) this.used++;
    let early = false;
    if (over && key !== undefined) {
      const told = this.refused.get(key);
      early = told !== undefined && arrivedAt > told;
      if (early) this.earlyRetries++;
      if (told === undefined && this.refused.size < MAX_REFUSED) this.refused.set(key, t);
    }
    return { over, remaining: this.limit.requests - this.used, resetSeconds: Math.max(1, Math.ceil((this.startedAt + windowMs - t) / 1000)), ...(early ? { early } : {}) };
  }

  /** Start again with nothing used. */
  reset(): void {
    this.startedAt = undefined;
    this.earlyRetries = 0;
  }
}

/** The headers of a rate limit, in the spelling of the IETF draft and in the older one (`X-RateLimit-Reset` as the time in seconds, like GitHub). */
export function rateLimitHeaders(limit: MockRateLimit, s: RateLimitState, now = Date.now()): Record<string, string> {
  return {
    'ratelimit-policy': `"default";q=${limit.requests};w=${limit.windowSeconds}`,
    ratelimit: `"default";r=${s.remaining};t=${s.resetSeconds}`,
    'x-ratelimit-limit': String(limit.requests),
    'x-ratelimit-remaining': String(s.remaining),
    'x-ratelimit-reset': String(Math.ceil(now / 1000) + s.resetSeconds),
    ...(s.over ? { 'retry-after': String(s.resetSeconds) } : {}),
  };
}

const windowText = (s: number) => (s === 60 ? 'a minute' : s === 3600 ? 'an hour' : s % 3600 === 0 ? `in ${s / 3600} h` : s % 60 === 0 ? `in ${s / 60} min` : s === 1 ? 'a second' : `in ${s} s`);
/** `5 requests in 10 s` */
export const rateLimitWords = (l: MockRateLimit): string => `${l.requests} request${l.requests === 1 ? '' : 's'} ${windowText(l.windowSeconds)}`;

/**
 * What happens to one request: the fault its own `x-mock-fault` header asks for, else one by chance under the server's
 * faults, and how long the answer waits. `random` gives numbers in [0, 1) (Math.random; a test passes its own).
 */
export function mockFaultFor(faults: MockFaults | undefined, header: string | undefined, random: () => number = Math.random): { fault?: MockFault; delayMs: number } {
  const asked = (header ?? '').trim().toLowerCase();
  if (asked) {
    const [name, value] = asked.split('=').map((x) => x.trim());
    if (name === 'drop') return { fault: { kind: 'drop' }, delayMs: 0 };
    if (name === 'error') {
      const s = Number(value);
      return { fault: { kind: 'error', status: Number.isInteger(s) && s >= 400 && s <= 599 ? s : (faults?.errorStatus ?? 503) }, delayMs: 0 };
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
  return [f.errorRate ? `${f.errorRate}% answered ${f.errorStatus ?? 503}` : '', f.dropRate ? `${f.dropRate}% dropped` : '', f.jitterMs ? `up to ${f.jitterMs} ms late` : '', f.rateLimit ? `at most ${rateLimitWords(f.rateLimit)}` : '']
    .filter(Boolean)
    .join(', ');
}
