import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { runLoadTest } from '../../packages/core/src/index.js';
import { fastHttpRefusal, fastHttpSender } from '../../packages/core/src/protocols/http/fast-send.js';
import { CookieJar } from '../../packages/core/src/cookies/cookie-jar.js';

let server: Server;
let base: string;
const seen: Array<{ path: string; cookie?: string; auth?: string; agent?: string; body: string; encoding?: string }> = [];
let sid = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = req.url!;
      seen.push({ path, cookie: req.headers.cookie, auth: req.headers.authorization, agent: req.headers['user-agent'], body, encoding: req.headers['accept-encoding'] as string });
      if (path === '/login') return res.writeHead(200, { 'set-cookie': `sid=u${++sid}; Path=/` }).end('{}');
      if (path === '/me') return res.writeHead(req.headers.cookie ? 200 : 401).end(JSON.stringify({ cookie: req.headers.cookie }));
      if (path === '/moved') return res.writeHead(302, { location: '/ok' }).end();
      if (path === '/gzip') return res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('x'.repeat(10_000)));
      if (path === '/fail') return res.writeHead(503).end('down');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

describe("the load generator's fast way to send a request", () => {
  it('sends the same request as the full way: method, URL with params, headers, authorization, body', async () => {
    seen.length = 0;
    const f = await fastHttpSender({ method: 'POST', url: `${base}/ok`, params: [{ key: 'a', value: '1 2' }], headers: [{ key: 'X-Trace', value: 't' }], auth: { type: 'bearer', token: 'tok' }, body: { type: 'json', content: '{"n":1}' } });
    expect(f).toBeDefined();
    const r = await f!.send();
    expect(r).toMatchObject({ status: 200, size: 11 });
    expect(r.ttfbMs).toBeGreaterThan(0);
    expect(r.totalMs).toBeGreaterThanOrEqual(r.ttfbMs);
    expect(seen[0]).toMatchObject({ path: '/ok?a=1+2', auth: 'Bearer tok', body: '{"n":1}', encoding: 'gzip, deflate, br' });
    expect(seen[0]!.agent).toMatch(/^TestPion\//);
  });

  it('keeps the cookies of each virtual user apart', async () => {
    const login = (await fastHttpSender({ method: 'POST', url: `${base}/login` }))!;
    const me = (await fastHttpSender({ method: 'GET', url: `${base}/me` }))!;
    const a = new CookieJar();
    const b = new CookieJar();
    await login.send(a);
    await login.send(b);
    seen.length = 0;
    expect((await me.send(a)).status).toBe(200);
    expect((await me.send(b)).status).toBe(200);
    expect((await me.send()).status).toBe(401);
    const cookies = seen.map((s) => s.cookie);
    expect(cookies[0]).toMatch(/^sid=u\d+$/);
    expect(cookies[1]).toMatch(/^sid=u\d+$/);
    expect(cookies[0]).not.toBe(cookies[1]);
    expect(cookies[2]).toBeUndefined();
  });

  it('counts a compressed body as received, without decoding it', async () => {
    const r = await (await fastHttpSender({ method: 'GET', url: `${base}/gzip` }))!.send();
    expect(r.status).toBe(200);
    expect(r.size).toBeLessThan(200);
  });

  it('says a redirect is to follow instead of following it; with follow off the 302 is the answer', async () => {
    expect(await (await fastHttpSender({ method: 'GET', url: `${base}/moved` }))!.send()).toMatchObject({ status: 302, redirect: true });
    const r = await (await fastHttpSender({ method: 'GET', url: `${base}/moved`, settings: { followRedirects: false } }))!.send();
    expect(r.status).toBe(302);
    expect(r.redirect).toBeUndefined();
  });

  it('refuses what is not the same bytes every time, with the reason', () => {
    expect(fastHttpRefusal({ method: 'GET', url: base })).toBeUndefined();
    expect(fastHttpRefusal({ method: 'GET', url: base, auth: { type: 'basic', username: 'u', password: 'p' } })).toBeUndefined();
    expect(fastHttpRefusal({ method: 'GET', url: base, auth: { type: 'digest', username: 'u', password: 'p' } })).toMatch(/digest authorization is computed for each request/);
    expect(fastHttpRefusal({ method: 'POST', url: base, body: { type: 'multipart', fields: [] } })).toMatch(/read from files/);
    expect(fastHttpRefusal({ method: 'GET', url: base, settings: { retries: 2 } })).toBe('it retries');
  });

  it('a connection error rejects with the error the full way reports', async () => {
    const f = (await fastHttpSender({ method: 'GET', url: 'http://127.0.0.1:1/none' }))!;
    await expect(f.send()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});

describe('a load test over the fast way', () => {
  it('counts requests, statuses, bytes, server time and connections as before', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/ok` } }, virtualUsers: 4, durationSec: 0.6 }, {});
    expect(snap.requests).toBeGreaterThan(20);
    expect(snap.errors).toBe(0);
    expect(snap.statusCodes).toEqual({ '200': snap.requests });
    expect(snap.bytes).toBe(snap.requests * 11);
    expect(snap.http!.ttfb.count).toBe(snap.requests);
    // a few connections for four users (the pool may open one more while another is still connecting); the rest reuse them
    expect(snap.http!.newConnections).toBeGreaterThanOrEqual(1);
    expect(snap.http!.newConnections).toBeLessThanOrEqual(12);
    expect(snap.http!.reused).toBeGreaterThan(snap.http!.newConnections);
    expect(snap.http!.newConnections + snap.http!.reused).toBe(snap.requests);
  });

  it('a failing status is an error; a request that redirects is followed (the full way from then on)', async () => {
    const bad = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/fail` } }, virtualUsers: 2, durationSec: 0.3 }, {});
    expect(bad.errors).toBe(bad.requests);
    expect(bad.statusCodes).toEqual({ '503': bad.requests });
    const moved = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/moved` } }, virtualUsers: 2, durationSec: 0.3 }, {});
    expect(moved.errors).toBe(0);
    expect(Object.keys(moved.statusCodes)).toEqual(['200']);
  });

  it('a sequence keeps a session per user through the fast way', async () => {
    const snap = await runLoadTest(
      { target: { kind: 'sequence', requests: [{ name: 'Login', request: { method: 'POST', url: `${base}/login` } }, { name: 'Me', request: { method: 'GET', url: `${base}/me` } }] }, virtualUsers: 3, durationSec: 0.4 },
      {},
    );
    expect(snap.errors).toBe(0);
    expect(snap.perRequest!.map((p) => p.name)).toEqual(['Login', 'Me']);
    expect(snap.perRequest![1]!.errors).toBe(0);
  });

  // CPU time is measured, so a machine busy with the whole suite can still inflate it: tried again before it fails
  it('budget: the generator spends well under 400 µs of its own time per request (it was 164 µs before the fast way, 48 µs after)', { retry: 3 }, async () => {
    const c0 = process.cpuUsage();
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/ok` } }, virtualUsers: 20, durationSec: 1 }, {});
    const c = process.cpuUsage(c0);
    // this process is the server too, so the number is generous; a return to fetch per request would still break it on a quiet machine
    expect((c.user + c.system) / snap.requests).toBeLessThan(400);
    expect(snap.requests).toBeGreaterThan(1000);
  });

  it('stopping the run ends it at once', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    const t0 = performance.now();
    await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/ok` } }, virtualUsers: 5, durationSec: 30 }, { signal: ctrl.signal });
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
