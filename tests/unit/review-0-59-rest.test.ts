// The last items of the review of 0.59.0: each case failed before its fix.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTestsFromFile, runLoadTest, runTests, type ExecServices, type TestResult } from '../../packages/core/src/index.js';
import { afterRedirect } from '../../packages/core/src/protocols/http/fast-send.js';
import { refusedConnectionParams } from '../../packages/core/src/runner/db-datasets.js';
import { mysqlPoolOver, type MysqlPoolLike } from '../../packages/core/src/samplers/sql.js';
import { fakeServices } from '../helpers.js';

let server: Server;
let base: string;
let seen: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url === '/down') return void res.writeHead(500).end('no');
    if (req.url === '/never') return; // never answered
    if (req.url === '/moved') return void res.writeHead(302, { location: '/landed' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
beforeEach(() => void (seen = []));

let dir: string;
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), 'tp-review-rest-'))));
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows can hold the folder of a program that was just stopped a while longer; it is a temporary folder
  }
});
const run = async (yaml: string, extra: Partial<ExecServices> = {}) => {
  const file = join(dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  await runTests({ name: 't', tests, services: { ...fakeServices({ timeoutMs: 5000 }), workspaceRoot: dir, ...extra }, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
  return results;
};
const problem = (r: TestResult) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '';

describe('the load generator', () => {
  it('every user stopped after a failure: the reason says so, not that every iteration was done', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 2, durationSec: 20, onError: 'stopUser' });
    expect(snap.requests).toBe(2);
    expect(snap.stopped).toEqual({ reason: 'users' });
  });

  it('a request the stop cut off is not a request of the test', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 400);
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/never` } }, virtualUsers: 3, durationSec: 20 }, { signal: stop.signal });
    expect(seen.length).toBeGreaterThan(0);
    expect(snap.requests).toBe(0);
    expect(snap.errors).toBe(0);
  });

  it('a request that turns out to redirect is not sent a second time', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'POST', url: `${base}/moved`, body: { type: 'json', content: '{"a":1}' } } }, virtualUsers: 1, durationSec: 20, maxIterations: 3 });
    expect(snap.requests).toBe(3);
    expect(seen.filter((s) => s === 'POST /moved')).toHaveLength(3);
    expect(seen.filter((s) => s === 'GET /landed')).toHaveLength(3);
  });

  it('what follows a redirect: the method, the body and the authorization, as the full way does it', () => {
    const post = { method: 'POST', url: 'http://a.test/x', params: [{ key: 'q', value: '1' }], headers: [{ key: 'Content-Type', value: 'application/json' }, { key: 'Authorization', value: 'Bearer t' }, { key: 'X-Keep', value: '1' }], auth: { type: 'bearer' as const, token: 't' }, body: { type: 'json' as const, content: '{}' } };
    const same = afterRedirect(post, 302, 'http://a.test/y?z=2', 'http://a.test');
    expect(same).toMatchObject({ method: 'GET', url: 'http://a.test/y?z=2', auth: { type: 'bearer' } });
    expect(same.body).toBeUndefined();
    expect(same.params).toBeUndefined();
    expect(same.headers?.map((h) => h.key)).toEqual(['Authorization', 'X-Keep']);
    const kept = afterRedirect(post, 307, 'http://b.test/y', 'http://a.test');
    expect(kept).toMatchObject({ method: 'POST', body: { type: 'json' }, auth: { type: 'none' } });
    expect(kept.headers?.map((h) => h.key)).toEqual(['Content-Type', 'X-Keep']);
  });
});

describe('a connection URL', () => {
  it('options= that changes whether the session reads only is refused; other options are not', async () => {
    expect(refusedConnectionParams(new URL('http://h/db?options=-c%20default_transaction_read_only%3Doff').searchParams)).toEqual(['options (a read_only or role setting)']);
    expect(refusedConnectionParams(new URL('http://h/db?options=endpoint%3Dep-cool-1&sslmode=require').searchParams)).toEqual([]);
    expect(refusedConnectionParams(new URL('http://h/db?Host=10.0.0.5&port=1').searchParams)).toEqual(['Host', 'port']);
    const [r] = await run(`tests:\n  - name: q\n    type: sql\n    connection: "postgres://u:p@db.example.com/app?options=-c%20default_transaction_read_only%3Doff"\n    query: select 1\n`);
    expect(problem(r!)).toMatch(/sets options \(a read_only or role setting\) after the \?/);
  });
});

describe('a sql step on MySQL', () => {
  const fake = (failRollback = false) => {
    const log: string[] = [];
    const text = (sql: unknown) => (typeof sql === 'string' ? sql : (sql as { sql: string }).sql);
    const conn = {
      query: async (sql: unknown) => {
        log.push(text(sql));
        if (failRollback && text(sql) === 'ROLLBACK') throw new Error('gone');
        if (text(sql).startsWith('select boom')) throw new Error('boom');
        return [[{ n: 1 }]];
      },
      release: () => void log.push('(released)'),
      destroy: () => void log.push('(closed)'),
    };
    const pool: MysqlPoolLike = { query: async (sql) => (log.push(`pool: ${text(sql)}`), [{ affectedRows: 2 }]), getConnection: async () => conn, end: async () => undefined };
    return { log, pool };
  };

  it('a reading step runs in a read-only transaction of its own, which is given up', async () => {
    const { log, pool } = fake();
    expect(await mysqlPoolOver(pool, true).query('select 1', undefined, 1000)).toEqual({ rows: [{ n: 1 }], rowCount: 1 });
    expect(log).toEqual(['START TRANSACTION READ ONLY', 'select 1', 'ROLLBACK', '(released)']);
  });

  it('a statement that fails still ends its transaction; a connection that cannot is closed, not used again', async () => {
    const a = fake();
    await expect(mysqlPoolOver(a.pool, true).query('select boom', undefined, 1000)).rejects.toThrow('boom');
    expect(a.log).toEqual(['START TRANSACTION READ ONLY', 'select boom', 'ROLLBACK', '(released)']);
    const b = fake(true);
    await mysqlPoolOver(b.pool, true).query('select 1', undefined, 1000);
    expect(b.log.at(-1)).toBe('(closed)');
  });

  it('a writing step goes to the pool as it is', async () => {
    const { log, pool } = fake();
    expect(await mysqlPoolOver(pool, false).query('delete from t', undefined, 1000)).toEqual({ rows: [], rowCount: 2 });
    expect(log).toEqual(['pool: delete from t']);
  });
});

describe('a tcp step', () => {
  it('maxBytes is read and checked', async () => {
    const load = async (value: string) => {
      const file = join(dir, `tcp${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(file, `tests:\n  - name: s\n    type: tcp\n    address: 127.0.0.1:9\n    maxBytes: ${value}\n`);
      const out = [];
      for await (const t of loadTestsFromFile(file)) out.push(t);
      return out[0] as unknown as { maxBytes?: number };
    };
    expect((await load('2048')).maxBytes).toBe(2048);
    await expect(load('0')).rejects.toThrow(/maxBytes: is the most bytes kept/);
  });
});

describe('a command step that runs out of time', () => {
  it('ends the programs its program started too', async () => {
    const mark = join(dir, 'still-running.txt');
    writeFileSync(join(dir, 'child.js'), `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(mark)}, 'x'), 3000);\n`);
    writeFileSync(join(dir, 'parent.js'), `require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'child.js')], { stdio: 'ignore' });\nsetTimeout(() => {}, 60000);\n`);
    const [r] = await run(`tests:\n  - name: c\n    type: command\n    command: node\n    args: [parent.js]\n    timeoutMs: 700\n`, { commandAllowed: () => true });
    expect(problem(r!)).toMatch(/did not end within 700 ms/);
    await new Promise((ok) => setTimeout(ok, 4500));
    expect(existsSync(mark)).toBe(false);
  }, 20_000);
});
