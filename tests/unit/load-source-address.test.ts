import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createTcp, type Server as TcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeServices } from '../helpers.js';
import { checkSourceAddresses, currentSourceAddress, parseSourceAddresses, runLoadTest, withSourceAddress } from '../../packages/core/src/index.js';

// Every 127.x.x.x is this computer (Windows and Linux): two "clients" without touching the network settings.
const A = '127.0.0.1';
const B = '127.0.0.2';
// macOS has 127.0.0.1 alone on its loopback (127.0.0.2 needs an alias made by an administrator), so nothing can send from B there
const noSecondLoopback = process.platform === 'darwin';
let server: Server;
let tcp: TcpServer;
let base: string;
let tcpPort: number;
let dir: string;
const seen: Record<string, number> = {};
const seenTcp: Record<string, number> = {};
const seenPath: Record<string, Set<string>> = {};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tp-src-'));
  server = createServer((req, res) => {
    const from = req.socket.remoteAddress ?? '';
    seen[from] = (seen[from] ?? 0) + 1;
    (seenPath[req.url ?? ''] ??= new Set()).add(from);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((ok) => server.listen(0, '0.0.0.0', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tcp = createTcp((s) => {
    seenTcp[s.remoteAddress ?? ''] = (seenTcp[s.remoteAddress ?? ''] ?? 0) + 1;
    s.on('error', () => undefined);
    s.end('hi\n');
  });
  await new Promise<void>((ok) => tcp.listen(0, '0.0.0.0', ok));
  tcpPort = (tcp.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  await new Promise((ok) => tcp.close(ok));
  rmSync(dir, { recursive: true, force: true });
});
const reset = () => {
  for (const o of [seen, seenTcp, seenPath]) for (const k of Object.keys(o)) delete (o as Record<string, unknown>)[k];
};

describe('source addresses', () => {
  it('reads a list and refuses what is not this computer', () => {
    expect(parseSourceAddresses('10.0.0.5, 10.0.0.6  10.0.0.5;10.0.0.7')).toEqual(['10.0.0.5', '10.0.0.6', '10.0.0.7']);
    expect(parseSourceAddresses(['10.0.0.5,10.0.0.6', '10.0.0.7'])).toEqual(['10.0.0.5', '10.0.0.6', '10.0.0.7']);
    expect(checkSourceAddresses('10.0.0.5 127.0.0.9', ['10.0.0.5', '127.0.0.1'])).toEqual(['10.0.0.5', '127.0.0.9']);
    expect(() => checkSourceAddresses('10.9.9.9', ['10.0.0.5'])).toThrow(/not an address of this computer/);
    expect(() => checkSourceAddresses('my-host', ['10.0.0.5'])).toThrow(/IP address/);
    expect(() => checkSourceAddresses(Array.from({ length: 33 }, (_, i) => `127.0.1.${i}`))).toThrow(/at most 32/);
    try {
      checkSourceAddresses('10.9.9.9', ['10.0.0.5', '127.0.0.1']);
    } catch (e) {
      expect((e as { suggestions: string[] }).suggestions.join(' ')).toContain('10.0.0.5');
    }
  });

  it('travels with the async calls', async () => {
    expect(currentSourceAddress()).toBeUndefined();
    const got = await withSourceAddress(B, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return currentSourceAddress();
    });
    expect(got).toBe(B);
    expect(withSourceAddress(undefined, () => currentSourceAddress())).toBeUndefined();
  });

  it.skipIf(noSecondLoopback)('one request: the users send from the addresses in turn (the fast way too)', async () => {
    reset();
    const snap = await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/one` } }, virtualUsers: 4, durationSec: 30, iterationsPerUser: 5, sourceAddresses: [A, B] });
    expect(snap.errors).toBe(0);
    expect(snap.requests).toBe(20);
    expect(seen).toEqual({ [A]: 10, [B]: 10 });
  });

  it('without addresses nothing changes', async () => {
    reset();
    await runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/plain` } }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 2 });
    expect(Object.keys(seen)).toEqual([A]);
  });

  it.skipIf(noSecondLoopback)('a sequence, and a request that cannot go the fast way', async () => {
    reset();
    const requests = [
      { name: 'a', request: { method: 'GET', url: `${base}/a` } },
      { name: 'b', request: { method: 'POST', url: `${base}/b`, body: { type: 'json' as const, content: '{"n":1}' }, settings: { followRedirects: false, retries: 1 } } },
    ];
    const snap = await runLoadTest({ target: { kind: 'sequence', requests }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 3, sourceAddresses: [A, B] });
    expect(snap.errors).toBe(0);
    expect(seen).toEqual({ [A]: 6, [B]: 6 });
    expect([...seenPath['/a']!].sort()).toEqual([A, B]);
    expect([...seenPath['/b']!].sort()).toEqual([A, B]);
  });

  it.skipIf(noSecondLoopback)('a flow: its HTTP and TCP steps leave from the user’s address', async () => {
    reset();
    writeFileSync(join(dir, 'flow.yaml'), `tests:\n  - name: get\n    type: http\n    method: GET\n    url: ${base}/flow\n  - name: socket\n    type: tcp\n    address: 127.0.0.1:${tcpPort}\n    assertions: [{ type: contains, expected: hi }]\n`);
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'flow.yaml' }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 2, sourceAddresses: [A, B] }, { services: fakeServices({ timeoutMs: 5000 }), testsDir: dir });
    expect(snap.errors).toBe(0);
    expect(seen).toEqual({ [A]: 2, [B]: 2 });
    expect(seenTcp).toEqual({ [A]: 2, [B]: 2 });
  });

  it('an address that is not this computer’s stops the test before it starts', async () => {
    await expect(runLoadTest({ target: { kind: 'http', request: { method: 'GET', url: `${base}/x` } }, virtualUsers: 1, durationSec: 1, sourceAddresses: ['203.0.113.77'] })).rejects.toThrow(/not an address of this computer/);
  });
});
