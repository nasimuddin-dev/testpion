// Review of 2026-12-17, the HTTP Debugger's proxy: a tunnel inside a tunnel on the LAN, a program that leaves before the
// answer ended, frames too large to hold, upgrades that are not WebSocket, IPv6 addresses in CONNECT.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { X509Certificate } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { ensureRootCertificate, leafSigner } from '@testpion/core/desktop';
import { startDebuggerProxy, type DebuggerProxy } from '@testpion/core';
import { MAX_PARSED_FRAME, webSocketFrameParser, type WebSocketFrame } from '../../packages/core/src/debugger/frames.js';
import { tempDir } from '../helpers.js';

const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;

const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return ok();
};

/** Writes the steps one after the other, each when the answer to the one before has arrived; answers everything received. */
const talk = (host: string, port: number, steps: Array<string | Buffer>, waitMs = 1500) =>
  new Promise<Buffer>((resolve) => {
    const s = connect(port, host);
    const got: Buffer[] = [];
    let i = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (i < steps.length) s.write(steps[i++]!);
    };
    const end = () => {
      s.destroy();
      resolve(Buffer.concat(got));
    };
    s.on('connect', next);
    s.on('data', (c) => {
      got.push(c);
      clearTimeout(timer);
      timer = setTimeout(i < steps.length ? next : end, 150);
    });
    s.on('error', end);
    s.on('close', end);
    setTimeout(end, waitMs + steps.length * 400);
  });

describe.skipIf(!lanIp)('LAN mode: a tunnel inside a tunnel', () => {
  let local: Server;
  let localPort = 0;
  let onLan: Server;
  let lanPort = 0;
  let proxy: DebuggerProxy;
  let localHits = 0;
  beforeAll(async () => {
    local = createServer((_q, res) => {
      localHits++;
      res.end('LOOPBACK-ONLY');
    });
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', () => r()));
    localPort = (local.address() as { port: number }).port;
    onLan = createServer((_q, res) => res.end('lan service'));
    await new Promise<void>((r) => onLan.listen(0, '0.0.0.0', () => r()));
    lanPort = (onLan.address() as { port: number }).port;
    proxy = await startDebuggerProxy({ lan: true, lanSecret: 'pair-me', applicationOf: async () => 'vitest' });
  });
  afterAll(async () => {
    await proxy.close();
    local.closeAllConnections();
    onLan.closeAllConnections();
    await new Promise<void>((r) => local.close(() => r()));
    await new Promise<void>((r) => onLan.close(() => r()));
  });
  const auth = `Proxy-Authorization: Basic ${Buffer.from('phone:pair-me').toString('base64')}\r\n`;

  it('a paired device cannot open a second tunnel, to this computer, inside its tunnel', async () => {
    const out = (
      await talk(lanIp!, proxy.port, [
        `CONNECT ${lanIp}:${lanPort} HTTP/1.1\r\nHost: ${lanIp}:${lanPort}\r\n${auth}\r\n`,
        `CONNECT 127.0.0.1:${localPort} HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\n\r\n`,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\nConnection: close\r\n\r\n`,
      ])
    ).toString('latin1');
    expect(out).toMatch(/^HTTP\/1\.1 200 Connection Established/);
    expect(out).toContain('403 Forbidden');
    expect(out).not.toContain('LOOPBACK-ONLY');
    expect(localHits).toBe(0);
  });

  it('its own tunnel still reads the requests for the host it was opened for', async () => {
    const out = (
      await talk(lanIp!, proxy.port, [`CONNECT ${lanIp}:${lanPort} HTTP/1.1\r\nHost: ${lanIp}:${lanPort}\r\n${auth}\r\n`, `GET /x HTTP/1.1\r\nHost: ${lanIp}:${lanPort}\r\nConnection: close\r\n\r\n`])
    ).toString('latin1');
    expect(out).toContain('lan service');
  });

  it('this computer’s own programs are not paired and reach loopback as before', async () => {
    const out = (
      await talk('127.0.0.1', proxy.port, [
        `CONNECT 127.0.0.1:${localPort} HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\n\r\n`,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\nConnection: close\r\n\r\n`,
      ])
    ).toString('latin1');
    expect(out).toContain('LOOPBACK-ONLY');
  });
});

describe('a program that leaves before the answer ended', () => {
  let api: Server;
  let port = 0;
  let proxy: DebuggerProxy;
  let open = 0;
  beforeAll(async () => {
    api = createServer((req, res) => {
      open++;
      const stream = req.url === '/events';
      res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/octet-stream' });
      const t = setInterval(() => res.write(stream ? 'data: tick\n\n' : Buffer.alloc(1024, 1)), 40);
      res.on('close', () => {
        clearInterval(t);
        open--;
      });
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    port = (api.address() as { port: number }).port;
    proxy = await startDebuggerProxy({ applicationOf: async () => 'vitest' });
  });
  afterAll(async () => {
    await proxy.close();
    api.closeAllConnections();
    await new Promise<void>((r) => api.close(() => r()));
  });

  const leaveAfterFirstBytes = async (path: string) => {
    const c: Socket = connect(proxy.port, '127.0.0.1', () => c.write(`GET http://127.0.0.1:${port}${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    let bytes = 0;
    c.on('data', (d) => (bytes += d.length));
    c.on('error', () => undefined);
    expect(await until(() => bytes > 200 && open === 1)).toBe(true);
    c.destroy();
  };

  it('an event stream the program closed is closed at the server too, and the exchange ends without an error', async () => {
    await leaveAfterFirstBytes('/events');
    expect(await until(() => open === 0)).toBe(true);
    const e = proxy.exchanges.find((x) => x.url.endsWith('/events'))!;
    expect(await until(() => e.durationMs !== undefined)).toBe(true);
    expect(e.open).toBeUndefined();
    expect(e.error).toBeUndefined();
    expect(e.events?.length).toBeGreaterThan(0);
  });

  it('a download the program gave up is not read to its end for nobody, and the exchange says so', async () => {
    await leaveAfterFirstBytes('/download');
    expect(await until(() => open === 0)).toBe(true);
    const e = proxy.exchanges.find((x) => x.url.endsWith('/download'))!;
    expect(await until(() => e.durationMs !== undefined)).toBe(true);
    expect(e.error).toMatch(/closed the connection before the response ended/);
  });
});

describe('WebSocket frames read along', () => {
  const header = (opcode: number, len: number) => {
    const h = Buffer.alloc(10);
    h[0] = 0x80 | opcode;
    h[1] = 127;
    h.writeBigUInt64BE(BigInt(len), 2);
    return h;
  };

  it('a frame too large to hold is listed from its start and passed by, and the frame after it is read', () => {
    const frames: WebSocketFrame[] = [];
    const p = webSocketFrameParser('received', (f) => frames.push(f));
    const len = MAX_PARSED_FRAME * 5 + 123;
    p.push(header(1, len));
    const piece = Buffer.alloc(64 * 1024, 0x61);
    let sent = 0;
    // listed as soon as its first 64 KB are there, long before its end
    while (sent < 128 * 1024) {
      p.push(piece);
      sent += piece.length;
    }
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ opcode: 'text', bytes: len, truncated: true });
    expect(frames[0]!.text).toHaveLength(64 * 1024);
    while (sent < len) {
      const n = Math.min(piece.length, len - sent);
      p.push(piece.subarray(0, n));
      sent += n;
    }
    p.push(Buffer.concat([Buffer.from([0x81, 2]), Buffer.from('ok')]));
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ opcode: 'text', bytes: 2, text: 'ok' });
  });

  it('a large frame that arrives in one piece with the next frame behind it', () => {
    const frames: WebSocketFrame[] = [];
    const p = webSocketFrameParser('sent', (f) => frames.push(f));
    const len = MAX_PARSED_FRAME + 1;
    p.push(Buffer.concat([header(2, len), Buffer.alloc(len, 0), Buffer.from([0x81, 2]), Buffer.from('ok')]));
    expect(frames.map((f) => [f.opcode, f.bytes])).toEqual([
      ['binary', len],
      ['text', 2],
    ]);
  });
});

describe('an upgrade that is not WebSocket', () => {
  let upstream: TcpServer;
  let port = 0;
  let proxy: DebuggerProxy;
  beforeAll(async () => {
    // `Upgrade: tcp` (docker attach): after the 101 the bytes are a raw stream, here sent back as they came
    upstream = createTcpServer((s) => {
      let upgraded = false;
      s.on('error', () => undefined);
      s.on('data', (c) => {
        if (upgraded) return void s.write(c);
        if (c.includes('\r\n\r\n')) {
          upgraded = true;
          s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
        }
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    port = (upstream.address() as { port: number }).port;
    proxy = await startDebuggerProxy({ applicationOf: async () => 'vitest' });
  });
  afterAll(async () => {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('is passed on and counted, not read as frames (its bytes spell frame lengths nobody sent)', async () => {
    // as a WebSocket frame header this says "a binary frame of 2^62 bytes follows"
    const raw = Buffer.concat([Buffer.from([0x82, 0x7f, 0x40, 0, 0, 0, 0, 0, 0, 0]), Buffer.alloc(3000, 7)]);
    const out = await talk('127.0.0.1', proxy.port, [`POST http://127.0.0.1:${port}/attach HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`, raw]);
    expect(out.toString('latin1')).toMatch(/^HTTP\/1\.1 101/);
    expect(out.subarray(out.length - raw.length).equals(raw)).toBe(true);
    const e = proxy.exchanges.find((x) => x.url.endsWith('/attach'))!;
    expect(e.frames ?? []).toHaveLength(0);
    expect(e.requestBodyBytes).toBe(raw.length);
    expect(e.responseBodyBytes).toBe(raw.length);
  });
});

describe('IPv6 addresses', () => {
  it('CONNECT [::1]:port opens the tunnel to that address', async (ctx) => {
    const api = createServer((_q, res) => res.end('over v6'));
    const listening = await new Promise<boolean>((r) => {
      api.once('error', () => r(false));
      api.listen(0, '::1', () => r(true));
    });
    if (!listening) return ctx.skip(); // this machine has no IPv6 loopback
    const port = (api.address() as { port: number }).port;
    const proxy = await startDebuggerProxy({ applicationOf: async () => 'vitest' });
    try {
      const out = (
        await talk('127.0.0.1', proxy.port, [`CONNECT [::1]:${port} HTTP/1.1\r\nHost: [::1]:${port}\r\n\r\n`, `GET / HTTP/1.1\r\nHost: [::1]:${port}\r\nConnection: close\r\n\r\n`])
      ).toString('latin1');
      expect(out).toContain('over v6');
      expect(proxy.exchanges.some((e) => e.url.startsWith(`http://[::1]:${port}/`))).toBe(true);
    } finally {
      await proxy.close();
      api.closeAllConnections();
      await new Promise<void>((r) => api.close(() => r()));
    }
  });

  it('a CONNECT without a host is refused', async () => {
    const proxy = await startDebuggerProxy({ applicationOf: async () => 'vitest' });
    try {
      expect((await talk('127.0.0.1', proxy.port, ['CONNECT :443 HTTP/1.1\r\nHost: x\r\n\r\n'])).toString('latin1')).toMatch(/^HTTP\/1\.1 400/);
    } finally {
      await proxy.close();
    }
  });

  it('the certificate made for an IPv6 address names that address', () => {
    const tmp = tempDir('tp-leaf6-');
    try {
      const leaf = leafSigner(ensureRootCertificate(tmp.dir));
      expect(new X509Certificate(leaf('::1').cert).checkIP('::1')).toBeTruthy();
      expect(new X509Certificate(leaf('[::1]').cert).checkIP('::1')).toBeTruthy();
      // a name with a port still loses the port
      expect(new X509Certificate(leaf('abc.de:443').cert).checkHost('abc.de')).toBe('abc.de');
    } finally {
      tmp.cleanup();
    }
  });
});
