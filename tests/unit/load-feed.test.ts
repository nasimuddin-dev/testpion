import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VariableScope, collectionLoadTarget, feedRowCount, feedVariants, findLoadWorkerFile, loadFeed, readFeedRows, runLoad, runLoadTest, type Collection, type FlowLoadScenario, type LoadTestConfig } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let seen: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.url!);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
beforeEach(() => void (seen = []));

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ user: `u${i}` }));
const vars = () => {
  const v = new VariableScope();
  v.set('base', base);
  return v;
};
/** GET /hi?u=<the row's user>, once per row. */
const target = (n: number): LoadTestConfig['target'] => {
  const request = { method: 'GET' as const, url: '{{base}}/hi?u={{user}}' };
  return { kind: 'http', request: vars().resolveDeep(request), variants: feedVariants(request, vars(), rows(n)) };
};
const counts = () => {
  const out: Record<string, number> = {};
  for (const u of seen) out[u.split('u=')[1]!] = (out[u.split('u=')[1]!] ?? 0) + 1;
  return out;
};

describe('a data feed under load', () => {
  it('a row for each iteration, in order, starting again after the last', async () => {
    const snap = await runLoadTest({ target: target(3), feed: {}, virtualUsers: 1, durationSec: 20, maxIterations: 7 });
    expect(seen.map((u) => u.split('u=')[1])).toEqual(['u0', 'u1', 'u2', 'u0', 'u1', 'u2', 'u0']);
    expect(snap.errors).toBe(0);
    expect(snap.stopped).toEqual({ reason: 'iterations' });
  });

  it('stop after the last row: every row is used once and the test says the data ended', async () => {
    const snap = await runLoadTest({ target: target(25), feed: { atEnd: 'stop' }, virtualUsers: 4, durationSec: 20 });
    expect(snap.requests).toBe(25);
    expect(Object.keys(counts()).length).toBe(25);
    expect(Object.values(counts()).every((n) => n === 1)).toBe(true);
    expect(snap.stopped).toEqual({ reason: 'data' });
    expect(snap.elapsedSec).toBeLessThan(5);
  });

  it('in random order with a stop: still every row once', async () => {
    const snap = await runLoadTest({ target: target(40), feed: { atEnd: 'stop', order: 'random' }, virtualUsers: 1, durationSec: 20 });
    expect(snap.requests).toBe(40);
    expect(Object.values(counts())).toEqual(Array(40).fill(1));
    expect(seen.map((u) => u.split('u=')[1])).not.toEqual(rows(40).map((r) => r.user));
  });

  it('a row for each user: the user keeps it for the whole test', async () => {
    await runLoadTest({ target: target(2), feed: { per: 'user' }, virtualUsers: 3, durationSec: 20, iterationsPerUser: 4 });
    // users 0 and 2 have the first row, user 1 the second
    expect(counts()).toEqual({ u0: 8, u1: 4 });
  });

  it('arrivals take rows too, and end when the data does', async () => {
    const snap = await runLoadTest({ target: target(12), feed: { atEnd: 'stop' }, virtualUsers: 1, durationSec: 1, model: 'arrivals', maxUsers: 10, stages: [{ durationSec: 20, target: 40, mode: 'step' }] });
    expect(snap.requests).toBe(12);
    expect(Object.values(counts())).toEqual(Array(12).fill(1));
    expect(snap.stopped).toEqual({ reason: 'data' });
  });

  it('parts of one test share the rows out: each row once across them', async () => {
    for (const index of [0, 1, 2]) await runLoadTest({ target: target(20), feed: { atEnd: 'stop' }, virtualUsers: 3, durationSec: 20 }, { shard: { index, count: 3 } });
    expect(Object.keys(counts()).length).toBe(20);
    expect(seen.length).toBe(20);
  });

  it('a collection: every request of an iteration has the same row', async () => {
    const collection: Collection = {
      schemaVersion: '1.0',
      id: 'c',
      name: 'Shop',
      version: 0,
      variables: [],
      updatedAt: '',
      items: [
        { kind: 'http', id: 'a', name: 'Cart', request: { method: 'GET', url: '{{base}}/cart?u={{user}}' } },
        { kind: 'http', id: 'b', name: 'Pay', request: { method: 'POST', url: '{{base}}/pay?u={{user}}', body: { type: 'json', content: '{"who":"{{user}}"}' } } },
      ],
    } as Collection;
    const { target: t } = await collectionLoadTarget({ collection, services: fakeServices({ vars: { base }, timeoutMs: 5000 }), rows: rows(3) });
    expect(t.requests[1]!.variants!.map((v) => (v.body as { content: string }).content)).toEqual(['{"who":"u0"}', '{"who":"u1"}', '{"who":"u2"}']);
    const cfg: LoadTestConfig = { target: t, feed: { atEnd: 'stop' }, virtualUsers: 1, durationSec: 20 };
    expect(feedRowCount(cfg)).toBe(3);
    const snap = await runLoadTest(cfg);
    expect(seen).toEqual(['/cart?u=u0', '/pay?u=u0', '/cart?u=u1', '/pay?u=u1', '/cart?u=u2', '/pay?u=u2']);
    expect(snap.iterations).toBe(3);
    expect(snap.perRequest!.map((p) => [p.name, p.requests])).toEqual([['Cart', 3], ['Pay', 3]]);
  });

  it('a flow gets the row as the variables of its run', async () => {
    const got: unknown[] = [];
    const flow: FlowLoadScenario = { steps: ['one'], urls: [], iterate: async (_vu, _signal, row) => (got.push(row), { ok: true, ms: 1, steps: [{ ok: true, ms: 1 }] }) } as unknown as FlowLoadScenario;
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'f.yaml' }, feed: { atEnd: 'stop', rows: rows(4) }, virtualUsers: 2, durationSec: 20 }, { flow });
    expect(got.map((g) => (g as { user: string }).user)).toEqual(['u0', 'u1', 'u2', 'u3']);
    expect(got[2]).toMatchObject({ user: 'u2', $row: { user: 'u2' }, $index: 2 });
    expect(snap.stopped).toEqual({ reason: 'data' });
  });

  it('a flow knows its user and which of its runs this is', async () => {
    const got: Array<Record<string, unknown>> = [];
    const flow = { steps: ['one'], urls: [], iterate: async (_vu: number, _signal: AbortSignal, row: Record<string, unknown>) => (got.push(row), { ok: true, ms: 1, steps: [{ name: 'one', status: 'passed', ms: 1 }] }) } as unknown as FlowLoadScenario;
    await runLoadTest({ target: { kind: 'flow', file: 'f.yaml' }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 3 }, { flow });
    expect(got.map((g) => `${g.$user}:${g.$iteration}`).sort()).toEqual(['1:1', '1:2', '1:3', '2:1', '2:2', '2:3']);
  });

  it('a row that names another host passes the same safeguards; a feed with no rows is refused', async () => {
    const t = target(2) as Extract<LoadTestConfig['target'], { kind: 'http' }>;
    t.variants![1] = { method: 'GET', url: 'https://example.com/hi' };
    await expect(runLoadTest({ target: t, feed: {}, virtualUsers: 1, durationSec: 1 })).rejects.toThrow(/requires explicit opt-in/);
    await expect(runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: base } }, feed: {}, virtualUsers: 1, durationSec: 1 })).rejects.toThrow(/no rows/);
    expect(seen).toEqual([]);
  });

  const d = findLoadWorkerFile() ? it : it.skip;
  d('several worker threads: each row once in all, and the data ending is said', async () => {
    const snap = await runLoad({ target: target(60), feed: { atEnd: 'stop' }, virtualUsers: 6, durationSec: 20 }, {}, { workers: 3 });
    expect(snap.generators).toBe(3);
    expect(snap.requests).toBe(60);
    expect(Object.keys(counts()).length).toBe(60);
    expect(snap.stopped).toEqual({ reason: 'data' });
  });
});

describe('the choices and the rows of a feed', () => {
  it('checked choices; a mistake says what they are', () => {
    expect(loadFeed({})).toEqual({});
    expect(loadFeed({ per: 'user', order: 'random' })).toEqual({ per: 'user', order: 'random' });
    expect(loadFeed({ atEnd: 'stop' })).toEqual({ atEnd: 'stop' });
    expect(() => loadFeed({ per: 'thread' })).toThrow(/iteration or user, not "thread"/);
    expect(() => loadFeed({ per: 'user', atEnd: 'stop' })).toThrow(/needs a row for each iteration/);
  });

  it('rows of a file, up to a number; an empty file is said', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-feed-'));
    try {
      writeFileSync(join(dir, 'users.csv'), 'user,pin\nann,1\nbob,2\ncy,3\n');
      writeFileSync(join(dir, 'none.csv'), 'user,pin\n');
      expect(await readFeedRows({ path: join(dir, 'users.csv') })).toEqual({ rows: [{ user: 'ann', pin: 1 }, { user: 'bob', pin: 2 }, { user: 'cy', pin: 3 }], truncated: false });
      expect((await readFeedRows({ path: join(dir, 'users.csv') }, 2)).truncated).toBe(true);
      await expect(readFeedRows({ path: join(dir, 'none.csv') })).rejects.toThrow(/no rows/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
