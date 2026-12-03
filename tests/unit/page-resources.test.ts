import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar, fetchPageResources, loadTestsFromFile, pageResourceUrls, ResourceCache, resourcesOf, runLoadTest, runTests, type TestResult } from '../../packages/core/src/index.js';

const PAGE = `<!doctype html><html><head>
  <link rel="stylesheet" href="/static/site.css">
  <link rel="canonical" href="/page">
  <link rel="icon" href="favicon.ico">
  <script src="/static/app.js"></script>
  <script>inline()</script>
</head><body>
  <img src="/img/logo.png"><img src="/img/logo.png"><img src="data:image/png;base64,AAAA">
  <img src="/img/missing.png">
  <a href="/other">not fetched</a>
  <iframe src="/frame.html"></iframe>
  <video poster="/img/poster.jpg"><source src="/media/clip.mp4"></video>
</body></html>`;

let server: Server;
let base: string;
let dir: string;
let seen: Array<{ url: string; cond: boolean; cookie: string }> = [];
let inFlight = 0;
let mostAtOnce = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? '';
    seen.push({ url, cond: !!req.headers['if-none-match'], cookie: req.headers.cookie ?? '' });
    inFlight++;
    mostAtOnce = Math.max(mostAtOnce, inFlight);
    const end = (status: number, headers: Record<string, string>, body = '') => setTimeout(() => (inFlight--, res.writeHead(status, headers).end(body)), 15);
    if (url === '/page') return end(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=abc; Path=/' }, PAGE);
    if (url === '/api') return end(200, { 'content-type': 'application/json' }, '{"html":"<img src=/img/logo.png>"}');
    if (url === '/img/missing.png') return end(404, {}, 'no');
    // the style sheet may be kept for an hour; the script must be asked for again (and has not changed); the rest say nothing
    if (url === '/static/site.css') return end(200, { 'cache-control': 'max-age=3600', 'content-type': 'text/css' }, 'body{}');
    if (url === '/static/app.js') return req.headers['if-none-match'] === '"v1"' ? end(304, { etag: '"v1"' }) : end(200, { etag: '"v1"', 'cache-control': 'no-cache' }, 'app()');
    end(200, {}, 'x'.repeat(100));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-pageres-'));
  writeFileSync(join(dir, 'page.yaml'), `tests:\n  - name: Page\n    url: "${base}/page"\n    resources: { only: "static|logo|favicon" }\n  - name: Api\n    url: "${base}/api"\n    resources: true\n`);
  writeFileSync(join(dir, 'broken.yaml'), `tests:\n  - name: Page\n    url: "${base}/page"\n    resources: true\n`);
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => void ((seen = []), (mostAtOnce = 0)));

describe('what a page embeds', () => {
  it('images, scripts, style sheets, icons, frames and media, absolute, each once, in page order; not links, not data: addresses', () => {
    expect(pageResourceUrls(PAGE, 'http://shop.test/a/page')).toEqual([
      'http://shop.test/static/site.css',
      'http://shop.test/a/favicon.ico',
      'http://shop.test/static/app.js',
      'http://shop.test/img/logo.png',
      'http://shop.test/img/missing.png',
      'http://shop.test/frame.html',
      'http://shop.test/img/poster.jpg',
      'http://shop.test/media/clip.mp4',
    ]);
    expect(pageResourceUrls(PAGE, 'http://shop.test/page', { only: '\\.(css|js)$' })).toEqual(['http://shop.test/static/site.css', 'http://shop.test/static/app.js']);
    expect(pageResourceUrls(PAGE, 'http://shop.test/page', { max: 2 })).toHaveLength(2);
    expect(pageResourceUrls('<base href="https://cdn.test/v2/"><img src="a.png">', 'http://shop.test/page')).toEqual(['https://cdn.test/v2/a.png']);
    expect(pageResourceUrls('not html at all', 'http://shop.test/')).toEqual([]);
  });

  it('the step key: true, or a map that is checked', () => {
    expect(resourcesOf(undefined)).toBeUndefined();
    expect(resourcesOf(false)).toBeUndefined();
    expect(resourcesOf(true)).toEqual({});
    expect(resourcesOf({ parallel: 4, cache: false, only: 'css', max: 10 })).toEqual({ parallel: 4, cache: false, only: 'css', max: 10 });
    expect(resourcesOf({ parallel: 0 })).toMatch(/1 to 32/);
    expect(resourcesOf({ only: '(' })).toMatch(/regular expression/);
    expect(resourcesOf({ depth: 2 })).toMatch(/not depth/);
    expect(resourcesOf('yes')).toMatch(/true .* or a map/);
  });
});

describe('the cache of one user', () => {
  it('a fresh copy is not asked for; a stale one is asked for with its validators; no-store is never kept', () => {
    let now = 1_000_000;
    const c = new ResourceCache(() => now);
    c.store('http://x/a.css', 200, [['Cache-Control', 'max-age=60'], ['ETag', '"a"']], 10);
    c.store('http://x/b.js', 200, [['Last-Modified', 'Tue, 01 Dec 2026 10:00:00 GMT']], 10);
    c.store('http://x/c.png', 200, [['Cache-Control', 'no-store'], ['ETag', '"c"']], 10);
    c.store('http://x/d.png', 200, [], 10);
    c.store('http://x/e.png', 404, [['ETag', '"e"']], 10);
    expect(c.size).toBe(2);
    expect(c.fresh('http://x/a.css')).toBe(true);
    expect(c.fresh('http://x/b.js')).toBe(false);
    expect(c.conditional('http://x/b.js')).toEqual([{ key: 'If-Modified-Since', value: 'Tue, 01 Dec 2026 10:00:00 GMT' }]);
    now += 61_000;
    expect(c.fresh('http://x/a.css')).toBe(false);
    expect(c.conditional('http://x/a.css')).toEqual([{ key: 'If-None-Match', value: '"a"' }]);
    // "not changed": fresh again for as long as the answer says
    c.store('http://x/a.css', 304, [['Cache-Control', 'max-age=60']], 0);
    expect(c.fresh('http://x/a.css')).toBe(true);
    c.clear();
    expect(c.size).toBe(0);
  });

  it('several at a time, never more than asked', async () => {
    const send = async (r: { url: string }) => {
      const res = await fetch(r.url);
      await res.arrayBuffer();
      return { status: res.status, headers: [...res.headers.entries()] as Array<[string, string]>, size: 1 };
    };
    const r = await fetchPageResources({ html: PAGE, url: `${base}/page`, options: { parallel: 3 }, send });
    expect(r).toMatchObject({ count: 8, fetched: 8, failed: 1, fromCache: 0, notModified: 0 });
    expect(r.failures).toEqual([{ url: `${base}/img/missing.png`, status: 404 }]);
    expect(mostAtOnce).toBeGreaterThan(1);
    expect(mostAtOnce).toBeLessThanOrEqual(3);
  });
});

describe('a step with resources: true', () => {
  const read = async (file: string) => {
    const tests = [];
    for await (const t of loadTestsFromFile(join(dir, file))) tests.push(t);
    return tests;
  };
  const run = async (file: string, services = fakeServices({ timeoutMs: 5000 })) => {
    const results: TestResult[] = [];
    await runTests({ name: 't', tests: await read(file), services, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
    return results;
  };

  it('the page and what it embeds, with the cookies the page set; the time is the whole page; JSON is left alone', async () => {
    // (the two steps do not depend on each other: they finish in any order)
    const both = await run('page.yaml', { ...fakeServices({ timeoutMs: 5000 }), cookieJar: new CookieJar() });
    const page = both.find((r) => r.name === 'Page');
    const api = both.find((r) => r.name === 'Api');
    expect(page!.status).toBe('passed');
    const res = (page!.metadata as { resources: { count: number; fetched: number; failed: number; ms: number; htmlMs: number } }).resources;
    expect(res).toMatchObject({ count: 4, fetched: 4, failed: 0 });
    expect(page!.latencyMs).toBeGreaterThanOrEqual(res.htmlMs + res.ms - 1);
    expect(seen.filter((s) => s.url !== '/page' && s.url !== '/api').map((s) => s.url).sort()).toEqual(['/favicon.ico', '/img/logo.png', '/static/app.js', '/static/site.css']);
    expect(seen.find((s) => s.url === '/static/site.css')!.cookie).toBe('sid=abc');
    expect(api!.status).toBe('passed');
    expect((api!.metadata as { resources?: unknown }).resources).toBeUndefined();
  });

  it('a resource that fails fails the step, and says which', async () => {
    const [page] = await run('broken.yaml');
    expect(page!.status).toBe('failed');
    expect(page!.checks.find((c) => !c.passed)!.message).toMatch(/1 of the page's 8 resources failed: 404 .*missing\.png/);
  });

  it('a wrong key is named when the file is read', async () => {
    writeFileSync(join(dir, 'wrong.yaml'), `tests:\n  - name: Page\n    url: "${base}/page"\n    resources: { parallel: 99 }\n`);
    await expect(read('wrong.yaml')).rejects.toThrow(/1 to 32/);
  });
});

describe('pages under load', () => {
  const load = (freshUsers?: boolean) => runLoadTest({ target: { kind: 'flow', file: 'page.yaml' }, virtualUsers: 1, durationSec: 30, iterationsPerUser: 3, ...(freshUsers ? { freshUsers } : {}) }, { services: fakeServices({ timeoutMs: 5000 }), testsDir: dir });

  it('a returning visitor: the cache is the user\'s own and lasts its runs (a fresh copy is not asked for, a stale one costs a 304)', async () => {
    const snap = await load();
    expect(snap.errors).toBe(0);
    // three runs, four resources each: the style sheet once (fresh for an hour), the script every time (twice "not changed"),
    // the logo and the icon every time (their answers say nothing to keep them by)
    expect(seen.filter((s) => s.url === '/static/site.css')).toHaveLength(1);
    expect(seen.filter((s) => s.url === '/static/app.js').map((s) => s.cond)).toEqual([false, true, true]);
    expect(seen.filter((s) => s.url === '/img/logo.png')).toHaveLength(3);
    expect(snap.pageResources).toMatchObject({ fetched: 10, notModified: 2, fromCache: 2, failed: 0 });
    // the page set a cookie in the first run: the user sends it from then on
    expect(seen.filter((s) => s.url === '/page').map((s) => s.cookie)).toEqual(['', 'sid=abc', 'sid=abc']);
  });

  it('a new visitor each run: no cookies, nothing cached', async () => {
    const snap = await load(true);
    expect(seen.filter((s) => s.url === '/static/site.css')).toHaveLength(3);
    expect(seen.filter((s) => s.url === '/static/app.js').map((s) => s.cond)).toEqual([false, false, false]);
    expect(seen.filter((s) => s.url === '/page').map((s) => s.cookie)).toEqual(['', '', '']);
    expect(snap.pageResources).toMatchObject({ fetched: 12, notModified: 0, fromCache: 0 });
  });
});
