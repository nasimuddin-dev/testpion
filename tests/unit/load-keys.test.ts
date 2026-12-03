import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateThresholds, lintTestFile, normalizeTest, runLoadTest, runTests, type TestCase } from '../../packages/core/src/index.js';
import { iterationSteps, loadOf, newUserLoadState, stepLocks, transactionsOf } from '../../packages/core/src/runner/load-keys.js';

describe('a step\'s load: key', () => {
  it('is read and checked; a mistake says what the key takes', () => {
    expect(loadOf({})).toBeUndefined();
    expect(loadOf({ load: { once: true } })).toEqual({ once: true });
    expect(loadOf({ load: { share: '30%' } })).toEqual({ share: 30 });
    expect(loadOf({ load: { oneOf: 'browse', weight: 3, transaction: 'Browse', lock: 'db' } })).toEqual({ oneOf: 'browse', weight: 3, transaction: 'Browse', lock: 'db' });
    expect(loadOf({ load: { inTurn: 'pages' } })).toEqual({ inTurn: 'pages' });
    expect(loadOf({ load: 'once' })).toMatch(/load: is a map/);
    expect(loadOf({ load: { sometimes: true } })).toMatch(/not sometimes/);
    expect(loadOf({ load: { share: 130 } })).toMatch(/per cent of the runs/);
    expect(loadOf({ load: { weight: 2 } })).toMatch(/goes with load.oneOf/);
    expect(loadOf({ load: { oneOf: 'a', inTurn: 'a' } })).toMatch(/not both/);
    expect(loadOf({ load: { once: true, share: 10 } })).toMatch(/first run only/);
  });

  it('the loader keeps it on the step and refuses a wrong one with the step named', () => {
    expect(normalizeTest({ name: 'Log in', url: 'http://x/login', load: { once: true } }).load).toEqual({ once: true });
    expect(() => normalizeTest({ name: 'Log in', url: 'http://x/login', load: { share: 'often' } }, 'shop.yaml')).toThrow(/per cent of the runs.*in shop.yaml \(Log in\)/);
  });
});

const step = (name: string, load?: TestCase['load'], dependsOn?: string[]): TestCase => ({ id: name, name, type: 'http', request: { method: 'GET', url: 'http://x' }, ...(load ? { load } : {}), ...(dependsOn ? { dependsOn } : {}) }) as TestCase;
const names = (t: TestCase[]) => t.map((x) => x.name).join(' ');

describe('the steps of one run of a user', () => {
  it('the same list when no step has a choice', () => {
    const tests = [step('a'), step('b', { transaction: 'T', lock: 'l' })];
    expect(iterationSteps(tests, newUserLoadState())).toBe(tests);
  });

  it('once: in every run until it has passed, then left out, and nobody waits for it', () => {
    const tests = [step('login', { once: true }), step('cart', undefined, ['login']), step('pay', undefined, ['cart'])];
    const state = newUserLoadState();
    expect(names(iterationSteps(tests, state))).toBe('login cart pay');
    state.onceDone = true;
    const later = iterationSteps(tests, state);
    expect(names(later)).toBe('cart pay');
    expect(later[0]!.dependsOn).toEqual([]);
    expect(later[1]!.dependsOn).toEqual(['cart']);
  });

  it('share: in that part of the runs, with the steps that wait for it', () => {
    const tests = [step('home'), step('search', { share: 30 }), step('open result', undefined, ['search']), step('leave')];
    expect(names(iterationSteps(tests, newUserLoadState(), () => 0.29))).toBe('home search open result leave');
    expect(names(iterationSteps(tests, newUserLoadState(), () => 0.31))).toBe('home leave');
    let s = 7;
    const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
    let with_ = 0;
    for (let i = 0; i < 4000; i++) if (iterationSteps(tests, newUserLoadState(), random).length === 4) with_++;
    expect(with_ / 4000).toBeGreaterThan(0.27);
    expect(with_ / 4000).toBeLessThan(0.33);
  });

  it('oneOf: one of the group a run, by weight; inTurn: one a run, in turn, per user', () => {
    const tests = [step('a', { oneOf: 'g', weight: 3 }), step('b', { oneOf: 'g' }), step('x', { inTurn: 'p' }), step('y', { inTurn: 'p' }), step('z', { inTurn: 'p' }), step('after a', undefined, ['a'])];
    const state = newUserLoadState();
    expect(names(iterationSteps(tests, state, () => 0.7))).toBe('a x after a');
    expect(names(iterationSteps(tests, state, () => 0.8))).toBe('b y');
    expect(names(iterationSteps(tests, state, () => 0))).toBe('a z after a');
    expect(names(iterationSteps(tests, state, () => 0))).toBe('a x after a');
    // another user starts its own turn
    expect(names(iterationSteps(tests, newUserLoadState(), () => 0.99))).toBe('b x');
  });

  it('transactions: each name with its steps', () => {
    expect(transactionsOf([step('a', { transaction: 'Checkout' }), step('b'), step('c', { transaction: 'Checkout' }), step('d', { transaction: 'Leave' })])).toEqual([
      { name: 'Checkout', steps: ['a', 'c'] },
      { name: 'Leave', steps: ['d'] },
    ]);
  });

  it('a lock lets one through at a time, in the order they came; a stopped wait throws and passes the turn on', async () => {
    const lock = stepLocks();
    const order: string[] = [];
    const go = async (who: string, ms: number) => {
      const release = await lock('pay');
      order.push(`${who} in`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${who} out`);
      release();
    };
    await Promise.all([go('a', 20), go('b', 1), go('c', 1)]);
    expect(order).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
    const first = await lock('x');
    const ctrl = new AbortController();
    const stopped = lock('x', ctrl.signal);
    const third = lock('x');
    ctrl.abort(new Error('stop'));
    first();
    await expect(stopped).rejects.toThrow('stop');
    (await third)();
  });
});

describe('a flow with load: keys', () => {
  let server: Server;
  let base: string;
  let seen: string[] = [];
  let inPay = 0;
  let mostInPay = 0;
  let dir: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization ?? '-'}`);
      const json = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.url === '/login') return json({ token: `tok-${seen.filter((s) => s.startsWith('/login')).length}` });
      if (req.url === '/pay') {
        mostInPay = Math.max(mostInPay, ++inPay);
        return void setTimeout(() => (inPay--, json({ ok: true })), 15);
      }
      json({ ok: true });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'tp-loadkeys-'));
    writeFileSync(
      join(dir, 'shop.yaml'),
      `tests:
  - name: Log in
    url: "{{base}}/login"
    extract: { token: $.token }
    load: { once: true }
  - name: Cart
    url: "{{base}}/cart"
    headers: { Authorization: "Bearer {{token}}" }
    dependsOn: [shop:log-in]
    load: { transaction: Checkout }
  - name: Pay
    url: "{{base}}/pay"
    headers: { Authorization: "Bearer {{token}}" }
    dependsOn: [shop:cart]
    load: { transaction: Checkout, lock: payment }
  - name: Offers
    url: "{{base}}/offers"
    load: { inTurn: extra }
  - name: News
    url: "{{base}}/news"
    load: { inTurn: extra }
`,
    );
  });
  afterAll(async () => {
    await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => void ((seen = []), (mostInPay = 0)));

  it('under load: one login per user whose token stays, a transaction row, one user at a time through the lock, steps in turn', async () => {
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'shop.yaml' }, virtualUsers: 3, durationSec: 30, iterationsPerUser: 4 }, { services: fakeServices({ vars: { base }, timeoutMs: 5000 }), testsDir: dir });
    expect(snap.errors).toBe(0);
    const count = (path: string) => seen.filter((s) => s.startsWith(path + ' ')).length;
    expect(count('/login')).toBe(3);
    expect(count('/cart')).toBe(12);
    // every later run of a user sends the token its own login gave
    const tokens = new Set(seen.filter((s) => s.startsWith('/cart ')).map((s) => s.split(' ').slice(1).join(' ')));
    expect([...tokens].sort()).toEqual(['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
    expect(mostInPay).toBe(1);
    expect([count('/offers'), count('/news')]).toEqual([6, 6]);
    const rows = Object.fromEntries(snap.perRequest!.map((p) => [p.name, p]));
    expect(rows['Log in']!.requests).toBe(3);
    expect(rows.Checkout).toMatchObject({ requests: 12, errors: 0, transaction: true });
    expect(rows.Checkout!.latency.p50).toBeGreaterThanOrEqual(rows.Pay!.latency.p50);
    expect(snap.iteration!.count).toBe(12);
    // a rule can name the transaction
    expect(evaluateThresholds(['p95[Checkout]<5000'], snap)[0]).toMatchObject({ passed: true });
  });

  it('an ordinary run of the flow runs every step, and the lint takes the key and names a wrong one', async () => {
    const { loadTestsFromFile } = await import('../../packages/core/src/index.js');
    const tests: TestCase[] = [];
    for await (const t of loadTestsFromFile(join(dir, 'shop.yaml'))) tests.push(t);
    const summary = await runTests({ name: 'shop', tests, services: fakeServices({ vars: { base }, timeoutMs: 5000 }), traceMode: 'none' });
    expect(summary.passed).toBe(5);
    expect(lintTestFile(`tests:\n  - name: A\n    url: http://x\n    load: { once: true }\n`).filter((p) => p.severity === 'error')).toEqual([]);
    expect(lintTestFile(`tests:\n  - name: A\n    url: http://x\n    load: { share: lots }\n`).map((p) => p.message).join('\n')).toMatch(/per cent of the runs/);
  });
});
