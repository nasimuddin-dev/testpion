// The `spans` check: a request carries a traceparent header, the traced system reports its spans to the run's receiver
// (OTLP over HTTP), and the check reads what the request caused inside.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSpans, createEngineContext, MemorySecretStore, runTests, seenSpans, TraceSink, WorkspaceStore, type RunEvent, type SeenSpan } from '../../packages/core/src/index.js';

const span = (more: Partial<SeenSpan> = {}): SeenSpan => ({ traceId: 't', spanId: 's', name: 'GET /orders', kind: 'server', service: 'shop', durationMs: 12, status: 'unset', attributes: {}, ...more });

describe('reading OTLP spans', () => {
  it('names, kinds, services, durations and status, from JSON and from the protobuf mapping’s base64 ids', () => {
    const hex = '0af7651916cd43dd8448eb211c80319c';
    const spans = seenSpans([
      {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] },
            scopeSpans: [
              {
                spans: [
                  { traceId: hex, spanId: 'b7ad6b7169203331', parentSpanId: '00f067aa0ba902b7', name: 'GET /orders', kind: 2, startTimeUnixNano: '1000000000', endTimeUnixNano: '1012500000', attributes: [{ key: 'http.response.status_code', value: { intValue: '200' } }], status: {} },
                  { traceId: Buffer.from(hex, 'hex').toString('base64'), spanId: Buffer.from('b7ad6b7169203332', 'hex').toString('base64'), name: 'SELECT orders', kind: 'SPAN_KIND_CLIENT', startTimeUnixNano: '1', endTimeUnixNano: '2', status: { code: 'STATUS_CODE_ERROR' } },
                ],
              },
            ],
          },
        ],
      },
    ]);
    expect(spans).toEqual([
      { traceId: hex, spanId: 'b7ad6b7169203331', parentSpanId: '00f067aa0ba902b7', name: 'GET /orders', kind: 'server', service: 'shop', durationMs: 12.5, status: 'unset', attributes: { 'http.response.status_code': 200 } },
      { traceId: hex, spanId: 'b7ad6b7169203332', name: 'SELECT orders', kind: 'client', service: 'shop', durationMs: 0, status: 'error', attributes: {} },
    ]);
  });
});

describe('the rules', () => {
  const spans = [
    span(),
    span({ name: 'SELECT orders', kind: 'client', service: 'shop', durationMs: 4, attributes: { 'db.system': 'postgresql' } }),
    span({ name: 'SELECT order_lines', kind: 'client', durationMs: 3, attributes: { 'db.system': 'postgresql' } }),
    span({ name: 'SELECT order_lines', kind: 'client', durationMs: 90, attributes: { 'db.system': 'postgresql' } }),
    span({ name: 'POST /charge', service: 'payment', durationMs: 40, status: 'error', attributes: { 'http.response.status_code': 502 } }),
  ];

  it('a span is expected at least once; a count is exact, or a range', () => {
    expect(checkSpans({ expect: [{ name: 'GET /orders' }, { service: 'payment' }] }, spans)).toEqual({ passed: true, problems: [] });
    expect(checkSpans({ expect: [{ name: 'cache.get' }] }, spans).problems).toEqual(['"cache.get": 0 found, at least 1 expected']);
    expect(checkSpans({ expect: [{ name: 'cache.get', count: 0 }, { name: 'SELECT order_lines', count: 2 }] }, spans).passed).toBe(true);
    // the query that runs once per row
    expect(checkSpans({ expect: [{ name: 'SELECT *', count: { max: 2 } }] }, spans).problems).toEqual(['"SELECT *": 3 found, at most 2 allowed']);
    expect(checkSpans({ expect: [{ attributes: { 'db.system': 'postgresql' }, count: { min: 4 } }] }, spans).problems).toEqual(['spans db.system=postgresql: 3 found, at least 4 expected']);
    // a rule with only a ceiling does not ask for one to be there
    expect(checkSpans({ expect: [{ name: 'cache.get', count: { max: 1 } }] }, spans).passed).toBe(true);
  });

  it('names take * and /regular expressions/; attributes compare as text, true means set', () => {
    expect(checkSpans({ expect: [{ name: '/^select /i', count: 3 }, { kind: 'CLIENT', count: 3 }, { attributes: { 'http.response.status_code': 502 } }, { attributes: { 'db.system': true }, count: 3 }, { status: 'error', service: 'pay*' }] }, spans)).toEqual({ passed: true, problems: [] });
    expect(checkSpans({ expect: [{ name: '/(/' }] }, spans).passed).toBe(false);
  });

  it('a name or an attribute that is a path is a text, not an expression', () => {
    const routes = [
      span({ name: '/api/v1/users', attributes: { 'http.route': '/users/active' } }),
      span({ name: '/api/v1/orders', attributes: { 'http.route': '/users/active/today' } }),
      span({ name: 'GET /Users', attributes: { 'http.route': '/USERS/1' } }),
    ];
    // (once read as the expression "api\/v1" with the flags "users", which is no expression at all: nothing was found)
    expect(checkSpans({ expect: [{ name: '/api/v1/users', count: 1 }] }, routes)).toEqual({ passed: true, problems: [] });
    // (once read as /users/i, which took every route with "users" in it)
    expect(checkSpans({ expect: [{ attributes: { 'http.route': '/users/active' }, count: 1 }] }, routes)).toEqual({ passed: true, problems: [] });
    // an expression still is one: its flags are of i, m, s, u, each once, and a slash inside is written \/
    expect(checkSpans({ expect: [{ attributes: { 'http.route': '/^\\/users\\//i' }, count: 3 }, { name: '/users/i', count: 2 }] }, routes)).toEqual({ passed: true, problems: [] });
    expect(checkSpans({ expect: [{ name: '/users/ii', count: 0 }] }, routes).passed).toBe(true);
  });

  it('an expression that can take minutes is refused, and many stars do not hold the run', () => {
    const long = [span({ name: `${'a'.repeat(9000)}!` })];
    expect(checkSpans({ expect: [{ name: '/(a+)+$/' }] }, long).problems[0]).toMatch(/is refused: it repeats a group that ends with a repetition/);
    const t0 = Date.now();
    expect(checkSpans({ expect: [{ name: '*a*a*a*a*a*a*a*b*', count: 0 }, { name: 'a*a*!', count: 1 }, { name: '*', count: 1 }, { name: 'a*aa', count: 0 }] }, long)).toEqual({ passed: true, problems: [] });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('numbers and true that came as text (from a variable) count; anything else is said', () => {
    expect(checkSpans({ expect: [{ name: 'cache.get', count: '0' }, { name: 'SELECT order_lines', count: { min: '2', max: '2' } }] }, spans).passed).toBe(true);
    expect(checkSpans({ expect: [{ name: 'GET /orders', count: '0' }] }, spans).problems).toEqual(['"GET /orders": 1 found, 0 expected']);
    expect(checkSpans({ noErrors: 'true', maxSpans: '4' }, spans).problems).toEqual(['1 span ended with an error: "POST /charge" (payment)', 'the request caused 5 spans, more than 4']);
    expect(checkSpans({ expect: [{ name: 'GET /orders', count: 'many' }], noErrors: 'yes', maxSpans: 'few' }, spans).problems).toEqual(['"GET /orders": count is a number or { min, max }, and maxDurationMs a number', 'noErrors is true or false', 'maxSpans is a number']);
  });

  it('no hop longer than it may, no errors inside, and a ceiling on the work', () => {
    expect(checkSpans({ expect: [{ kind: 'client', maxDurationMs: 50 }] }, spans).problems).toEqual(['spans (client): "SELECT order_lines" took 90 ms, more than 50 ms']);
    expect(checkSpans({ noErrors: true }, spans).problems).toEqual(['1 span ended with an error: "POST /charge" (payment)']);
    expect(checkSpans({ maxSpans: 4 }, spans).problems).toEqual(['the request caused 5 spans, more than 4']);
    expect(checkSpans({ expect: ['nonsense'] }, spans).passed).toBe(false);
    expect(checkSpans({}, spans).passed).toBe(true);
  });
});

/** A traced system: answers the request, then reports its spans (the server span as the child of the caller's) to the exporter address. */
let system: Server;
let base: string;
let exportTo = 0;
let lastTraceparent: string | undefined;
const report = (traceparent: string, queries: number): void => {
  const [, traceId, parent] = traceparent.split('-');
  const s = (spanId: string, parentSpanId: string, name: string, kind: number, more: object = {}) => ({ traceId, spanId, parentSpanId, name, kind, startTimeUnixNano: '1000000000', endTimeUnixNano: '1005000000', ...more });
  const body = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] },
        scopeSpans: [{ spans: [s('aaaaaaaaaaaaaaa1', parent!, 'GET /orders', 2), ...Array.from({ length: queries }, (_, i) => s(`bbbbbbbbbbbbbbb${i}`, 'aaaaaaaaaaaaaaa1', 'SELECT order_lines', 3))] }],
      },
      // another request's trace, which is nobody's business here
      { resource: { attributes: [] }, scopeSpans: [{ spans: [{ traceId: 'f'.repeat(32), spanId: 'c'.repeat(16), name: 'noise', kind: 1 }] }] },
    ],
  });
  const req = httpRequest({ host: '127.0.0.1', port: exportTo, path: '/v1/traces', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
  req.on('error', () => undefined);
  req.end(body);
};

const dir = mkdtempSync(join(tmpdir(), 'tp-spans-'));
const store = WorkspaceStore.create(join(dir, 'ws'), 'Spans');
beforeAll(async () => {
  system = createServer((req, res) => {
    lastTraceparent = req.headers.traceparent as string | undefined;
    const queries = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('queries') ?? 1);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    if (lastTraceparent && exportTo && !req.url?.includes('silent')) setTimeout(() => report(lastTraceparent!, queries), 100);
  });
  await new Promise<void>((r) => system.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(system.address() as AddressInfo).port}`;
  // a free port for the run's receiver, which the "system" exports to
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  exportTo = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
});
afterAll(async () => {
  system.closeAllConnections();
  await new Promise((r) => system.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the receiver of a run', () => {
  it('keeps the spans of the traces it was asked for, and waits for the request’s own span', async () => {
    const sink = new TraceSink();
    try {
      const r = await sink.start(0);
      exportTo = r.port;
      const t = sink.expect();
      expect(t.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      setTimeout(() => report(t.traceparent, 2), 150);
      const t0 = Date.now();
      const spans = await sink.spansOf(t.traceId, t.spanId, { waitMs: 5000, settleMs: 100 });
      expect(spans.map((s) => s.name)).toEqual(['GET /orders', 'SELECT order_lines', 'SELECT order_lines']);
      expect(Date.now() - t0).toBeLessThan(3000);
      // a batch that is not what OTLP says is passed over, and the ones after it are still read
      expect(seenSpans([{ resourceSpans: [null, { scopeSpans: [null, { spans: [null, 5, 'x'] }, { spans: 5 }] }, { scopeSpans: {} }] }, null] as never)).toEqual([]);
      const after = sink.expect();
      const [, afterTrace, afterParent] = after.traceparent.split('-');
      const post = (body: unknown) =>
        new Promise<number>((done) => {
          const q = httpRequest({ host: '127.0.0.1', port: r.port, path: '/v1/traces', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => (res.resume(), res.on('end', () => done(res.statusCode ?? 0))));
          q.end(JSON.stringify(body));
        });
      expect(await post({ resourceSpans: [{ scopeSpans: [{ spans: [null] }, { spans: 5 }] }] })).toBe(200);
      expect(await post({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: afterTrace, spanId: 'b7ad6b7169203331', parentSpanId: afterParent, name: 'after', startTimeUnixNano: '1', endTimeUnixNano: '2' }] }] }] })).toBe(200);
      expect((await sink.spansOf(after.traceId, after.spanId, { waitMs: 2000, settleMs: 50 })).map((s) => s.name)).toEqual(['after']);
      // a trace nothing arrives for: the wait ends
      const none = sink.expect();
      expect(await sink.spansOf(none.traceId, none.spanId, { waitMs: 200 })).toEqual([]);
    } finally {
      await sink.close();
    }
  });
});

describe('a step with a spans check', () => {
  const run = async (tests: object[]) => {
    const c = createEngineContext({ store, secrets: new MemorySecretStore(), settings: { pricing: [] } as never });
    const out: Array<{ status: string; checks: Array<{ type: string; passed: boolean; message?: string }> }> = [];
    try {
      await runTests({ name: 'Spans', tests: tests as never, services: c.services, concurrency: 1, onEvent: (e: RunEvent) => void (e.type === 'test-end' && out.push({ status: e.result.status, checks: (e.result.checks ?? []) as never })) });
    } finally {
      await c.dispose();
    }
    return out;
  };
  const step = (path: string, check: object, more: object = {}) => ({ name: path, type: 'http', request: { method: 'GET', url: `${base}${path}`, ...more }, assertions: [{ type: 'status', expected: 200 }, { type: 'spans', port: exportTo, wait: 4000, settle: 100, ...check }] });

  it('the request carries a traceparent, and the check reads what it caused inside', async () => {
    const [ok, nPlusOne] = await run([step('/orders?queries=1', { expect: [{ name: 'GET /orders', service: 'shop' }, { name: 'SELECT *', count: { max: 2 } }], noErrors: true }), step('/orders?queries=5', { expect: [{ name: 'SELECT *', count: { max: 2 } }] })]);
    expect(lastTraceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(ok!.status).toBe('passed');
    expect(ok!.checks.find((c) => c.type === 'spans')?.message).toBe('2 spans from shop as expected');
    expect(nPlusOne!.status).toBe('failed');
    expect(nPlusOne!.checks.find((c) => c.type === 'spans')?.message).toBe('"SELECT *": 5 found, at most 2 allowed');
  }, 30_000);

  it('a traceparent of the step’s own is kept, and a system that reports nothing is said', async () => {
    const own = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const [kept, silent] = await run([step('/orders', { expect: [{ name: 'GET /orders' }] }, { headers: [{ key: 'traceparent', value: own, enabled: true }] }), step('/silent', { wait: 300 })]);
    expect(kept!.status).toBe('passed');
    expect(silent!.status).toBe('failed');
    expect(silent!.checks.find((c) => c.type === 'spans')?.message).toMatch(/no spans arrived for this request \(trace [0-9a-f]{32}\): is the system exporting to http:\/\/127\.0\.0\.1:\d+/);
  }, 30_000);
});
