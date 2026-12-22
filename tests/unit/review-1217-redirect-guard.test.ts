import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { collectionScriptScenario, normalizeTest, runLoadTest, runTests, type Collection, type TestResult } from '../../packages/core/src/index.js';
import { fakeServices, tempDir } from '../helpers.js';

// Review 2026-12-17: a run with a redirect guard (a load test that may only reach local hosts) follows redirects hop by hop
// and refuses one that leads to a host the guard does not allow — for the steps of a flow, the requests of a collection run
// with its scripts, the resources of a page and tp.sendRequest, which all send through the runner.
const tmp = tempDir('tp-review-redirect-');
let near: Server;
let far: Server;
let base = '';
let farPort = 0;
let farHits = 0;
const hits: string[] = [];

beforeAll(async () => {
  // "far" is this computer under another name (localhost): the guard of the runner tests allows 127.0.0.1 only
  far = createServer((_req, res) => {
    farHits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"far":true}');
  });
  await new Promise<void>((r) => far.listen(0, '127.0.0.1', r));
  farPort = (far.address() as AddressInfo).port;
  near = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    hits.push(`${req.method} ${path}`);
    if (path === '/away') return void res.writeHead(302, { location: `http://localhost:${farPort}/landed` }).end();
    // (remote.invalid never resolves: the name is reserved, and with the guard it is never looked up)
    if (path === '/remote') return void res.writeHead(302, { location: 'http://remote.invalid/landed' }).end();
    if (path === '/near') return void res.writeHead(302, { location: '/ok' }).end();
    if (path === '/created') return void res.writeHead(303, { location: '/ok' }).end();
    if (path === '/two') return void res.writeHead(307, { location: '/away' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, method: req.method }));
  });
  await new Promise<void>((r) => near.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(near.address() as AddressInfo).port}`;
});
afterAll(async () => {
  near.closeAllConnections();
  far.closeAllConnections();
  await Promise.all([new Promise((r) => near.close(r)), new Promise((r) => far.close(r))]);
  tmp.cleanup();
});

async function run(tests: Array<Record<string, unknown>>, guarded = true) {
  const results = new Map<string, TestResult>();
  const services = fakeServices({ timeoutMs: 5000, extra: guarded ? { redirectHostAllowed: (h) => h === '127.0.0.1' } : {} });
  await runTests({
    name: 'guard',
    tests: tests.map((t, i) => normalizeTest(t, undefined, i)),
    services,
    concurrency: 1,
    onEvent: (e) => void (e.type === 'test-end' && results.set(e.result.id, e.result)),
  });
  return { results, services };
}

describe('the runner with a redirect guard', () => {
  it('a redirect to a host the guard refuses fails the step, and nothing is sent there (also at the second hop)', async () => {
    farHits = 0;
    const { results } = await run([
      { id: 'away', name: 'Away', url: `${base}/away` },
      { id: 'two', name: 'Two', method: 'POST', url: `${base}/two`, body: '{}' },
    ]);
    for (const id of ['away', 'two']) {
      expect(results.get(id)!.status).not.toBe('passed');
      expect(JSON.stringify(results.get(id))).toMatch(/redirects to the remote host \\"localhost\\"/);
    }
    expect(farHits).toBe(0);
  });

  it('a redirect to an allowed host is followed as before (303 after POST becomes GET); a step that follows none still does not', async () => {
    hits.length = 0;
    const { results } = await run([
      { id: 'near', name: 'Near', url: `${base}/near`, assertions: [{ type: 'status', expected: 200 }] },
      {
        id: 'created',
        name: 'Created',
        method: 'POST',
        url: `${base}/created`,
        body: '{}',
        assertions: [{ type: 'status', expected: 200 }],
      },
      { id: 'stay', name: 'Stay', url: `${base}/away`, settings: { followRedirects: false }, assertions: [{ type: 'status', expected: 302 }] },
    ]);
    expect(Object.fromEntries([...results].map(([k, r]) => [k, r.status]))).toEqual({ near: 'passed', created: 'passed', stay: 'passed' });
    expect(hits).toEqual(['GET /near', 'GET /ok', 'POST /created', 'GET /ok', 'GET /away']);
  });

  it('a GraphQL step is guarded too', async () => {
    farHits = 0;
    const step = [{ id: 'g', name: 'G', type: 'graphql', endpoint: `${base}/away`, query: '{ a }', assertions: [{ type: 'status', expected: 200 }] }];
    const { results } = await run(step);
    expect(JSON.stringify(results.get('g'))).toMatch(/redirects to the remote host \\"localhost\\"/);
    expect(farHits).toBe(0);
    await run(step, false);
    expect(farHits).toBe(1); // the control: followed without a guard
  });

  it('without a guard the redirect is followed (the guard is what refuses it)', async () => {
    farHits = 0;
    const { results } = await run([{ id: 'away', name: 'Away', url: `${base}/away`, assertions: [{ type: 'status', expected: 200 }] }], false);
    expect(results.get('away')!.status).toBe('passed');
    expect(farHits).toBe(1);
  });

  it('tp.sendRequest of a script is guarded too', async () => {
    farHits = 0;
    const { services } = await run([
      { id: 's', name: 'S', url: `${base}/ok`, testScript: `try { await tp.sendRequest('${base}/away'); tp.variables.set('got', 'sent'); } catch (e) { tp.variables.set('got', String(e)); }` },
    ]);
    expect(String(services.vars.get('got'))).toMatch(/redirects to the remote host "localhost"/);
    expect(farHits).toBe(0);
  });
});

describe('a load test that may only reach local hosts, sending through the runner', () => {
  it('a flow: a step whose answer redirects to a remote host fails; the name is never looked up', async () => {
    writeFileSync(join(tmp.dir, 'redirect.yaml'), ['name: Redirect', 'tests:', `  - { id: a, name: A, url: "${base}/ok" }`, `  - { id: b, name: B, url: "${base}/remote" }`, ''].join('\n'));
    const s = await runLoadTest(
      { target: { kind: 'flow', file: 'redirect.yaml' }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2 },
      { services: fakeServices({ timeoutMs: 5000 }), testsDir: tmp.dir },
    );
    const row = (name: string) => s.perRequest!.find((p) => p.name === name)!;
    expect(row('A').errors).toBe(0);
    expect(row('B').requests).toBe(2);
    expect(row('B').errors).toBe(2);
    expect(JSON.stringify(s)).toMatch(/redirects to the remote host \\"remote\.invalid\\"/);
    expect(JSON.stringify(s)).not.toMatch(/ENOTFOUND|getaddrinfo/);
  });

  it('a collection run with its scripts: the same, for the request and for a tp.sendRequest of its script', async () => {
    const collection = {
      schemaVersion: '1.0',
      id: 'c',
      name: 'C',
      version: 0,
      variables: [],
      updatedAt: '',
      items: [
        { kind: 'http', id: 'r', name: 'Remote', request: { method: 'GET', url: `${base}/remote` } },
        {
          kind: 'http',
          id: 's',
          name: 'Script',
          request: { method: 'GET', url: `${base}/ok` },
          testScript: `let got = 'sent'; try { await tp.sendRequest('${base}/remote'); } catch (e) { got = String(e); } tp.test('refused', () => tp.expect(got).to.match(/redirects to the remote host/));`,
        },
      ],
    } as unknown as Collection;
    const services = fakeServices({ timeoutMs: 5000 });
    const flow = collectionScriptScenario({ collection, services });
    const s = await runLoadTest({ target: { kind: 'flow', file: 'collection:C', name: 'C' }, virtualUsers: 1, durationSec: 20, iterationsPerUser: 2 }, { services, flow });
    const row = (name: string) => s.perRequest!.find((p) => p.name === name)!;
    expect(row('Remote').errors).toBe(2);
    expect(row('Script').errors).toBe(0);
    expect(JSON.stringify(s)).toMatch(/redirects to the remote host \\"remote\.invalid\\"/);
    expect(JSON.stringify(s)).not.toMatch(/ENOTFOUND|getaddrinfo/);
  });
});
