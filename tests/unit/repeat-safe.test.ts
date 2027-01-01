import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runTests, type TestResult } from '../../packages/core/src/index.js';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { fakeServices } from '../helpers.js';

// A shop: /orders makes an order each time; /safe keeps the answer of an Idempotency-Key; /strict refuses the repeat.
let server: Server;
let base = '';
let n = 0;
const seen: string[] = [];
const kept = new Map<string, string>();
const gone = new Set<string>();

beforeEach(() => (kept.clear(), gone.clear(), (seen.length = 0), (n = 0)));
beforeAll(async () => {
  server = createServer((req, res) => {
    const key = String(req.headers['idempotency-key'] ?? '');
    const send = (status: number, body?: unknown) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(body === undefined ? '' : JSON.stringify(body)));
    seen.push(`${req.method} ${req.url} ${key}`);
    req.resume();
    req.on('end', () => {
      if (req.url === '/orders') return send(201, { id: ++n, at: `t${n}` });
      if (req.url === '/safe') {
        const before = kept.get(key);
        if (before) return send(200, JSON.parse(before));
        kept.set(key, JSON.stringify({ id: ++n }));
        return send(201, { id: n });
      }
      if (req.url === '/strict') return ++n === 1 ? send(201, { id: 1 }) : send(409, { error: 'duplicate' });
      if (req.url === '/drop') return ++n === 1 ? send(200, {}) : void req.socket.destroy();
      if (req.url === '/text') return void res.end(`order ${++n}`);
      if (req.url?.startsWith('/cached')) {
        const tag = req.url === '/cached-moving' ? `"v${++n}"` : '"v1"';
        res.setHeader(req.url === '/cached-date' ? 'last-modified' : 'etag', req.url === '/cached-date' ? 'Fri, 01 Jan 2027 10:00:00 GMT' : tag);
        if (req.url !== '/cached-ignored' && (req.headers['if-none-match'] === tag || req.headers['if-modified-since'])) return void res.writeHead(304).end();
        return send(200, { a: 1 });
      }
      if (req.method === 'DELETE') return gone.has(req.url!) ? send(404) : (gone.add(req.url!), send(204));
      send(500, {});
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

const run = async (step: object, cfg: object = {}, type = 'repeat-safe') => {
  let result: TestResult | undefined;
  const tests = [{ name: 'step', ...step, assertions: [{ type, ...cfg }] }];
  await runTests({ name: 'r', tests: tests as never, services: fakeServices({}) as never, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && (result = e.result)) });
  return result!.checks.find((c) => c.type === type)!;
};
const check = (method: string, path: string, cfg: object = {}, headers: Array<{ key: string; value: string }> = []) => run({ type: 'http', request: { method, url: base + path, headers } }, cfg);

describe('the repeat-safe check', () => {
  it('finds a create that runs twice, and names what changed', async () => {
    const r = await check('POST', '/orders');
    expect(r).toMatchObject({ passed: false, message: 'sent twice, the second answer is another one: $.id is 2, was 1; $.at is "t2", was "t1". It may have been carried out twice' });
    expect(seen).toHaveLength(2);
    expect(await check('POST', '/orders', { expected: 201 })).toMatchObject({ passed: false });
    expect(await check('POST', '/orders', { ignore: ['$.id', '$.at'] })).toMatchObject({ passed: true });
    expect((await check('POST', '/orders', {}, [{ key: 'Idempotency-Key', value: 'k' }])).message).toMatch(/may not look at the Idempotency-Key header$/);
  });

  it('the same request goes out: a made-up key keeps its value, and 200 after 201 is the same answer', async () => {
    expect(await check('POST', '/safe', {}, [{ key: 'Idempotency-Key', value: '{{$uuid}}' }])).toMatchObject({ passed: true, message: 'sent twice, the answer is the same' });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).toMatch(/[0-9a-f-]{36}$/);
  });

  it('a refused repeat fails unless it is allowed; a second DELETE may say it is gone', async () => {
    expect(await check('POST', '/strict')).toMatchObject({ passed: false, message: expect.stringContaining('the second request answered 409, the first 201') });
    n = 0;
    expect(await check('POST', '/strict', { expected: 409 })).toMatchObject({ passed: true });
    n = 0;
    expect(await check('POST', '/strict', { expected: ['4xx'] })).toMatchObject({ passed: true });
    expect(await check('DELETE', '/orders/7')).toMatchObject({ passed: true, message: 'the second DELETE answered 404: it is gone' });
  });

  it('text bodies, no second answer, a first answer that failed, a step that is no request', async () => {
    expect((await check('GET', '/text')).message).toBe('sent twice, the second answer is another one: order 2, was order 1');
    n = 0;
    expect((await check('GET', '/drop')).message).toMatch(/^the second request got no answer: /);
    seen.length = 0;
    expect((await check('GET', '/broken')).message).toBe('the first answer was 500: the request was not sent again');
    expect(seen).toHaveLength(1);
    expect(await run({ type: 'wait', ms: 1 })).toMatchObject({ passed: false, message: expect.stringContaining('works on http steps') });
  });
});

describe('the not-modified check', () => {
  const cached = (path: string, method = 'GET', headers: Array<{ key: string; value: string }> = []) => run({ type: 'http', request: { method, url: base + path, headers } }, {}, 'not-modified');

  it('passes on 304, with an ETag or a date, and replaces a header of the request', async () => {
    expect(await cached('/cached')).toMatchObject({ passed: true, message: 'asked again with If-None-Match: "v1", the server answered 304' });
    expect(await cached('/cached-date')).toMatchObject({ passed: true, message: expect.stringContaining('If-Modified-Since: Fri, 01 Jan 2027') });
    expect(await cached('/cached', 'GET', [{ key: 'if-none-match', value: '"old"' }])).toMatchObject({ passed: true });
  });

  it('says why it fails', async () => {
    expect((await cached('/cached-ignored')).message).toMatch(/the server answered 200, not 304: it sent 7 bytes again$/);
    expect((await cached('/cached-moving')).message).toMatch(/not 304: its ETag is "v2" this time: does it change with every answer\?$/);
    expect((await cached('/text')).message).toMatch(/has no ETag and no Last-Modified/);
    expect((await cached('/cached', 'POST')).message).toMatch(/is for GET and HEAD, not POST/);
  });
});

it("the editor's Send sends it again too", async () => {
  const home = mkdtempSync(join(tmpdir(), 'tp-repeat-'));
  const be = new Backend({ appDir: home, emit: () => undefined });
  try {
    const send = async (path: string, headers: Array<{ key: string; value: string }>, type: string) => {
      const r = (await be.invoke('http.send', { request: { method: type === 'not-modified' ? 'GET' : 'POST', url: base + path, headers }, assertions: [{ type }] })) as { checks: Array<{ passed: boolean; message?: string }> };
      return r.checks[0]!;
    };
    expect(await send('/orders', [], 'repeat-safe')).toMatchObject({ passed: false, message: expect.stringMatching(/sent twice, the second answer is another one: \$\.id is 2, was 1/) });
    expect(await send('/safe', [{ key: 'Idempotency-Key', value: 'k1' }], 'repeat-safe')).toMatchObject({ passed: true });
    expect(await send('/cached', [], 'not-modified')).toMatchObject({ passed: true });
  } finally {
    await be.dispose();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
