import { createHash } from 'node:crypto';
import { MockFailFirst, MockRateLimiter, MockRetryAfter, asksOwnFault, mockFaultFor, rateLimitBucket, rateLimitHeaders, rateLimitRefusal, type MockFaults } from './mock-faults.js';

/** What the gate says about one request. */
export interface GateVerdict {
  /** On every answer, also the one of the mock itself: the rate limit's count. */
  headers: Record<string, string>;
  /** The connection is closed without an answer. */
  dropped?: true;
  /** Answered here: the mock itself never sees the request. `headers` are all of the fault's own, besides the ones above. */
  refused?: { status: number; code: 'rate_limited' | 'mock_fault'; message: string; headers: Record<string, string>; early?: true };
}

/** A test suite starts clean: a request with `x-mock-state-reset: true` forgets what was counted (and what a stateful mock keeps). */
export const asksMockReset = (headers: Record<string, string>): boolean => /^(true|1|yes)$/i.test(headers['x-mock-state-reset'] ?? '');

/**
 * The faults of an HTTP mock, in front of whatever answers (a collection's examples, a GraphQL schema): the rate limit
 * first, like a gateway, then what happens by chance or each first time. Nothing that is refused here was looked up or changed.
 */
export class MockGate {
  private readonly limiter?: MockRateLimiter;
  private readonly failFirst?: MockFailFirst;
  private readonly wait?: MockRetryAfter;

  /** `graphql`: an error may be a 200 with `errors` in it, as most GraphQL servers send one. */
  constructor(
    private readonly faults: MockFaults | undefined,
    private readonly o: { what?: string; graphql?: boolean } = {},
  ) {
    if (faults?.rateLimit) this.limiter = new MockRateLimiter(faults.rateLimit);
    if (faults?.failFirst) this.failFirst = new MockFailFirst(faults.failFirst);
    if (faults?.retryAfter) this.wait = new MockRetryAfter(faults.retryAfter);
  }

  /** `arrivedAt` is `performance.now()` when the request came in. The random delay is waited for here. */
  async pass(r: { method: string; url: string; path: string; headers: Record<string, string>; body?: string; arrivedAt: number }): Promise<GateVerdict> {
    const { limiter, failFirst, wait } = this;
    if (asksMockReset(r.headers)) for (const x of [limiter, failFirst, wait]) x?.reset();
    const own = asksOwnFault(r.headers['x-mock-fault']);
    // (which request it is: the same method, address and body)
    const same = !own && (limiter || failFirst || wait) ? createHash('sha1').update(`${r.method} ${r.url}\n${r.body ?? ''}`).digest('base64') : undefined;
    // the limit's headers are on every answer (a request with a fault of its own is not counted)
    const counted = limiter && !own ? limiter.take(same, r.arrivedAt, rateLimitBucket(limiter.limit, { path: r.path, header: (name) => r.headers[name] })) : undefined;
    const headers = counted ? rateLimitHeaders(limiter!.limit, counted) : {};
    const earlyHeader = { 'x-mock-early-retry': 'true' };
    if (counted?.over)
      return { headers, refused: { status: 429, code: 'rate_limited', message: rateLimitRefusal(this.o.what ?? 'mock server', limiter!.limit, counted), headers: { 'x-mock-fault': 'rate-limit', ...(counted.early ? earlyHeader : {}) }, ...(counted.early ? { early: true as const } : {}) } };
    const early = !!wait && same !== undefined && wait.arrived(same, r.arrivedAt);
    const bad = mockFaultFor(this.faults, r.headers['x-mock-fault'], Math.random, this.o.graphql);
    if (bad.delayMs) await new Promise((ok) => setTimeout(ok, bad.delayMs));
    if (bad.fault?.kind === 'drop') return { headers, dropped: true };
    const first = !bad.fault && same !== undefined && failFirst?.take(same);
    if (!bad.fault && !first) return { headers };
    const status = bad.fault?.status ?? this.faults?.errorStatus ?? 503;
    if (wait && same) wait.tell(same, performance.now());
    return {
      headers,
      refused: {
        status,
        code: 'mock_fault',
        message: `The mock server answered ${status} on purpose (a fault)`,
        headers: { 'x-mock-fault': 'error', ...(wait && same ? { 'retry-after': String(wait.seconds) } : {}), ...(early ? earlyHeader : {}) },
        ...(early ? { early: true as const } : {}),
      },
    };
  }

  /** Refused requests that came again before the wait of `Retry-After` was over; undefined when nothing asks to wait. */
  get earlyRetries(): number | undefined {
    return this.limiter || this.wait ? (this.limiter?.earlyRetries ?? 0) + (this.wait?.earlyRetries ?? 0) : undefined;
  }

  /** With `failFirst`: requests that failed and have not come again until they worked. */
  get gaveUp(): number | undefined {
    return this.failFirst?.gaveUp;
  }
}
