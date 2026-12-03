import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { collectionScriptScenario, runLoadTest, type Collection } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let seen: string[] = [];
let logins = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/login') return json(200, { token: `tok-${++logins}` });
    if (req.url === '/broken') return json(500, { error: 'boom' });
    json(200, { total: 3 });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
beforeEach(() => void ((seen = []), (logins = 0)));

const collection = (extra: Collection['items'] = []): Collection =>
  ({
    schemaVersion: '1.0',
    id: 'shop',
    name: 'Shop',
    version: 0,
    variables: [],
    updatedAt: '',
    items: [
      {
        kind: 'http',
        id: 'login',
        name: 'Log in',
        request: { method: 'POST', url: `${base}/login` },
        // logs in once: the user's later passes keep the token
        preRequestScript: "if (tp.variables.get('token')) tp.execution.skipRequest();",
        testScript: "tp.variables.set('token', tp.response.json().token);",
      },
      {
        kind: 'http',
        id: 'cart',
        name: 'Cart',
        request: { method: 'GET', url: `${base}/cart`, headers: [{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }] },
        testScript: "tp.test('three items', () => tp.expect(tp.response.json().total).to.equal(3));",
      },
      ...extra,
    ],
  }) as Collection;

describe('a collection with its scripts under load', () => {
  it('the scenario: the requests as steps, the hosts for the safeguards', () => {
    const s = collectionScriptScenario({ collection: collection(), services: fakeServices({ timeoutMs: 5000 }) });
    expect(s).toMatchObject({ steps: ['Log in', 'Cart'], scripts: true, urls: [`${base}/login`, `${base}/cart`] });
    expect(() => collectionScriptScenario({ collection: { ...collection(), items: [] }, services: fakeServices() })).toThrow(/no requests/);
  });

  it('every user runs the scripts: its own token from its own login, kept for its later passes; the results say what the scripts cost', async () => {
    const services = fakeServices({ timeoutMs: 5000 });
    const flow = collectionScriptScenario({ collection: collection(), services });
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'collection:Shop', name: 'Shop' }, virtualUsers: 3, durationSec: 30, iterationsPerUser: 3 }, { services, flow });
    expect(snap.errors).toBe(0);
    // three users: three logins, nine carts, each cart with a token a login gave
    expect(seen.filter((s) => s.startsWith('POST /login'))).toHaveLength(3);
    const carts = seen.filter((s) => s.startsWith('GET /cart'));
    expect(carts).toHaveLength(9);
    expect(new Set(carts.map((s) => s.split(' ').slice(2).join(' ')))).toEqual(new Set(['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']));
    expect(snap.iteration).toMatchObject({ count: 9, failed: 0 });
    expect(snap.perRequest!.map((p) => [p.name, p.requests])).toEqual([['Log in', 3], ['Cart', 9]]);
    // what the scripts and checks took, a request, and their share of the users' time
    expect(snap.scripts!.ms.count).toBe(12);
    expect(snap.scripts!.ms.max).toBeGreaterThanOrEqual(0);
    expect(snap.scripts!.share).toBeGreaterThanOrEqual(0);
    expect(snap.scripts!.share).toBeLessThanOrEqual(1);
    // the workspace's own variables are not written by the users
    expect(services.vars.get('token')).toBeUndefined();
  });

  it('a failing check or status is an error with its cause, by request', async () => {
    const col = collection([{ kind: 'http', id: 'broken', name: 'Broken', request: { method: 'GET', url: `${base}/broken` }, testScript: "tp.test('is fine', () => tp.expect(tp.response.code).to.equal(200));" } as never]);
    const services = fakeServices({ timeoutMs: 5000 });
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'collection:Shop' }, virtualUsers: 1, durationSec: 30, iterationsPerUser: 2 }, { services, flow: collectionScriptScenario({ collection: col, services }) });
    expect(snap.errors).toBe(2);
    expect(snap.iteration).toMatchObject({ count: 2, failed: 2 });
    expect(snap.errorCauses![0]).toMatchObject({ step: 'Broken', count: 2 });
    expect(snap.perRequest!.find((p) => p.name === 'Broken')).toMatchObject({ requests: 2, errors: 2 });
  });

  it('a test without scripts has no script cost', async () => {
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/cart` } }, virtualUsers: 1, durationSec: 30, iterationsPerUser: 2 });
    expect(snap.scripts).toBeUndefined();
  });
});
