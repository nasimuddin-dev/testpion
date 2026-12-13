// Connection controls: a host map (curl --resolve) in the network settings, and a request to a unix socket / named pipe.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeHttp, mappedHost, mappedLookup, NetConfig, parseHostMap, refusedAddress, setNetworkPolicy } from '../../packages/core/src/index.js';

let server: Server;
let port: number;
let pipeServer: Server;
let socketPath: string;
let dir: string;
const answer = (req: { url?: string; headers: { host?: string } }, res: { writeHead(s: number, h: object): { end(b: string): void } }, via: string) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ via, host: req.headers.host, path: req.url }));

beforeAll(async () => {
  server = createServer((req, res) => answer(req, res, 'tcp'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), 'tp-sock-'));
  socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\tp-test-${process.pid}-${Date.now()}` : join(dir, 'api.sock');
  pipeServer = createServer((req, res) => answer(req, res, 'socket'));
  await new Promise<void>((r) => pipeServer.listen(socketPath, r));
});
afterAll(async () => {
  for (const s of [server, pipeServer]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => void setNetworkPolicy({ blockPrivateNetworks: false, allowHosts: undefined, allowProcesses: true, allowLocalFiles: undefined, localFileRoots: undefined }));

describe('reading a host map', () => {
  it('name=address entries, curl’s name:port:address, comments and wildcards', () => {
    expect(parseHostMap('API.Example.com=10.0.0.5, *.shop.example = staging.internal; db.example [::1]\n# a comment\nold.example:443:192.0.2.7 # curl')).toEqual([
      { host: 'api.example.com', to: '10.0.0.5' },
      { host: '*.shop.example', to: 'staging.internal' },
      { host: 'db.example', to: '::1' },
      { host: 'old.example', to: '192.0.2.7' },
    ]);
    expect(parseHostMap(undefined)).toEqual([]);
    expect(parseHostMap(['a.example=1.1.1.1', 'a.example=2.2.2.2'])).toEqual([{ host: 'a.example', to: '2.2.2.2' }]);
  });

  it('what is not an entry is named', () => {
    for (const bad of ['api.example.com', 'http://api.example.com=10.0.0.5', '10.0.0.1=10.0.0.2', 'a.example=*.b.example', 'a b c']) expect(() => parseHostMap(bad), bad).toThrow(/is not a host address: write name=address/);
  });

  it('a name goes to its own entry, else to the longest wildcard above it', () => {
    const m = parseHostMap('api.shop.example=10.0.0.1, *.shop.example=10.0.0.2, *.eu.shop.example=10.0.0.3');
    expect(mappedHost(m, 'API.shop.example')).toBe('10.0.0.1');
    expect(mappedHost(m, 'pay.shop.example')).toBe('10.0.0.2');
    expect(mappedHost(m, 'pay.eu.shop.example')).toBe('10.0.0.3');
    expect(mappedHost(m, 'shop.example')).toBeUndefined();
    expect(mappedHost(m, 'notshop.example')).toBeUndefined();
  });

  it('the lookup answers mapped names, resolves a mapped name as usual, and leaves the rest alone', async () => {
    const asked: string[] = [];
    const next = (h: string, _o: object, cb: (e: null, a: string, f: number) => void) => (asked.push(h), cb(null, '203.0.113.9', 4));
    const lookup = mappedLookup(parseHostMap('a.example=10.0.0.5, b.example=real.example, c.example=::1'), next as never);
    const ask = (h: string, o: object = {}) => new Promise((ok) => lookup(h, o, (e, a, f) => ok([e, a, f])));
    expect(await ask('a.example')).toEqual([null, '10.0.0.5', 4]);
    expect(await ask('a.example', { all: true })).toEqual([null, [{ address: '10.0.0.5', family: 4 }], 4]);
    expect(await ask('c.example')).toEqual([null, '::1', 6]);
    expect(await ask('b.example')).toEqual([null, '203.0.113.9', 4]);
    expect(await ask('other.example')).toEqual([null, '203.0.113.9', 4]);
    expect(asked).toEqual(['real.example', 'other.example']);
    // no map: the lookup is the one that was given
    expect(mappedLookup([], next as never)).toBe(next);
  });

  it('a map cannot reach what the network policy refuses', async () => {
    expect(refusedAddress('a.example', '10.0.0.5')).toBeUndefined();
    setNetworkPolicy({ blockPrivateNetworks: true });
    expect(refusedAddress('a.example', '10.0.0.5')?.message).toMatch(/Blocked by the network policy: a\.example \(10\.0\.0\.5\)/);
    expect(refusedAddress('a.example', '93.184.216.34')).toBeUndefined();
    const lookup = mappedLookup(parseHostMap('a.example=127.0.0.1'), (() => undefined) as never, refusedAddress);
    const [err] = await new Promise<[NodeJS.ErrnoException | null]>((ok) => lookup('a.example', {}, (e) => ok([e])));
    expect(err?.code).toBe('EACCES');
  });

  it('an allowed name does not carry its permission to the address a map sends it to', () => {
    setNetworkPolicy({ blockPrivateNetworks: true, allowHosts: ['localhost', '10.0.0.9'] });
    // the administrator allowed localhost, not the cloud metadata address a user maps it to
    expect(refusedAddress('localhost', '169.254.169.254')?.message).toMatch(/Blocked by the network policy: localhost \(169\.254\.169\.254\)/);
    expect(refusedAddress('localhost', '10.0.0.5')?.code).toBe('EACCES');
    // an address that is allowed itself stays reachable, under any name
    expect(refusedAddress('a.example', '10.0.0.9')).toBeUndefined();
  });
});

describe('a request under a host map', () => {
  it('goes to the mapped address and keeps its URL and Host header', async () => {
    const net = new NetConfig();
    net.setProxy({ mode: 'off', hosts: `api.nowhere.invalid=127.0.0.1, *.wild.invalid=localhost` });
    try {
      const { response } = await net.run(() => executeHttp({ method: 'GET', url: `http://api.nowhere.invalid:${port}/orders?x=1` }, { timeoutMs: 8000 }));
      expect(response.status).toBe(200);
      expect(response.json).toEqual({ via: 'tcp', host: `api.nowhere.invalid:${port}`, path: '/orders?x=1' });
      // a name mapped to another name
      const wild = await net.run(() => executeHttp({ method: 'GET', url: `http://pay.wild.invalid:${port}/` }, { timeoutMs: 8000 }));
      expect((wild.response.json as { host: string }).host).toBe(`pay.wild.invalid:${port}`);
      // taking the entry away: the name is unknown again
      net.setProxy({ mode: 'off' });
      await expect(net.run(() => executeHttp({ method: 'GET', url: `http://api.nowhere.invalid:${port}/` }, { timeoutMs: 8000 }))).rejects.toThrow();
    } finally {
      net.dispose();
    }
  });

  it('an entry that cannot be read changes nothing', () => {
    const net = new NetConfig();
    net.setProxy({ mode: 'off', hosts: 'a.example=10.0.0.5' });
    const before = net.generation;
    expect(() => net.setProxy({ mode: 'off', hosts: 'nonsense' })).toThrow(/is not a host address/);
    expect(net.settings.hosts).toBe('a.example=10.0.0.5');
    expect(net.generation).toBe(before);
    net.dispose();
  });
});

describe('a request to a unix socket', () => {
  it('connects to the socket; the URL gives the path and the Host header', async () => {
    const { response } = await executeHttp({ method: 'GET', url: 'http://docker.local/v1.44/info', settings: { socketPath } }, { timeoutMs: 8000 });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ via: 'socket', host: 'docker.local', path: '/v1.44/info' });
  });

  it('is refused where private networks are', async () => {
    setNetworkPolicy({ blockPrivateNetworks: true, allowHosts: ['docker.local'] });
    await expect(executeHttp({ method: 'GET', url: 'http://docker.local/v1.44/info', settings: { socketPath } }, { timeoutMs: 8000 })).rejects.toThrow(/a request to a unix socket reaches this machine itself/);
  });

  it('is refused where local programs or local files are', async () => {
    const send = () => executeHttp({ method: 'GET', url: 'http://docker.local/v1.44/info', settings: { socketPath } }, { timeoutMs: 8000 });
    setNetworkPolicy({ allowProcesses: false });
    await expect(send()).rejects.toThrow(/a request to a unix socket talks to a program on this machine/);
    // files off: the socket is a file of the host computer, outside the user's folder
    setNetworkPolicy({ allowProcesses: true, allowLocalFiles: false, localFileRoots: [join(dir, 'user')] });
    await expect(send()).rejects.toThrow(/does not read or write files on its own computer/);
  });

  it.runIf(process.platform === 'win32')('Windows: only a named pipe of this computer, never one on another computer', async () => {
    for (const path of ['\\\\files.example\\pipe\\x', '\\\\10.0.0.5\\pipe\\x', 'C:\\temp\\api.sock'])
      await expect(executeHttp({ method: 'GET', url: 'http://docker.local/', settings: { socketPath: path } }, { timeoutMs: 8000 })).rejects.toThrow(/is not a named pipe of this computer/);
  });
});
