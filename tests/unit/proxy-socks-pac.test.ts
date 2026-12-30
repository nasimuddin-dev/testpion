import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { connect as netConnect, createServer as createTcp, isIP, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { Server as SocketIoServer } from 'socket.io';
import { SocketIoSession, WebSocketSession, checkProxyUrl, normalizeError, currentNet, evaluatePac, executeHttp, parseCurl, parsePacAnswer, parseSocks, proxyFor, setNetworkPolicy, setProxySettings } from '../../packages/core/src/index.js';

const portOf = (s: { address(): unknown }) => (s.address() as AddressInfo).port;
const listen = (s: Server | TcpServer) => new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));

/** A small SOCKS 4, 4a and 5 server; every name goes to this computer. */
interface Seen {
  version: number;
  host: string;
  user?: string;
  password?: string;
}
function socksServer(o: { user?: string; password?: string; refuse?: number } = {}) {
  const seen: Seen[] = [];
  const bridge = (client: Socket, port: number, ok: Buffer) => {
    const up = netConnect(port, '127.0.0.1', () => {
      client.write(ok);
      up.pipe(client).pipe(up);
    });
    up.on('error', () => client.destroy());
    client.on('error', () => up.destroy());
  };
  const server = createTcp((client) => {
    let user: string | undefined;
    let password: string | undefined;
    let stage = 0;
    client.on('error', () => undefined);
    const onData = (d: Buffer) => {
      if (stage === 0 && d[0] === 4) {
        client.off('data', onData);
        const end = d.indexOf(0, 8);
        const named = d[4] === 0 && d[5] === 0 && d[6] === 0;
        seen.push({ version: 4, host: named ? d.toString('utf8', end + 1, d.length - 1) : [...d.subarray(4, 8)].join('.'), user: d.toString('utf8', 8, end) || undefined });
        if (o.refuse) return void client.end(Buffer.from([0, 91, 0, 0, 0, 0, 0, 0]));
        return bridge(client, d.readUInt16BE(2), Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
      }
      if (stage === 0) {
        const method = o.user ? 2 : 0;
        if (!d.subarray(2).includes(method)) return void client.end(Buffer.from([5, 255]));
        stage = o.user ? 1 : 2;
        return void client.write(Buffer.from([5, method]));
      }
      if (stage === 1) {
        user = d.toString('utf8', 2, 2 + d[1]!);
        password = d.toString('utf8', 3 + d[1]!);
        const ok = user === o.user && password === o.password;
        stage = 2;
        return void client.write(Buffer.from([1, ok ? 0 : 1]));
      }
      client.off('data', onData);
      const host = d[3] === 3 ? d.toString('utf8', 5, 5 + d[4]!) : d[3] === 1 ? [...d.subarray(4, 8)].join('.') : 'v6:' + d.toString('hex', 4, 20);
      seen.push({ version: 5, host, user, password });
      if (o.refuse) return void client.end(Buffer.from([5, o.refuse, 0, 1, 0, 0, 0, 0, 0, 0]));
      // the answer in two pieces, and with a name in it: both are allowed
      const answer = Buffer.from([5, 0, 0, 3, 4, 104, 111, 115, 116, 0, 80]);
      client.write(answer.subarray(0, 3));
      bridge(client, d.readUInt16BE(d.length - 2), answer.subarray(3));
    };
    client.on('data', onData);
  });
  return { server, seen };
}

let target: Server;
let port: number;
let plain: ReturnType<typeof socksServer>;
let locked: ReturnType<typeof socksServer>;
let refusing: ReturnType<typeof socksServer>;
const get = async (url: string, proxy?: string) => executeHttp({ method: 'GET', url, ...(proxy ? { settings: { proxy } } : {}) });

beforeAll(async () => {
  target = createServer((req, res) => res.end(`${req.headers.host} ${req.url}`));
  plain = socksServer();
  locked = socksServer({ user: 'ada', password: 'p@ss:word' });
  refusing = socksServer({ refuse: 5 });
  await Promise.all([target, plain.server, locked.server, refusing.server].map(listen));
  port = portOf(target);
});
afterEach(() => {
  setProxySettings({ mode: 'env' });
  setNetworkPolicy({ blockPrivateNetworks: false });
});
afterAll(async () => {
  for (const s of [target, plain.server, locked.server, refusing.server]) s.close();
});

describe('SOCKS proxies', () => {
  it('reads the addresses as curl does', () => {
    expect(parseSocks('socks5h://ada:p%40ss@[::1]:9050')).toEqual({ version: 5, remoteDns: true, host: '::1', port: 9050, username: 'ada', password: 'p@ss' });
    expect(parseSocks('socks4://proxy')).toEqual({ version: 4, remoteDns: false, host: 'proxy', port: 1080 });
    expect(parseSocks('http://proxy')).toBeUndefined();
    expect(checkProxyUrl('proxy.example.com:8080').href).toBe('http://proxy.example.com:8080/');
    expect(() => checkProxyUrl('ftp://proxy')).toThrow(/SOCKS address/);
    expect(() => checkProxyUrl('not a url')).toThrow();
  });

  it.each([
    ['socks5h', 5, 'only-the-proxy-knows.invalid', 'only-the-proxy-knows.invalid'],
    ['socks4a', 4, 'only-the-proxy-knows.invalid', 'only-the-proxy-knows.invalid'],
    ['socks5', 5, '127.0.0.1', '127.0.0.1'],
    ['socks4', 4, '127.0.0.1', '127.0.0.1'],
  ])('%s: the request goes through, the name where it belongs', async (scheme, version, host, atProxy) => {
    const r = await get(`http://${host}:${port}/a`, `${scheme}://127.0.0.1:${portOf(plain.server)}`);
    expect(r.response.status).toBe(200);
    expect(r.response.bodyPreview).toBe(`${host}:${port} /a`);
    expect(plain.seen.at(-1)).toMatchObject({ version, host: atProxy });
  });

  it('socks5 resolves the name on this computer', async () => {
    await get(`http://localhost:${port}/`, `socks5://127.0.0.1:${portOf(plain.server)}`);
    expect(isIP(plain.seen.at(-1)!.host) || plain.seen.at(-1)!.host.startsWith('v6:')).toBeTruthy();
  });

  it('the settings: user name and password, and the bypass list', async () => {
    setProxySettings({ mode: 'custom', url: `socks5h://127.0.0.1:${portOf(locked.server)}`, username: 'ada', password: 'p@ss:word', bypass: 'localhost' });
    expect((await get(`http://api.invalid:${port}/x`)).response.status).toBe(200);
    expect(locked.seen.at(-1)).toEqual({ version: 5, host: 'api.invalid', user: 'ada', password: 'p@ss:word' });
    const before = locked.seen.length;
    expect((await get(`http://localhost:${port}/direct`)).response.status).toBe(200);
    expect(locked.seen.length).toBe(before);
    // global fetch (AI providers, MCP over HTTP) too
    expect(await (await fetch(`http://ai.invalid:${port}/fetch`)).text()).toBe(`ai.invalid:${port} /fetch`);
    expect(locked.seen.length).toBe(before + 1);
  });

  it('says what went wrong', async () => {
    const why = async (proxy: string, url = `http://api.invalid:${port}/`) => {
      try {
        await get(url, proxy);
        return 'sent';
      } catch (e) {
        const x = normalizeError(e);
        return `${x.message} ${x.why ?? ''}`;
      }
    };
    expect(await why(`socks5h://127.0.0.1:${portOf(locked.server)}`)).toMatch(/asks for a user name|accepts neither|user name and password/);
    expect(await why(`socks5h://ada:wrong@127.0.0.1:${portOf(locked.server)}`)).toMatch(/did not accept the user name and password/);
    expect(await why(`socks5h://127.0.0.1:${portOf(refusing.server)}`)).toMatch(/refused the connection/);
    expect(await why(`socks4://127.0.0.1:${portOf(plain.server)}`, `http://[::1]:${port}/`)).toMatch(/IPv6/);
    // a proxy that is not there is named: the API is not to blame
    expect(await why('socks5h://127.0.0.1:1')).toMatch(/SOCKS proxy 127\.0\.0\.1:1 could not be reached/);
    // an http server is not a SOCKS proxy
    expect(await why(`socks5h://127.0.0.1:${port}`)).toMatch(/SOCKS/);
  });

  it('HTTP_PROXY and ALL_PROXY may name one', async () => {
    const socks = `socks5h://127.0.0.1:${portOf(plain.server)}`;
    setProxySettings({ mode: 'env' });
    expect(proxyFor('https://a.test/', { ALL_PROXY: socks })).toBe(socks);
    expect(proxyFor('https://a.test/', { ALL_PROXY: socks, HTTPS_PROXY: 'http://corp:1' })).toBe('http://corp:1');
    expect(proxyFor('https://a.test/', { ALL_PROXY: socks, NO_PROXY: 'a.test' })).toBeUndefined();
    const saved = { ...process.env };
    try {
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) delete process.env[k];
      process.env.ALL_PROXY = socks;
      setProxySettings({ mode: 'env' });
      expect((await get(`http://by-env.invalid:${port}/`)).response.status).toBe(200);
      expect(plain.seen.at(-1)!.host).toBe('by-env.invalid');
    } finally {
      process.env = saved;
    }
  });

  it('WebSocket and Socket.IO connect through it', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    const http = createServer();
    const io = new SocketIoServer(http);
    await listen(http);
    try {
      setProxySettings({ mode: 'custom', url: `socks5h://127.0.0.1:${portOf(plain.server)}` });
      const ws = new WebSocketSession(`ws://ws.invalid:${portOf(wss)}`);
      await ws.connect(5000);
      ws.close();
      expect(plain.seen.at(-1)!.host).toBe('ws.invalid');
      const sio = new SocketIoSession(`http://sio.invalid:${portOf(http)}`, { transports: ['websocket'] });
      await sio.connect();
      sio.close();
      expect(plain.seen.at(-1)!.host).toBe('sio.invalid');
    } finally {
      wss.close();
      io.close();
    }
  });

  it('a WebSocket the proxy refuses is not tried around the proxy', async () => {
    let direct = 0;
    const wss = createTcp((c) => (direct++, c.destroy()));
    await listen(wss);
    try {
      setProxySettings({ mode: 'custom', url: `socks5h://127.0.0.1:${portOf(refusing.server)}` });
      await expect(new WebSocketSession(`ws://127.0.0.1:${portOf(wss)}`).connect(5000)).rejects.toThrow(/through the proxy 127\.0\.0\.1:\d+ failed/);
      expect(direct).toBe(0);
    } finally {
      wss.close();
    }
  });

  it('a pasted cURL keeps its proxy', () => {
    const proxyOf = (c: string) => parseCurl(c).settings?.proxy;
    expect(proxyOf('curl --socks5-hostname localhost:9050 https://a.test')).toBe('socks5h://localhost:9050');
    expect(proxyOf('curl --socks5 localhost:9050 https://a.test')).toBe('socks5://localhost:9050');
    expect(proxyOf('curl --socks4a=10.0.0.1:1080 https://a.test')).toBe('socks4a://10.0.0.1:1080');
    expect(proxyOf('curl -x socks4://h https://a.test')).toBe('socks4://h');
  });

  it('is refused at a private address where those are blocked', async () => {
    setNetworkPolicy({ blockPrivateNetworks: true });
    await expect(get('http://example.com/', 'socks5h://127.0.0.1:1080')).rejects.toThrow(/private|blocked|not allowed/i);
    expect(() => setProxySettings({ mode: 'custom', url: 'socks5h://10.0.0.1:1080' })).toThrow();
  });
});

describe('PAC files', () => {
  const pac = (body: string) => `function FindProxyForURL(url, host) {\n${body}\n}`;
  const ask = (body: string, url = 'https://api.example.com/secret/path?token=1', o: Parameters<typeof evaluatePac>[2] = {}) => evaluatePac(pac(body), url, o);

  it('reads the answer', () => {
    expect(parsePacAnswer('PROXY a:8080; HTTPS b:443; SOCKS c:1080; SOCKS5 d:1080; DIRECT')).toEqual(['http://a:8080', 'https://b:443', 'socks4://c:1080', 'socks5h://d:1080', undefined]);
    expect(parsePacAnswer('')).toEqual([undefined]);
    expect(parsePacAnswer('NONSENSE x; proxy  p:1 ;')).toEqual(['http://p:1']);
  });

  it('sees the scheme, host and port only, and has the usual functions', async () => {
    expect(await ask('return "PROXY " + (url === "https://api.example.com/" ? "short" : "long") + ":1";')).toEqual(['http://short:1']);
    const truths = [
      'isPlainHostName("intranet") && !isPlainHostName(host)',
      'dnsDomainIs(host, ".example.com") && !dnsDomainIs(host, ".example.org")',
      'localHostOrDomainIs("www", "www.example.com") && !localHostOrDomainIs("home.example.com", "www.example.com")',
      'dnsDomainLevels(host) === 2',
      'shExpMatch(host, "*.example.com") && shExpMatch("a.b", "a?b") && !shExpMatch("axb.c", "a.b*")',
      'isInNet("10.1.2.3", "10.0.0.0", "255.0.0.0") && !isInNet("11.1.2.3", "10.0.0.0", "255.0.0.0") && isInNet("200.1.1.1", "200.0.0.0", "255.0.0.0")',
      'myIpAddress() === "10.9.8.7"',
      'weekdayRange("MON", "FRI", "GMT") && weekdayRange("WED", "GMT") && !weekdayRange("SAT", "SUN", "GMT") && weekdayRange("SAT", "WED", "GMT")',
      'timeRange(9, 17, "GMT") && !timeRange(18, "GMT") && timeRange(10, 0, 11, 30, "GMT") && timeRange(22, 11, "GMT")',
      'dateRange("DEC", "GMT") && dateRange(30, "GMT") && dateRange(2026, "GMT") && dateRange("NOV", "JAN", "GMT") && !dateRange(1, 15, "GMT") && dateRange(1, "DEC", 2026, 1, "JAN", 2027, "GMT")',
    ];
    for (const t of truths) expect([t, await ask(`return (${t}) ? "PROXY yes:1" : "PROXY no:1";`, undefined, { now: new Date('2026-12-30T10:20:00Z'), myIp: '10.9.8.7' })]).toEqual([t, ['http://yes:1']]);
  });

  it('looks names up when the file asks, also inside try', async () => {
    const asked: string[] = [];
    const resolve = async (h: string) => (asked.push(h), h === 'gone.example' ? null : '10.1.1.1');
    expect(await ask('try { if (isInNet(host, "10.0.0.0", "255.0.0.0") && !isResolvable("gone.example")) return "PROXY in:1"; } catch (e) {} return "DIRECT";', undefined, { resolve })).toEqual(['http://in:1']);
    expect(asked).toEqual(['api.example.com', 'gone.example']);
    await expect(ask('for (let i = 0; i < 100; i++) dnsResolve("h" + i); return dnsResolve("x" + Math.random());', undefined, { resolve })).rejects.toThrow(/more than 20 names/);
  });

  it('runs apart: no files, no requests, no endless loop', async () => {
    for (const name of ['require', 'process', 'fetch', 'XMLHttpRequest', 'tp', 'globalThis.process']) expect(await ask(`return typeof ${name} === "undefined" ? "DIRECT" : "PROXY leak:1";`)).toEqual([undefined]);
    await expect(ask('for (;;) {}')).rejects.toThrow(/longer than/);
    await expect(ask('throw new Error("own mistake");')).rejects.toThrow(/own mistake/);
    await expect(evaluatePac('this is not a script', 'http://a.test/')).rejects.toThrow(/SyntaxError/);
  });

  describe('in use', () => {
    let files: Server;
    let script = '';
    let reads = 0;
    let dir: string;
    const url = (path = '/proxy.pac') => `http://127.0.0.1:${portOf(files)}${path}`;
    beforeAll(async () => {
      files = createServer((req, res) => {
        if (req.url === '/moved') return void res.writeHead(302, { location: '/proxy.pac' }).end();
        if (req.url !== '/proxy.pac') return void res.writeHead(404).end();
        reads++;
        res.end(script);
      });
      await listen(files);
      dir = mkdtempSync(join(tmpdir(), 'tp-pac-'));
    });
    afterAll(() => {
      files.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('sends each address where the file says, and reads the file once', async () => {
      script = pac(`if (dnsDomainIs(host, ".socks.invalid")) return "SOCKS5 127.0.0.1:${portOf(plain.server)}"; return "DIRECT";`);
      reads = 0;
      setProxySettings({ mode: 'pac', pacUrl: url('/moved') });
      const before = plain.seen.length;
      expect((await get(`http://a.socks.invalid:${port}/1`)).response.status).toBe(200);
      expect((await get(`http://a.socks.invalid:${port}/2`)).response.status).toBe(200);
      expect((await get(`http://127.0.0.1:${port}/3`)).response.status).toBe(200);
      expect(plain.seen.slice(before).every((s) => s.host === 'a.socks.invalid')).toBe(true);
      expect(plain.seen.length).toBeGreaterThan(before);
      expect(reads).toBe(1);
      expect(await currentNet().route('https://b.socks.invalid/')).toBe(`socks5h://127.0.0.1:${portOf(plain.server)}`);
      expect(await currentNet().route('https://elsewhere.invalid/')).toBeUndefined();
    });

    it('from a path; the next way when the first is not there; the user name for its proxies', async () => {
      const gone = createTcp();
      await listen(gone);
      const dead = portOf(gone);
      await new Promise((r) => gone.close(r));
      const file = join(dir, 'my.pac');
      writeFileSync(file, pac(`return "PROXY 127.0.0.1:${dead}; SOCKS5 127.0.0.1:${portOf(locked.server)}; DIRECT";`));
      setProxySettings({ mode: 'pac', pacUrl: file, username: 'ada', password: 'p@ss:word' });
      expect((await get(`http://second.invalid:${port}/`)).response.status).toBe(200);
      expect(locked.seen.at(-1)).toMatchObject({ host: 'second.invalid', user: 'ada' });
    });

    it('a file that cannot be read or fails is said, never passed over', async () => {
      const why = (pacUrl: string) => (setProxySettings({ mode: 'pac', pacUrl }), get(`http://127.0.0.1:${port}/`).then(() => 'sent', (e: Error) => normalizeError(e).message));
      expect(await why(url('/nothing'))).toMatch(/PAC file .* could not be read: the server answered 404/);
      expect(await why(join(dir, 'none.pac'))).toMatch(/PAC file .* could not be read/);
      script = pac('return nowhere.at.all;');
      expect(await why(url())).toMatch(/PAC file .* failed for http:\/\/127\.0\.0\.1:\d+: .*nowhere/);
    });

    it('is not read from a private address where those are blocked', async () => {
      setNetworkPolicy({ blockPrivateNetworks: true });
      setProxySettings({ mode: 'pac', pacUrl: url() });
      await expect(Promise.resolve(currentNet().route('https://example.com/'))).rejects.toThrow(/PAC file/);
    });
  });
});
