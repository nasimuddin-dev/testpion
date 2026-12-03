/**
 * The sample log of a load test: the first failures, and one request in N when asked, kept with what was sent and what
 * came back (bounded, secrets masked). A load test counts requests without keeping them; this is the part it keeps, so
 * a failure can be read instead of guessed from its status.
 *
 * It costs nothing while nothing fails: requests go the generator's fast way. After a failure the next send of that
 * request goes the full way (its response is read), so the failure that follows is kept whole.
 */
import type { HttpRequestSpec, HttpResponseData } from '../model/types.js';
import { Redactor } from '../util/redact.js';
import type { LoadSample } from '@testpion/shared';

export { samplesJsonl, samplesJtl, type LoadSample } from '@testpion/shared';

export interface LoadSampleOptions {
  /** How many failures are kept (default 100; 0 keeps none). */
  failures?: number;
  /** Keep one request in this many that did not fail (default 0: none). */
  every?: number;
  /** How many of those are kept: the latest (default 100). */
  keep?: number;
  /** The most of a body that is kept, in bytes (default 2048). */
  bodyBytes?: number;
}

export const SAMPLE_DEFAULTS = { failures: 100, every: 0, keep: 100, bodyBytes: 2048 } as const;
const HARD_MAX = 1000;
const HARD_BODY = 64 * 1024;

const clamp = (v: unknown, fallback: number, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : fallback);

/** The options with their defaults and bounds; `false` keeps nothing. */
export function sampleOptions(o: LoadSampleOptions | false | undefined): Required<LoadSampleOptions> {
  if (o === false) return { failures: 0, every: 0, keep: 0, bodyBytes: 0 };
  return { failures: clamp(o?.failures, SAMPLE_DEFAULTS.failures, HARD_MAX), every: clamp(o?.every, SAMPLE_DEFAULTS.every, Number.MAX_SAFE_INTEGER), keep: clamp(o?.keep, SAMPLE_DEFAULTS.keep, HARD_MAX), bodyBytes: clamp(o?.bodyBytes, SAMPLE_DEFAULTS.bodyBytes, HARD_BODY) };
}

/** What a request sent the full way leaves for its sample. */
export interface SampleExchange {
  prepared: { method: string; url: string; headers: Array<[string, string]>; bodyPreview?: string };
  response: Pick<HttpResponseData, 'headers' | 'bodyPreview' | 'size' | 'truncated'>;
}

const cut = (s: string | undefined, max: number): string | undefined => (s === undefined || s === '' ? undefined : s.length > max ? s.slice(0, max) : s);

export class SampleLog {
  readonly o: Required<LoadSampleOptions>;
  private readonly failures: LoadSample[] = [];
  private readonly others: LoadSample[] = [];
  private at = 0;
  private sent = 0;
  /** Requests (by their place in the test) whose next send is read whole: one of them just failed. */
  private readonly next = new Set<number>();
  readonly redactor: Redactor;

  constructor(opts: LoadSampleOptions | false | undefined, redactor: Redactor | undefined, private readonly start: number) {
    this.o = sampleOptions(opts);
    this.redactor = redactor ?? new Redactor();
  }

  /** Before a send: is this one read whole (a body kept) instead of going the fast way? */
  wantFull(i: number): boolean {
    if (this.o.every > 0 && ++this.sent % this.o.every === 0 && this.o.keep > 0) return true;
    return this.next.size > 0 && this.next.delete(i);
  }

  /** After a request: keep it when it failed (while there is room), or when it was read whole as one in N. */
  record(x: { i?: number; user?: number; name?: string; request?: Pick<HttpRequestSpec, 'method' | 'url'>; status?: number | string; t0: number; ms: number; failed: boolean; cause?: string; exchange?: SampleExchange }): void {
    const room = this.failures.length < this.o.failures;
    if (x.failed ? !room : !x.exchange || !this.o.every) return;
    const e = x.exchange;
    const sample: LoadSample = {
      t: Math.round((x.t0 - this.start) / 10) / 100,
      ms: Math.round(x.ms * 100) / 100,
      ...(x.user !== undefined ? { user: x.user } : {}),
      ...(x.name ? { name: x.name } : {}),
      ...(e ? { method: e.prepared.method, url: e.prepared.url } : x.request ? { method: (x.request.method || 'GET').toUpperCase(), url: this.redactor.redactUrl(x.request.url) } : {}),
      ...(x.status !== undefined ? { status: x.status } : {}),
      failed: x.failed,
      ...(x.cause ? { cause: x.cause } : {}),
    };
    if (e) {
      const body = cut(e.prepared.bodyPreview, this.o.bodyBytes);
      const answer = cut(e.response.bodyPreview, this.o.bodyBytes);
      sample.request = { headers: e.prepared.headers, ...(body ? { body: this.mask(body) } : {}) };
      sample.response = { headers: this.redactor.redact(e.response.headers), ...(answer ? { body: this.mask(answer) } : {}), size: e.response.size, ...(e.response.truncated || (e.response.bodyPreview?.length ?? 0) > this.o.bodyBytes ? { truncated: true } : {}) };
    }
    if (x.failed) {
      this.failures.push(sample);
      // the next send of this request is read whole, so the failure that follows is kept with its response
      if (x.i !== undefined && x.request && this.failures.length < this.o.failures) this.next.add(x.i);
    } else if (this.others.length < this.o.keep) this.others.push(sample);
    else this.others[this.at++ % this.o.keep] = sample;
  }

  /** A body with its secrets masked: by field name when it is JSON, and every known secret value. */
  private mask(body: string): string {
    if (/^\s*[{[]/.test(body)) {
      try {
        return this.redactor.redactString(JSON.stringify(this.redactor.redact(JSON.parse(body))));
      } catch {
        /* cut short, or not JSON after all */
      }
    }
    return this.redactor.redactString(body);
  }

  /** What was kept, in the order it was sent. */
  list(): LoadSample[] {
    return mergeSamples([[...this.failures, ...this.others]], this.o);
  }
}

/** The samples of several generators as one log: in time order, within the same bounds. */
export function mergeSamples(lists: LoadSample[][], o: Pick<Required<LoadSampleOptions>, 'failures' | 'keep'>): LoadSample[] {
  const all = lists.flat().sort((a, b) => a.t - b.t);
  const failed = all.filter((s) => s.failed).slice(0, o.failures);
  const others = all.filter((s) => !s.failed).slice(-o.keep || all.length);
  return [...failed, ...(o.keep ? others : [])].sort((a, b) => a.t - b.t);
}
