import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { WorkspaceStore } from '../../packages/core/src/index.js';

const root = mkdtempSync(join(tmpdir(), 'tp-cli-page-'));
let site: Server;
let base = '';
beforeAll(async () => {
  WorkspaceStore.create(join(root, 'ws'), 'Page').close();
  site = createServer((req, res) => {
    if (req.url === '/docs') return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><div id="swagger-ui"></div><script>SwaggerUIBundle({ urls: [{ name: 'Pets', url: '/pets.json' }, { name: 'Payments', url: '/payments.json' }] })</script>`);
    if (req.url === '/pets.json') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"openapi":"3.0.0","info":{"title":"Pets","version":"1"},"paths":{"/pets":{"get":{"responses":{"200":{"description":"ok"}}}}}}');
    res.writeHead(401).end();
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => site.close(r));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
const cli = (...args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ['packages/cli/dist/index.js', 'import', `${base}/docs`, '-w', join(root, 'ws'), ...args], { env: { ...process.env, TESTPION_HOME: join(root, 'home') } }, (e, out, err) => (e ? reject(new Error(err || out)) : resolve(out))),
  );

it('says which definitions of a documentation page were not imported, also when one was', async () => {
  const r = JSON.parse(await cli('--json')).data;
  expect(r).toMatchObject({ collection: 'Pets', skipped: [{ path: 'Payments', why: expect.stringMatching(/401/) }] });
  expect(await cli()).toMatch(/not imported: Payments: .*401/);
});
