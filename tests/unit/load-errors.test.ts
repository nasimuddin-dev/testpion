import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countLoadError, findLoadWorkerFile, loadErrorCauses, runLoad, runLoadTest } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let dir: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/down') return res.writeHead(503).end('down');
    if (req.url === '/gone') return res.writeHead(404).end('gone');
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"total":3}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-loaderrors-'));
  writeFileSync(join(dir, 'cart.yaml'), `tests:\n  - name: Cart\n    url: "${base}/cart"\n    assertions: [{ type: equals, path: $.total, expected: 5 }]\n  - name: Gone\n    url: "${base}/gone"\n    assertions: [{ type: status, expected: 200 }]\n`);
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});

describe('errors by cause', () => {
  it('one request: the statuses that failed, most frequent first; none when nothing failed', async () => {
    const bad = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 3 });
    expect(bad.errorCauses).toEqual([{ cause: 'HTTP 503', count: 6 }]);
    const ok = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/ok` } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2 });
    expect(ok.errorCauses).toBeUndefined();
  });

  it('a collection: the cause with the request it came from', async () => {
    const snap = await runLoadTest({
      target: { kind: 'sequence', requests: [{ name: 'Ok', request: { method: 'GET', url: `${base}/ok` } }, { name: 'Down', request: { method: 'GET', url: `${base}/down` } }, { name: 'Gone', request: { method: 'GET', url: `${base}/gone` } }] },
      virtualUsers: 1,
      durationSec: 20,
      iterationsPerUser: 4,
    });
    // (as often as each other: by the cause's text)
    expect(snap.errorCauses).toEqual([
      { step: 'Gone', cause: 'HTTP 404', count: 4 },
      { step: 'Down', cause: 'HTTP 503', count: 4 },
    ]);
  });

  it('a server that is not there: the network error is the cause', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: 'http://127.0.0.1:1/' } }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2 });
    expect(snap.errorCauses).toHaveLength(1);
    expect(snap.errorCauses![0]).toMatchObject({ count: 2, cause: expect.stringMatching(/^NetworkError: /) });
  });

  it('a flow: the failing check of a step is the cause', async () => {
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'cart.yaml' }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 3 }, { services: fakeServices({ timeoutMs: 5000 }), testsDir: dir });
    const by = Object.fromEntries(snap.errorCauses!.map((e) => [e.step, e]));
    expect(by.Cart).toMatchObject({ count: 3, cause: expect.stringMatching(/5/) });
    expect(by.Gone).toMatchObject({ count: 3, cause: expect.stringMatching(/404/) });
    expect(snap.errorCauses).toHaveLength(2);
  });

  it('at most 100 causes are kept apart (a message with an id in it does not grow without end); long ones are cut', () => {
    const causes: Record<string, number> = {};
    for (let i = 0; i < 500; i++) countLoadError(causes, `order ${i} not found`, 'Pay');
    countLoadError(causes, 'order 3 not found', 'Pay');
    countLoadError(causes, `a\n  long ${'x'.repeat(500)}`);
    expect(Object.keys(causes)).toHaveLength(101);
    const rows = loadErrorCauses(causes);
    expect(rows).toHaveLength(50);
    expect(rows[0]).toEqual({ cause: 'other errors', count: 401 });
    expect(rows[1]).toEqual({ step: 'Pay', cause: 'order 3 not found', count: 2 });
    expect(loadErrorCauses(causes, 200).every((r) => r.cause.length <= 200)).toBe(true);
  });

  const d = findLoadWorkerFile() ? it : it.skip;
  d('several worker threads: the causes add up', async () => {
    const snap = await runLoad({ target: { kind: 'http', request: { method: 'GET', url: `${base}/down` } }, virtualUsers: 4, durationSec: 20, iterationsPerUser: 5 }, {}, { workers: 2 });
    expect(snap.generators).toBe(2);
    expect(snap.errorCauses).toEqual([{ cause: 'HTTP 503', count: 20 }]);
  });
});
