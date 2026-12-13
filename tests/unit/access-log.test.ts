import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { accessLogReplay, readAccessLogFile, replayFeed } from '../../packages/core/src/load/access-log-replay.js';
import { feedVariants } from '../../packages/core/src/load/feed.js';
import { VariableScope } from '../../packages/core/src/vars/variables.js';
import { accessLogParser, accessLogToPlan, collapsePathIds, linesOf, parseAccessLog, parseAccessLogLines, parseClfTime, type AccessLogEntry } from '../../packages/core/src/load/access-log.js';
import { loadProfile } from '../../packages/core/src/load/profile.js';
import { ApsError } from '../../packages/core/src/errors.js';

const T0 = Date.UTC(2026, 9, 10, 13, 55, 36);

describe('an access log is read', () => {
  it('reads the time of a common log line with its zone', () => {
    expect(parseClfTime('10/Oct/2026:13:55:36 +0000')).toBe(T0);
    expect(parseClfTime('10/Oct/2026:06:55:36 -0700')).toBe(T0);
    expect(parseClfTime('10/Oct/2026:15:55:36 +0200')).toBe(T0);
    expect(parseClfTime('yesterday')).toBeNaN();
  });

  it('reads the common format', () => {
    const r = parseAccessLog('127.0.0.1 - frank [10/Oct/2026:13:55:36 +0000] "GET /apache_pb.gif HTTP/1.0" 200 2326\n');
    expect(r.format).toBe('common');
    expect(r.lines).toBe(1);
    expect(r.entries).toEqual([{ time: T0, method: 'GET', path: '/apache_pb.gif', status: 200, bytes: 2326, client: '127.0.0.1' }]);
  });

  it('reads the combined format, with a request time and a host after it', () => {
    const log = [
      '203.0.113.9 - - [10/Oct/2026:13:55:36 +0000] "GET /pets?limit=10 HTTP/1.1" 200 512 "https://shop.test/" "Mozilla/5.0 (X11; Linux) \\"quoted\\"" 0.250 shop.test',
      '203.0.113.9 - - [10/Oct/2026:13:55:37 +0000] "POST /orders HTTP/1.1" 201 - "-" "curl/8.0" 1500',
    ].join('\n');
    const r = parseAccessLog(log);
    expect(r.format).toBe('combined');
    expect(r.entries[0]).toEqual({
      time: T0,
      method: 'GET',
      path: '/pets?limit=10',
      status: 200,
      bytes: 512,
      client: '203.0.113.9',
      referer: 'https://shop.test/',
      userAgent: 'Mozilla/5.0 (X11; Linux) "quoted"',
      durationMs: 250,
      host: 'shop.test',
    });
    // a whole number after the user agent is Apache's microseconds
    expect(r.entries[1]).toMatchObject({ method: 'POST', path: '/orders', status: 201, userAgent: 'curl/8.0', durationMs: 1.5 });
    expect(r.entries[1]!.bytes).toBeUndefined();
    expect(parseAccessLog(log.split('\n')[1]!, { durationUnit: 'ms' }).entries[0]!.durationMs).toBe(1500);
  });

  it('reads a virtual host before the client (vhost_combined)', () => {
    const r = parseAccessLog('shop.test:443 198.51.100.7 - - [10/Oct/2026:13:55:36 +0000] "HEAD /health HTTP/1.1" 204 0 "-" "probe"');
    expect(r.entries[0]).toMatchObject({ host: 'shop.test', client: '198.51.100.7', method: 'HEAD', path: '/health', status: 204 });
  });

  it('reads JSON lines: nginx, Caddy and loose keys', () => {
    const nginx = JSON.stringify({
      time_iso8601: '2026-10-10T13:55:36+00:00',
      remote_addr: '10.0.0.1',
      request: 'GET /a?x=1 HTTP/1.1',
      status: '200',
      body_bytes_sent: '42',
      request_time: '0.012',
      http_user_agent: 'ua',
      http_referer: '',
      http_host: 'a.test',
    });
    const caddy = JSON.stringify({
      level: 'info',
      ts: T0 / 1000 + 1.5,
      logger: 'http.log.access',
      request: { remote_ip: '10.0.0.2', method: 'POST', host: 'b.test', uri: '/b', headers: { 'User-Agent': ['caddy-ua'], Cookie: ['sid=secret'] } },
      duration: 0.004,
      size: 7,
      status: 201,
    });
    const loose = JSON.stringify({ '@timestamp': '2026-10-10T13:55:39Z', method: 'delete', url: 'https://c.test:443/c/1?y=2', statusCode: 204, duration_ms: 9 });
    const r = parseAccessLog([nginx, caddy, loose].join('\n'));
    expect(r.format).toBe('json');
    expect(r.skipped).toEqual([]);
    expect(r.entries[0]).toEqual({ time: T0, method: 'GET', path: '/a?x=1', status: 200, bytes: 42, durationMs: 12, host: 'a.test', userAgent: 'ua', client: '10.0.0.1' });
    expect(r.entries[1]).toEqual({ time: T0 + 1500, method: 'POST', path: '/b', status: 201, bytes: 7, durationMs: 4, host: 'b.test', userAgent: 'caddy-ua', client: '10.0.0.2' });
    expect(r.entries[2]).toEqual({ time: T0 + 3000, method: 'DELETE', path: '/c/1?y=2', status: 204, durationMs: 9, host: 'c.test' });
    // nothing of a cookie is ever in an entry
    expect(JSON.stringify(r.entries)).not.toContain('secret');
  });

  it('reads a load balancer line and a W3C log with its Fields line', () => {
    const alb =
      'https 2026-10-10T13:55:36.000000Z app/my-lb/50dc6c495c0c9188 192.168.131.39:2817 10.0.0.1:80 0.001 0.020 0.002 200 200 34 366 "GET https://www.example.com:443/items?page=2 HTTP/1.1" "curl/7.46.0" ECDHE-RSA-AES128-GCM-SHA256 TLSv1.2 arn:aws:x "Root=1-58337262" "-" "-" 0 2026-10-10T13:55:35.000000Z "forward" "-" "-" "10.0.0.1:80" "200" "-" "-"';
    const a = parseAccessLog(alb);
    expect(a.format).toBe('alb');
    expect(a.entries[0]).toEqual({
      time: T0,
      method: 'GET',
      path: '/items?page=2',
      status: 200,
      bytes: 366,
      durationMs: 23,
      host: 'www.example.com',
      userAgent: 'curl/7.46.0',
      client: '192.168.131.39',
    });

    const w3c = [
      '#Version: 1.0',
      '#Fields: date time x-edge-location sc-bytes c-ip cs-method cs(Host) cs-uri-stem sc-status cs(Referer) cs(User-Agent) cs-uri-query time-taken',
      ['2026-10-10', '13:55:36', 'LAX1', '2390', '192.0.2.10', 'GET', 'd111.cloudfront.net', '/view/my/file.html', '200', '-', 'Mozilla/4.0%20(compatible)', 'a=1', '0.001'].join('\t'),
    ].join('\n');
    const w = parseAccessLog(w3c);
    expect(w.format).toBe('w3c');
    expect(w.lines).toBe(3);
    expect(w.entries[0]).toEqual({
      time: T0,
      method: 'GET',
      path: '/view/my/file.html?a=1',
      status: 200,
      bytes: 2390,
      durationMs: 1,
      host: 'd111.cloudfront.net',
      userAgent: 'Mozilla/4.0 (compatible)',
      client: '192.0.2.10',
    });
  });

  it('lists the lines it could not read, 50 at most, and counts them all', () => {
    const bad = Array.from({ length: 60 }, (_, i) => `garbage ${i}`);
    const r = parseAccessLog(
      [
        '',
        ...bad,
        '1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "\\x16\\x03\\x01" 400 0',
        '1.2.3.4 - - [not a date] "GET / HTTP/1.1" 200 1',
        '{broken',
        '1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET / HTTP/1.1" 200 1\r',
      ].join('\n'),
    );
    expect(r.entries).toHaveLength(1);
    expect(r.lines).toBe(65);
    expect(r.skipped).toHaveLength(50);
    expect(r.skippedCount).toBe(63);
    expect(r.skipped[0]).toEqual({ line: 2, reason: 'not an access log line' });
    expect(parseAccessLog('{broken').skipped[0]!.reason).toBe('not valid JSON');
    expect(parseAccessLog('1.2.3.4 - - [not a date] "GET / HTTP/1.1" 200 1').skipped[0]!.reason).toContain('not a date');
    expect(parseAccessLog('1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "\\x16\\x03" 400 0').skipped[0]!.reason).toContain('METHOD /path');
  });

  it('takes the lines one at a time, from a text, a list or a stream, and stops at maxEntries', async () => {
    const line = (i: number) => `1.2.3.4 - - [10/Oct/2026:13:55:${String(36 + (i % 20)).padStart(2, '0')} +0000] "GET /p/${i} HTTP/1.1" 200 1`;
    const text = Array.from({ length: 300 }, (_, i) => line(i)).join('\n');
    expect([...linesOf('a\nb\n\nc')]).toEqual(['a', 'b', '', 'c']);
    expect(parseAccessLog(text).entries).toHaveLength(300);
    expect(parseAccessLog(text.split('\n')).entries).toHaveLength(300);
    async function* stream() {
      for (const l of text.split('\n')) yield l;
    }
    expect((await parseAccessLogLines(stream())).entries).toHaveLength(300);
    const cut = parseAccessLog(text, { maxEntries: 100 });
    expect(cut.entries).toHaveLength(100);
    expect(cut.truncated).toBe(true);
    expect(cut.lines).toBe(300);
    const p = accessLogParser();
    p.push('﻿' + line(1));
    expect(p.end().entries[0]!.path).toBe('/p/1');
  });
});

describe('an access log becomes a load test', () => {
  const at = (sec: number, method: string, path: string): AccessLogEntry => ({ time: T0 + sec * 1000, method, path });
  const entries = [
    at(0, 'GET', '/pets'),
    at(0, 'GET', '/pets/17'),
    at(0.4, 'GET', '/logo.png'),
    at(1, 'POST', '/orders'),
    at(1, 'GET', '/pets/42?token=abc123&limit=5'),
    at(4, 'HEAD', '/health'),
    at(4.2, 'GET', '/admin/users'),
  ];

  it('keeps the arrival times: step stages of arrivals and a feed row per request', () => {
    const p = accessLogToPlan(entries, { baseUrl: 'http://localhost:8080/' });
    expect(p.rows).toEqual([
      { method: 'GET', path: '/pets', offsetMs: 0 },
      { method: 'GET', path: '/pets/17', offsetMs: 0 },
      { method: 'GET', path: '/pets/42?limit=5', offsetMs: 1000 },
      { method: 'HEAD', path: '/health', offsetMs: 4000 },
      { method: 'GET', path: '/admin/users', offsetMs: 4200 },
    ]);
    expect(p.config.model).toBe('arrivals');
    expect(p.config.durationSec).toBe(5);
    expect(p.config.stages).toEqual([
      { durationSec: 1, target: 2, mode: 'step' },
      { durationSec: 1, target: 1, mode: 'step' },
      { durationSec: 2, target: 0, mode: 'step' },
      { durationSec: 1, target: 2, mode: 'step' },
    ]);
    // the engine takes the stages, and they start as many iterations as there are rows
    const profile = loadProfile(p.config.stages!);
    expect(profile.totalSec).toBe(5);
    expect(p.config.stages!.reduce((n, s) => n + s.target * s.durationSec, 0)).toBe(5);
    expect(p.config.feed).toEqual({ per: 'iteration', order: 'sequential', atEnd: 'stop' });
    expect(p.config.maxIterations).toBe(5);
    expect(p.config.target).toMatchObject({ kind: 'http', request: { method: '{{method}}', url: '{{baseUrl}}{{path}}' } });
    const variants = (p.config.target as { variants: Array<{ method: string; url: string }> }).variants;
    expect(variants).toHaveLength(5);
    expect(variants[2]).toEqual({ method: 'GET', url: 'http://localhost:8080/pets/42?limit=5' });
    expect(p.summary).toMatchObject({ requests: 5, durationMs: 4200, peakRps: 2, meanRps: 1, byMethod: { GET: 4, HEAD: 1 }, dropped: { 'static file': 1, 'method POST': 1 } });
    expect(p.summary.byPath[0]).toEqual({ path: '/pets/{id}', count: 2 });
    // the credential of the query is in no part of the plan
    expect(JSON.stringify(p)).not.toContain('abc123');
    expect(p.notes.join(' ')).toContain('looks like a credential');
  });

  it('replays writes only when told to', () => {
    expect(() => accessLogToPlan(entries, { baseUrl: 'http://localhost:8080', methods: ['GET', 'POST'] })).toThrow(ApsError);
    expect(() => accessLogToPlan(entries, { baseUrl: 'http://localhost:8080', methods: ['GET', 'POST'] })).toThrow(/can change data/);
    const p = accessLogToPlan(entries, { baseUrl: 'http://localhost:8080', allowWrites: true });
    expect(p.summary.byMethod).toEqual({ GET: 4, POST: 1, HEAD: 1 });
    expect(p.notes.join(' ')).toContain('without a body');
    expect(accessLogToPlan(entries, { baseUrl: 'http://localhost:8080', methods: ['post'], allowWrites: true }).rows).toEqual([{ method: 'POST', path: '/orders', offsetMs: 0 }]);
  });

  it('filters by path, keeps static files when asked, and sorts lines that are out of order', () => {
    const only = accessLogToPlan(entries, { baseUrl: 'http://x.test', include: ['/pets'], exclude: ['/pets/4*'] });
    expect(only.rows.map((r) => r.path)).toEqual(['/pets', '/pets/17']);
    expect(accessLogToPlan(entries, { baseUrl: 'http://x.test', include: ['/**/users', /^\/health$/] }).rows.map((r) => r.path)).toEqual(['/health', '/admin/users']);
    expect(accessLogToPlan(entries, { baseUrl: 'http://x.test', dropStatic: false }).rows.map((r) => r.path)).toContain('/logo.png');
    expect(accessLogToPlan(entries, { baseUrl: 'http://x.test', collapseIds: false }).summary.byPath.map((b) => b.path)).toContain('/pets/17');
    const shuffled = accessLogToPlan([entries[5]!, entries[0]!, entries[6]!], { baseUrl: 'http://x.test' });
    expect(shuffled.rows.map((r) => r.offsetMs)).toEqual([0, 4000, 4200]);
  });

  it('plays faster or slower, and keeps to the most requests and the most stages', () => {
    const fast = accessLogToPlan(entries, { baseUrl: 'http://x.test', speed: 2 });
    expect(fast.rows.map((r) => r.offsetMs)).toEqual([0, 0, 500, 2000, 2100]);
    expect(fast.config.durationSec).toBe(3);
    const many = Array.from({ length: 2000 }, (_, i) => at(i, 'GET', `/n/${i}`));
    const long = accessLogToPlan(many, { baseUrl: 'http://x.test', maxRequests: 1500 });
    expect(long.rows).toHaveLength(1500);
    expect(long.summary.dropped['over the most requests']).toBe(500);
    expect(long.config.stages!.length).toBeLessThanOrEqual(200);
    expect(loadProfile(long.config.stages!).totalSec).toBe(1500);
    expect(Math.round(long.config.stages!.reduce((n, s) => n + s.target * s.durationSec, 0))).toBe(1500);
    expect(long.summary.byPath).toEqual([{ path: '/n/{id}', count: 1500 }]);
    expect(long.notes.join(' ')).toContain('stages of 8 s');
  });

  it('takes a variable as base URL, and refuses what is not an address', () => {
    const p = accessLogToPlan(entries, { baseUrl: '{{shopUrl}}' });
    expect(p.config.target).toEqual({ kind: 'http', request: { method: '{{method}}', url: '{{shopUrl}}{{path}}' } });
    expect(() => accessLogToPlan(entries, { baseUrl: 'localhost' })).toThrow(/base URL/);
    expect(() => accessLogToPlan(entries, { baseUrl: 'http://user:pw@x.test' })).toThrow(/user name or password/);
    expect(() => accessLogToPlan(entries, { baseUrl: 'http://x.test', speed: 0 })).toThrow(/speed/);
    expect(() => accessLogToPlan([at(0, 'POST', '/a')], { baseUrl: 'http://x.test' })).toThrow(/Nothing to replay/);
    expect(() => accessLogToPlan([], { baseUrl: 'http://x.test' })).toThrow(/no requests/);
  });

  it('names ids in paths', () => {
    expect(collapsePathIds('/users/42/orders/3fa85f64-5717-4562-b3fc-2c963f66afa6/items')).toBe('/users/{id}/orders/{id}/items');
    expect(collapsePathIds('/v1/files/0123456789abcdef0123')).toBe('/v1/files/{id}');
    expect(collapsePathIds('/v1/pets')).toBe('/v1/pets');
  });
});

describe('a replayed log is safe and exact (review fixes)', () => {
  const at = (sec: number, method: string, path: string): AccessLogEntry => ({ time: T0 + sec * 1000, method, path });

  it('sends {{name}} in a logged path as text: no variable or secret of the workspace is filled in', () => {
    const log = parseAccessLog(
      ['127.0.0.1 - - [10/Oct/2026:13:55:36 +0000] "GET /search?q={{secret}} HTTP/1.1" 200 1', '127.0.0.1 - - [10/Oct/2026:13:55:36 +0000] "GET /users/{{$guid}}/{id} HTTP/1.1" 200 1'].join('\n'),
    );
    const replay = accessLogReplay(log, 'access.log', { baseUrl: '{{baseUrl}}' });
    expect(replay.plan.rows.map((r) => r.path)).toEqual(['/search?q=%7B%7Bsecret%7D%7D', '/users/%7B%7B$guid%7D%7D/%7Bid%7D']);
    expect(replay.plan.notes.join(' ')).toContain('2 requests have {{…}} in the path');
    // as the app, the CLI and the MCP tool make the requests: the row's values through the variables
    const vars = new VariableScope();
    vars.set('baseUrl', 'http://localhost:8080', 'runtime');
    vars.set('secret', 'hunter2', 'runtime');
    const missing = new Set<string>();
    const sent = feedVariants(replay.request, vars, replayFeed(replay.plan).rows, missing);
    expect(sent.map((r) => r.url)).toEqual(['http://localhost:8080/search?q=%7B%7Bsecret%7D%7D', 'http://localhost:8080/users/%7B%7B$guid%7D%7D/%7Bid%7D']);
    expect(JSON.stringify(sent)).not.toContain('hunter2');
    expect([...missing]).toEqual([]);
    // the plan's own literal requests too
    const literal = accessLogToPlan(log.entries, { baseUrl: 'http://x.test' });
    expect(JSON.stringify(literal.config.target)).not.toContain('{{secret}}');
  });

  it('starts every request of a long, sparse log: a rate is never rounded down to nothing', () => {
    // 150 requests over a week: stages of 3024 s with less than one request each
    const week = 7 * 86_400;
    const sparse = Array.from({ length: 150 }, (_, i) => at(Math.floor((i * week) / 150), 'GET', `/n/${i}`));
    const p = accessLogToPlan(sparse, { baseUrl: 'http://x.test' });
    expect(p.config.stages!.filter((s) => s.target > 0).length).toBeGreaterThan(50);
    const started = p.config.stages!.reduce((n, s) => n + s.target * s.durationSec, 0);
    expect(started).toBeGreaterThanOrEqual(150);
    expect(started).toBeLessThan(151);
    expect(p.notes.join(' ')).toMatch(/The replay lasts \d+ hours/);
    // a second with nothing in it stays at 0
    expect(accessLogToPlan([at(0, 'GET', '/a'), at(3, 'GET', '/b')], { baseUrl: 'http://x.test' }).config.stages!.map((s) => s.target)).toEqual([1, 0, 1]);
  });

  it('leaves out a request whose time is far from the others, and says so', () => {
    const p = accessLogToPlan([{ time: 1000, method: 'GET', path: '/old' }, at(0, 'GET', '/a'), at(1, 'GET', '/b'), at(2, 'GET', '/c')], { baseUrl: 'http://x.test' });
    expect(p.rows.map((r) => r.path)).toEqual(['/a', '/b', '/c']);
    expect(p.config.durationSec).toBe(3);
    expect(p.summary.dropped['a time far from the others']).toBe(1);
    expect(p.notes.join(' ')).toContain('1 request has a time more than a year from the others');
  });

  it('refuses a base URL with a query or a fragment', () => {
    expect(() => accessLogToPlan([at(0, 'GET', '/a')], { baseUrl: 'http://x.test/api?v=1' })).toThrow(/query or a fragment/);
    expect(() => accessLogToPlan([at(0, 'GET', '/a')], { baseUrl: 'http://x.test/api#top' })).toThrow(/query or a fragment/);
    expect(accessLogToPlan([at(0, 'GET', '/a')], { baseUrl: 'http://x.test/api/' }).config.target).toMatchObject({ variants: [{ url: 'http://x.test/api/a' }] });
  });
});

describe('a log file is read within bounds (review fixes)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-access-log-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const line = (sec: number, path: string) => `127.0.0.1 - - [10/Oct/2026:13:55:${String(sec).padStart(2, '0')} +0000] "GET ${path} HTTP/1.1" 200 12 "https://shop.test/" "Mozilla/5.0"`;

  it('keeps only the time, method and path, with and without a line break at the end, and reads a .gz file', async () => {
    writeFileSync(join(dir, 'a.log'), `${line(36, '/a')}\r\n${line(37, '/b')}`);
    const r = await readAccessLogFile(join(dir, 'a.log'));
    expect(r.entries).toEqual([
      { time: T0, method: 'GET', path: '/a' },
      { time: T0 + 1000, method: 'GET', path: '/b' },
    ]);
    expect(r).toMatchObject({ format: 'combined', lines: 2, skippedCount: 0 });
    writeFileSync(join(dir, 'a.log.gz'), gzipSync(`${line(36, '/a')}\n${line(37, '/b')}\n`));
    expect((await readAccessLogFile(join(dir, 'a.log.gz'))).entries).toHaveLength(2);
  });

  it('passes by a line that is too long, also one with no end, without holding it', async () => {
    writeFileSync(join(dir, 'long.log'), `${'x'.repeat(5000)}\n${line(36, '/a')}\n${'y'.repeat(300_000)}`);
    const r = await readAccessLogFile(join(dir, 'long.log'), { maxLineLength: 1000 });
    expect(r.entries.map((e) => e.path)).toEqual(['/a']);
    expect(r.lines).toBe(3);
    expect(r.skipped).toEqual([
      { line: 1, reason: 'longer than 1000 characters' },
      { line: 3, reason: 'longer than 1000 characters' },
    ]);
  });

  it('stops at the most bytes, and says the log has more', async () => {
    writeFileSync(join(dir, 'big.log'), Array.from({ length: 5000 }, (_, i) => line(i % 60, `/n/${i}`)).join('\n'));
    const r = await readAccessLogFile(join(dir, 'big.log'), { maxBytes: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.entries.length).toBeGreaterThan(0);
    expect(r.entries.length).toBeLessThan(5000);
  });

  it('says so when the log is a folder, is missing, or is a damaged .gz file', async () => {
    await expect(readAccessLogFile(dir)).rejects.toThrow(/a file, not a folder/);
    await expect(readAccessLogFile(join(dir, 'none.log'))).rejects.toThrow(/No such access log/);
    writeFileSync(join(dir, 'bad.log.gz'), 'this is not gzip');
    await expect(readAccessLogFile(join(dir, 'bad.log.gz'))).rejects.toThrow(/Could not read the access log/);
  });

  it('stops reading lines once the most entries are read', async () => {
    let given = 0;
    async function* lines() {
      for (let i = 0; i < 100; i++) {
        given++;
        yield line(i % 60, `/n/${i}`);
      }
    }
    const r = await parseAccessLogLines(lines(), { maxEntries: 3 });
    expect(r.entries).toHaveLength(3);
    expect(r.truncated).toBe(true);
    expect(given).toBe(4);
  });
});
