import { randomBytes } from 'node:crypto';
import { ApsError } from '../errors.js';
import { registerCheck, res, type CheckContext } from '../eval/check-registry.js';
import type { CheckConfig } from '../model/types.js';
import { startOtlpReceiver, type OtlpReceiver } from '../eval/rag/otel-receiver.js';

/**
 * Checks of what a request caused INSIDE the system, not only of what came back: the request carries a W3C `traceparent`
 * header, the system's own OpenTelemetry exporter sends its spans to a receiver TestPion runs for the test (OTLP over
 * HTTP, on this computer), and the `spans` check reads them: the database was asked once and not once per row, the
 * payment service was called, nothing inside failed, no hop took longer than it may.
 *
 * Nothing is installed in the system under test beyond what it has when it is traced at all: point its exporter at
 * http://127.0.0.1:4318 (OTEL_EXPORTER_OTLP_ENDPOINT) for the test run.
 */

type Rec = Record<string, unknown>;

/** One span of the system under test, as the `spans` check sees it. */
export interface SeenSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** server, client, internal, producer, consumer. */
  kind: string;
  /** The resource's `service.name`. */
  service: string;
  durationMs: number;
  status: 'ok' | 'error' | 'unset';
  attributes: Rec;
}

const KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'];

function anyValue(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  const o = v as Rec;
  if ('stringValue' in o) return o.stringValue;
  if ('intValue' in o) return Number(o.intValue);
  if ('doubleValue' in o) return Number(o.doubleValue);
  if ('boolValue' in o) return o.boolValue;
  if ('arrayValue' in o) return (((o.arrayValue as Rec)?.values as unknown[]) ?? []).map(anyValue);
  return undefined;
}
const attrsOf = (list: unknown): Rec => (Array.isArray(list) ? Object.fromEntries(list.filter((a): a is Rec => !!a && typeof a === 'object').map((a) => [String(a.key), anyValue(a.value)])) : list && typeof list === 'object' ? (list as Rec) : {});

/** A trace or span id as lower-case hex: OTLP/JSON gives hex, some exporters base64 (the protobuf mapping's default). */
function hexId(v: unknown, bytes: number): string {
  const s = String(v ?? '');
  if (new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(s)) return s.toLowerCase();
  const b = Buffer.from(s, 'base64');
  return b.length === bytes ? b.toString('hex') : s.toLowerCase();
}

const nanos = (v: unknown): bigint => {
  try {
    return BigInt(String(v ?? '0'));
  } catch {
    return 0n;
  }
};

/** The spans of OTLP batches (`{ resourceSpans }`, from JSON or decoded protobuf). */
export function seenSpans(batches: Rec[]): SeenSpan[] {
  const out: SeenSpan[] = [];
  for (const b of batches)
    for (const rs of (b.resourceSpans as Rec[] | undefined) ?? []) {
      const service = String(attrsOf((rs.resource as Rec | undefined)?.attributes)['service.name'] ?? '');
      for (const ss of ((rs.scopeSpans ?? rs.instrumentationLibrarySpans) as Rec[] | undefined) ?? [])
        for (const s of (ss.spans as Rec[] | undefined) ?? []) {
          if (!s.traceId || !s.spanId) continue;
          const code = (s.status as Rec | undefined)?.code;
          const kind = typeof s.kind === 'number' ? (KINDS[s.kind] ?? 'unspecified') : String(s.kind ?? 'unspecified').replace(/^SPAN_KIND_/i, '').toLowerCase();
          out.push({
            traceId: hexId(s.traceId, 16),
            spanId: hexId(s.spanId, 8),
            ...(s.parentSpanId ? { parentSpanId: hexId(s.parentSpanId, 8) } : {}),
            name: String(s.name ?? ''),
            kind,
            service,
            durationMs: Math.round(Number(nanos(s.endTimeUnixNano) - nanos(s.startTimeUnixNano)) / 1e4) / 100,
            status: code === 2 || code === 'STATUS_CODE_ERROR' ? 'error' : code === 1 || code === 'STATUS_CODE_OK' ? 'ok' : 'unset',
            attributes: attrsOf(s.attributes),
          });
        }
    }
  return out;
}

/* ------------------------------------------------------------------ the receiver of a run */

const MAX_TRACES = 2000;
const MAX_SPANS_PER_TRACE = 5000;

/**
 * The receiver of one run and the traces it waits for. It starts with the first step that has a `spans` check and ends
 * with the run. Only spans of traces a step asked for are kept (at most 5000 a trace, the last 2000 traces).
 */
export class TraceSink {
  private receiver: Promise<OtlpReceiver> | undefined;
  private readonly traces = new Map<string, { spans: SeenSpan[]; last: number }>();
  port = 0;

  /** Start listening (once). 4318 is where exporters send by default. */
  start(port = 4318): Promise<OtlpReceiver> {
    return (this.receiver ??= startOtlpReceiver({
      port,
      onBatch: () => void this.receiver?.then((r) => this.take(r)),
    }).then(
      (r) => ((this.port = r.port), r),
      (e) => {
        this.receiver = undefined;
        throw new ApsError('ConfigurationError', `The spans check could not listen for traces on port ${port}: ${(e as Error).message}`, {
          suggestions: ['A collector or another TestPion run may be using the port: give the check another one (port: 4319) and point the system’s exporter at it.'],
        });
      },
    ));
  }

  private take(r: OtlpReceiver): void {
    const batches = r.batches();
    if (!batches.length) return;
    const now = Date.now();
    for (const s of seenSpans(batches)) {
      const t = this.traces.get(s.traceId);
      if (!t) continue; // someone else's trace
      t.last = now;
      if (t.spans.length < MAX_SPANS_PER_TRACE) t.spans.push(s);
    }
    batches.length = 0; // read: the receiver's memory is for what has not been looked at yet
  }

  /** A new trace for a request: its ids, and the header that carries them. */
  expect(): { traceId: string; spanId: string; traceparent: string } {
    const traceId = randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    this.watch(traceId);
    return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
  }

  /** Keep the spans of a trace the request named itself (its own `traceparent` header). */
  watch(traceId: string): void {
    if (this.traces.has(traceId)) return;
    this.traces.set(traceId, { spans: [], last: 0 });
    if (this.traces.size > MAX_TRACES) this.traces.delete(this.traces.keys().next().value!);
  }

  /**
   * The spans of a trace: waits until the span the request caused directly (the child of `spanId`) has arrived and
   * nothing more came for `settleMs`, at most `waitMs` (exporters send in batches, by default every five seconds).
   */
  async spansOf(traceId: string, spanId: string | undefined, o: { waitMs?: number; settleMs?: number; signal?: AbortSignal } = {}): Promise<SeenSpan[]> {
    const waitMs = Math.min(Math.max(o.waitMs ?? 10_000, 0), 120_000);
    const settleMs = Math.min(Math.max(o.settleMs ?? 500, 0), 10_000);
    const until = Date.now() + waitMs;
    const t = this.traces.get(traceId);
    if (!t) return [];
    for (;;) {
      const entry = spanId ? t.spans.some((s) => s.parentSpanId === spanId) : t.spans.length > 0;
      if (entry && Date.now() - t.last >= settleMs) break;
      if (Date.now() >= until || o.signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return [...t.spans];
  }

  async close(): Promise<void> {
    const r = this.receiver;
    this.receiver = undefined;
    this.traces.clear();
    await r?.then((x) => x.close()).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ the check */

/** Which spans a rule is about. */
export interface SpanRule {
  /** The span's name: the text itself, `*` for any run of characters, or /a regular expression/. */
  name?: string;
  service?: string;
  kind?: string;
  status?: 'ok' | 'error' | 'unset';
  /** Attributes the span must have with these values (`*` and /…/ as in `name`; `true`: the attribute is there). */
  attributes?: Rec;
  /** How many such spans: a number, or { min, max }. Default: at least one. */
  count?: number | { min?: number; max?: number };
  /** No such span took longer. */
  maxDurationMs?: number;
}

function textMatches(pattern: unknown, value: unknown): boolean {
  if (pattern === true) return value !== undefined;
  const v = value === undefined || value === null ? '' : String(value);
  const p = String(pattern);
  const re = /^\/(.+)\/([a-z]*)$/.exec(p);
  if (re) {
    try {
      return new RegExp(re[1]!, re[2]!.replace(/[^imsu]/g, '')).test(v.slice(0, 10_000));
    } catch {
      return false;
    }
  }
  if (p.includes('*')) return new RegExp(`^${p.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(v.slice(0, 10_000));
  return v === p;
}

const ruleMatches = (r: SpanRule, s: SeenSpan): boolean =>
  (r.name === undefined || textMatches(r.name, s.name)) &&
  (r.service === undefined || textMatches(r.service, s.service)) &&
  (r.kind === undefined || s.kind === String(r.kind).toLowerCase()) &&
  (r.status === undefined || s.status === r.status) &&
  Object.entries(r.attributes ?? {}).every(([k, v]) => textMatches(v, s.attributes[k]));

const ruleText = (r: SpanRule): string =>
  [r.name !== undefined ? `"${r.name}"` : 'spans', r.service ? `of ${r.service}` : '', r.kind ? `(${r.kind})` : '', r.status ? `with status ${r.status}` : '', ...Object.entries(r.attributes ?? {}).map(([k, v]) => `${k}=${v === true ? '(set)' : String(v)}`)].filter(Boolean).join(' ');

export interface SpanVerdict {
  passed: boolean;
  /** What failed, one line each (empty when it passed). */
  problems: string[];
}

/**
 * The rules against the spans of one trace. `expect`: the rules; `noErrors`: no span ended with an error status;
 * `maxSpans`: the request caused at most this many (a ceiling against work that grows with the data).
 */
export function checkSpans(cfg: { expect?: unknown; noErrors?: unknown; maxSpans?: unknown }, spans: SeenSpan[]): SpanVerdict {
  const problems: string[] = [];
  const rules = (Array.isArray(cfg.expect) ? cfg.expect : cfg.expect ? [cfg.expect] : []) as SpanRule[];
  for (const r of rules) {
    if (!r || typeof r !== 'object') {
      problems.push('a rule of expect is not an object ({ name, service, count … })');
      continue;
    }
    const found = spans.filter((s) => ruleMatches(r, s));
    const c = r.count;
    const min = typeof c === 'number' ? c : (c?.min ?? (c?.max === undefined ? 1 : 0));
    const max = typeof c === 'number' ? c : c?.max;
    if (found.length < min) problems.push(`${ruleText(r)}: ${found.length} found, ${typeof c === 'number' ? `${c} expected` : `at least ${min} expected`}`);
    else if (max !== undefined && found.length > max) problems.push(`${ruleText(r)}: ${found.length} found, ${typeof c === 'number' ? `${c} expected` : `at most ${max} allowed`}`);
    if (typeof r.maxDurationMs === 'number') {
      const slow = found.filter((s) => s.durationMs > r.maxDurationMs!).sort((a, b) => b.durationMs - a.durationMs)[0];
      if (slow) problems.push(`${ruleText(r)}: "${slow.name}" took ${slow.durationMs} ms, more than ${r.maxDurationMs} ms`);
    }
  }
  if (cfg.noErrors === true) {
    const failed = spans.filter((s) => s.status === 'error');
    if (failed.length) problems.push(`${failed.length} span${failed.length === 1 ? '' : 's'} ended with an error: ${failed.slice(0, 3).map((s) => `"${s.name}"${s.service ? ` (${s.service})` : ''}`).join(', ')}${failed.length > 3 ? ' …' : ''}`);
  }
  if (typeof cfg.maxSpans === 'number' && spans.length > cfg.maxSpans) problems.push(`the request caused ${spans.length} spans, more than ${cfg.maxSpans}`);
  return { passed: !problems.length, problems };
}

/** What a step with a `spans` check gives its checks: the trace of its request and a way to wait for its spans. */
export interface StepTrace {
  traceId: string;
  endpoint: string;
  spans(o: { waitMs?: number; settleMs?: number }): Promise<SeenSpan[]>;
}

registerCheck('spans', async (cfg: CheckConfig, ctx: CheckContext) => {
    const trace = ctx.trace;
    if (!trace) return res(cfg, false, 'the spans check needs a request it can trace: it works on http and graphql steps');
    const spans = await trace.spans({ waitMs: typeof cfg.wait === 'number' ? cfg.wait : undefined, settleMs: typeof cfg.settle === 'number' ? cfg.settle : undefined });
    if (!spans.length)
      return res(cfg, false, `no spans arrived for this request (trace ${trace.traceId}): is the system exporting to ${trace.endpoint} (OTEL_EXPORTER_OTLP_ENDPOINT, protocol http/protobuf or http/json), and does it read the traceparent header?`, { actual: 0 });
    const verdict = checkSpans(cfg as never, spans);
    const services = [...new Set(spans.map((s) => s.service).filter(Boolean))];
    return res(cfg, verdict.passed, verdict.passed ? `${spans.length} span${spans.length === 1 ? '' : 's'}${services.length ? ` from ${services.slice(0, 4).join(', ')}` : ''} as expected` : verdict.problems.slice(0, 4).join('; '), {
      actual: { spans: spans.length, services, traceId: trace.traceId },
    });
});
