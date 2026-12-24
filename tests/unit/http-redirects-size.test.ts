import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeHttp, type HttpRequestSpec } from '../../packages/core/src/index.js';
import { fastHttpRefusal } from '../../packages/core/src/protocols/http/fast-send.js';
import { executeHttpGuarded } from '../../packages/core/src/runner/redirect-guard.js';
import { tempDir } from '../helpers.js';

/** The hops a request was redirected over, and the largest response a request accepts. */
const tmp = tempDir('tp-redirects-');
let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/login') return void res.writeHead(302, { location: '/middle?token=s3cr3t-value' }).end();
    if (req.url?.startsWith('/middle')) return void res.writeHead(307, { location: '/end' }).end();
    if (req.url === '/big') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(300_000));
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  tmp.cleanup();
});
const get = (path: string, settings: HttpRequestSpec['settings'] = {}, method = 'GET'): HttpRequestSpec => ({ method, url: base + path, settings });

describe('the redirects of a response', () => {
  it('lists each hop with its status, method and addresses; none when nothing redirected', async () => {
    const { response } = await executeHttp(get('/login', {}, 'POST'), {});
    expect(response.redirects).toMatchObject([
      { status: 302, method: 'POST', url: `${base}/login`, location: expect.stringContaining('/middle') },
      { status: 307, method: 'GET', url: expect.stringContaining('/middle'), location: `${base}/end` },
    ]);
    expect((await executeHttp(get('/end'), {})).response.redirects).toBeUndefined();
    expect((await executeHttp(get('/login', { followRedirects: false }), {})).response.redirects).toBeUndefined();
  });

  it('is the same list when a run follows the hops itself (the local-hosts guard)', async () => {
    const { response } = await executeHttpGuarded(get('/login'), {}, (h) => h === '127.0.0.1');
    expect(response.redirected).toBe(true);
    expect(response.redirects!.map((r) => r.status)).toEqual([302, 307]);
  });
});

describe('the maximum response size', () => {
  it('stops a longer download, says so, and leaves no half file', async () => {
    const payloadDir = join(tmp.dir, 'payloads');
    await expect(executeHttp(get('/big', { maxResponseBytes: 100_000, maxPreviewBytes: 1000 }), { payloadDir })).rejects.toThrow(/larger than the 100,000 bytes/);
    expect(existsSync(payloadDir) ? readdirSync(payloadDir) : []).toEqual([]);
    // also when the body is thrown away (a load test)
    await expect(executeHttp(get('/big', { maxResponseBytes: 100_000 }), { discardBody: true })).rejects.toThrow(/larger than/);
    expect((await executeHttp(get('/big', { maxResponseBytes: 300_000 }), {})).response.size).toBe(300_000);
    expect((await executeHttp(get('/big', { maxResponseBytes: 0 }), {})).response.size).toBe(300_000);
  });

  it('a load test does not take the fast way past it', () => {
    expect(fastHttpRefusal(get('/big', { maxResponseBytes: 10 }))).toMatch(/size/);
  });
});
