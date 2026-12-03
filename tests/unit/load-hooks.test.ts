import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VariableScope, applyLoadHookVars, runLoadSetup, runLoadTeardown, runLoadTest } from '../../packages/core/src/index.js';

let server: Server;
let base: string;
let dir: string;
let seen: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/login') return json(200, { token: 'tok-7' });
    if (req.url === '/shops' && req.method === 'POST') return json(201, { id: 'shop-42' });
    if (req.url === '/broken') return json(500, { error: 'no' });
    json(200, { ok: true });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'tp-loadhooks-'));
  writeFileSync(
    join(dir, 'setup.yaml'),
    `tests:
  - name: Log in
    url: "{{base}}/login"
    extract: { token: $.token }
  - name: Make a shop
    method: POST
    url: "{{base}}/shops"
    headers: { Authorization: "Bearer {{token}}" }
    dependsOn: [setup:log-in]
    extract: { shopId: $.id }
`,
  );
  writeFileSync(join(dir, 'teardown.yaml'), `tests:\n  - name: Remove the shop\n    method: DELETE\n    url: "{{base}}/shops/{{shopId}}"\n    headers: { Authorization: "Bearer {{token}}" }\n`);
  writeFileSync(join(dir, 'broken.yaml'), `tests:\n  - name: Seed\n    url: "{{base}}/broken"\n    assertions: [{ type: status, expected: 200 }]\n`);
  writeFileSync(join(dir, 'visit.yaml'), `tests:\n  - name: Visit\n    url: "{{base}}/shops/{{shopId}}/visit"\n    headers: { Authorization: "Bearer {{token}}" }\n`);
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => void (seen = []));

describe('set-up and tear-down of a load test', () => {
  it('the set-up runs once and what it leaves reaches a request, a flow and the tear-down', async () => {
    const services = fakeServices({ vars: { base }, timeoutMs: 5000 });
    const { result, vars } = await runLoadSetup({ file: 'setup.yaml', testsDir: dir, services });
    expect(result).toMatchObject({ file: 'setup.yaml', passed: true, steps: 2 });
    expect(vars).toMatchObject({ token: 'tok-7', shopId: 'shop-42' });
    // a request resolved after the set-up has its values
    expect(services.vars.resolve('{{base}}/shops/{{shopId}}')).toBe(`${base}/shops/shop-42`);
    // every run of a flow under load starts from them
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'visit.yaml' }, virtualUsers: 2, durationSec: 20, iterationsPerUser: 2 }, { services, testsDir: dir });
    expect(snap.errors).toBe(0);
    expect(seen.filter((s) => s === 'GET /shops/shop-42/visit Bearer tok-7').length).toBe(4);
    expect(seen.filter((s) => s.startsWith('GET /login')).length).toBe(1);
    // the tear-down has them too
    expect(await runLoadTeardown({ file: 'teardown.yaml', testsDir: dir, services })).toMatchObject({ passed: true, steps: 1 });
    expect(seen.at(-1)).toBe('DELETE /shops/shop-42 Bearer tok-7');
  });

  it('another context gets the set-up variables (the command line runs the hooks in their own)', () => {
    const scope = new VariableScope();
    applyLoadHookVars({ token: 'tok-7' }, scope);
    applyLoadHookVars(undefined, scope);
    expect(scope.resolve('{{token}}')).toBe('tok-7');
  });

  it('a set-up that does not pass stops the test, with the step and the reason', async () => {
    const services = fakeServices({ vars: { base }, timeoutMs: 5000 });
    await expect(runLoadSetup({ file: 'broken.yaml', testsDir: dir, services })).rejects.toThrow(/The set-up flow broken.yaml did not pass at "Seed"/);
    await expect(runLoadSetup({ file: '../outside.yaml', testsDir: dir, services })).rejects.toThrow(/must be inside tests/);
  });

  it('a tear-down that fails is reported, never thrown', async () => {
    const services = fakeServices({ vars: { base }, timeoutMs: 5000 });
    expect(await runLoadTeardown({ file: 'broken.yaml', testsDir: dir, services })).toMatchObject({ passed: false, failedStep: 'Seed' });
    expect(await runLoadTeardown({ file: 'missing.yaml', testsDir: dir, services })).toMatchObject({ passed: false, steps: 0, error: expect.stringMatching(/No such test file/) });
  });
});
