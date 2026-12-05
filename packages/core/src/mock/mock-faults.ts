import { ApsError } from '../errors.js';

/**
 * Faults of a mock server: what a real dependency does on a bad day, so the client's retries, timeouts and error
 * handling can be tested without one. A share of the requests is answered with an error status, a share has its
 * connection cut before any answer, and every answer can be late by a random time.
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
}

export type MockFault = { kind: 'error'; status: number } | { kind: 'drop' };

const percent = (v: unknown, what: string): number => {
  const n = Number(String(v ?? '').replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new ApsError('ValidationError', `${what} is a percentage of the requests, 0 to 100, not "${String(v).slice(0, 30)}"`);
  return n;
};

/** Checked faults from what a person or an agent gave (numbers or text, percent signs allowed). Undefined: none. */
export function parseMockFaults(o: { errorRate?: unknown; errorStatus?: unknown; dropRate?: unknown; jitterMs?: unknown } | undefined): MockFaults | undefined {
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
  return out.errorRate || out.dropRate || out.jitterMs ? out : undefined;
}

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
  return [f.errorRate ? `${f.errorRate}% answered ${f.errorStatus ?? 503}` : '', f.dropRate ? `${f.dropRate}% dropped` : '', f.jitterMs ? `up to ${f.jitterMs} ms late` : '']
    .filter(Boolean)
    .join(', ');
}
