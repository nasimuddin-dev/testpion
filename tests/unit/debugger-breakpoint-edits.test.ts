/** A breakpoint hands back only what was changed in the dialog; a body that was not touched reaches the program byte for byte. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { breakpointEdits, heldBodyIsPart } from '../../apps/desktop/src/components/debugger/breakpoint-edits';
import { startDebuggerProxy, type BreakpointEdits, type DebuggerExchange, type DebuggerProxy, type DebuggerRule } from '../../packages/core/src/index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 254, 1]);
const LONG = 'x'.repeat(5000);

describe('what the breakpoint dialog sends', () => {
  const at = { method: 'GET', url: 'http://a.test/', status: '200', headers: 'content-type: image/png', body: '' };
  it('only the fields that changed, and nothing when none did', () => {
    expect(breakpointEdits('response', at, at)).toBeUndefined();
    expect(breakpointEdits('response', at, { ...at, status: '503' })).toEqual({ status: 503 });
    expect(breakpointEdits('request', at, { ...at, url: 'http://b.test/', headers: 'X-A: 1' })).toEqual({ url: 'http://b.test/', headers: { 'x-a': '1' } });
    expect(breakpointEdits('response', { ...at, body: 'a' }, { ...at, body: '' })).toEqual({ body: '' });
    const held = (exchange: object, phase: 'request' | 'response' = 'response') => heldBodyIsPart({ id: 'b', phase, since: '', exchange } as never);
    expect(held({ responseBodyBytes: 12 })).toBe(true);
    expect(held({ responseBodyBytes: 2, responseBody: '{}' })).toBe(false);
    expect(held({ responseBodyBytes: 0 })).toBe(false);
    expect(held({ responseBody: 'x', responseBodyBytes: 9, responseBodyTruncated: true })).toBe(true);
    expect(held({ requestBodyBytes: 9 }, 'request')).toBe(true);
  });
});

describe('through the proxy', () => {
  let server: Server;
  let proxy: DebuggerProxy;
  let edits: BreakpointEdits | undefined;
  let seen: DebuggerExchange | undefined;
  beforeAll(async () => {
    server = createServer((req, res) => (req.url === '/image' ? res.writeHead(200, { 'content-type': 'image/png' }).end(PNG) : res.writeHead(200, { 'content-type': 'text/plain' }).end(LONG)));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const rule = { id: 'r', name: 'hold', enabled: true, kind: 'breakpoint', match: {}, breakpoint: 'response' } as DebuggerRule;
    proxy = await startDebuggerProxy({ port: 0, maxBodyBytes: 1000, rules: () => [rule], onBreakpoint: async (e) => ((seen = structuredClone(e)), edits) });
  });
  afterAll(async () => {
    await proxy.close();
    await new Promise((r) => server.close(r));
  });
  const get = (path: string) =>
    new Promise<{ status?: number; body: Buffer }>((resolve, reject) => {
      const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
      request({ host: '127.0.0.1', port: proxy.port, path: target, headers: { host: new URL(target).host } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      })
        .on('error', reject)
        .end();
    });

  it('an image keeps its bytes when only the status was changed', async () => {
    edits = { status: 503 };
    const r = await get('/image');
    expect(r.status).toBe(503);
    expect(r.body.equals(PNG)).toBe(true);
  });

  it('a body larger than the capture keeps is held as a part, and goes on whole', async () => {
    edits = { headers: { 'content-type': 'text/plain', 'x-edited': '1' } };
    const r = await get('/long');
    expect(seen?.responseBodyTruncated).toBe(true);
    expect(r.body.toString()).toBe(LONG);
  });
});
