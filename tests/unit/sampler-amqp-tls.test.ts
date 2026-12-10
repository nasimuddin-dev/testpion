import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import * as tls from 'node:tls';
import { fakeServices } from '../helpers.js';
import { amqpSampler } from '../../packages/core/src/samplers/amqp.js';

/*
 * amqps:// : a small AMQP 0-9-1 broker behind TLS (node:tls), with the test-only certificate of tests/fixtures/tls (a
 * server certificate for 127.0.0.1, signed by a CA this computer does not trust). The step's only TLS option is
 * `insecure`. The broker writes the wire format with code of its own, as the broker of sampler-amqp.test.ts does.
 */
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const CA = pem('ca.crt');
// (Node 22.19 / 24.5 and later can add a CA for the process: the only way this client trusts a private one)
const trust = tls as unknown as { setDefaultCACertificates?: (certs: string[]) => void; getCACertificates?: (type?: string) => string[] };
const canTrust = typeof trust.setDefaultCACertificates === 'function' && typeof trust.getCACertificates === 'function';
async function trustingTheCa<T>(fn: () => Promise<T>): Promise<T> {
  const before = trust.getCACertificates!('default');
  trust.setDefaultCACertificates!([...before, CA]);
  try {
    return await fn();
  } finally {
    trust.setDefaultCACertificates!(before);
  }
}

const PASSWORD = 'correct-horse-battery';
const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const cat = (...b: Buffer[]) => Buffer.concat(b);
const sstr = (s: string) => cat(u8(Buffer.byteLength(s)), Buffer.from(s));
const lstr = (s: string | Buffer) => cat(u32(Buffer.byteLength(s)), Buffer.from(s));
const table = (...fields: Buffer[]) => lstr(cat(...fields));
const wireFrame = (type: number, channel: number, payload: Buffer) => cat(u8(type), u16(channel), u32(payload.length), payload, u8(0xce));
const wireMethod = (channel: number, cls: number, mth: number, ...args: Buffer[]) => wireFrame(1, channel, cat(u16(cls), u16(mth), ...args));

interface Broker {
  port: number;
  /** Connections that reached the port, and those whose TLS handshake finished. */
  connections: number;
  handshakes: number;
  /** The protocol header, as it came through TLS. */
  header?: Buffer;
  /** The methods that came through TLS, as class.method. */
  methods: string[];
  /** What Start-Ok said: the mechanism and its response (a NUL, the user, a NUL, the password). */
  login?: { mechanism: string; response: string };
  purged?: string;
}

const servers: tls.Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((ok) => s.close(ok))));
});

async function broker(): Promise<Broker> {
  const me: Broker = { port: 0, connections: 0, handshakes: 0, methods: [] };
  const server = tls.createServer({ key: pem('server.key'), cert: pem('server.crt') }, (socket) => {
    me.handshakes++;
    let buf: Buffer = Buffer.alloc(0);
    const send = (...b: Buffer[]) => void (socket.destroyed || socket.write(cat(...b)));
    const method = (channel: number, p: Buffer) => {
      const name = `${p.readUInt16BE(0)}.${p.readUInt16BE(2)}`;
      me.methods.push(name);
      if (name === '10.11') {
        // Start-Ok: client properties (a table), the mechanism, the response, the locale
        let at = 4 + 4 + p.readUInt32BE(4);
        const mechanism = p.toString('utf8', at + 1, at + 1 + p[at]!);
        at += 1 + p[at]!;
        me.login = { mechanism, response: p.toString('utf8', at + 4, at + 4 + p.readUInt32BE(at)) };
        return send(wireMethod(0, 10, 30, u16(2047), u32(131072), u16(0)));
      }
      if (name === '10.40') return send(wireMethod(0, 10, 41, sstr('')));
      if (name === '20.10') return send(wireMethod(channel, 20, 11, lstr('')));
      if (name === '50.30') {
        me.purged = p.toString('utf8', 7, 7 + p[6]!);
        return send(wireMethod(channel, 50, 31, u32(5)));
      }
      if (name === '20.40') return send(wireMethod(channel, 20, 41));
      if (name === '10.50') {
        send(wireMethod(0, 10, 51));
        return void socket.end();
      }
    };
    socket.on('data', (d: Buffer) => {
      buf = cat(buf, d);
      if (!me.header) {
        if (buf.length < 8) return;
        me.header = Buffer.from(buf.subarray(0, 8));
        buf = buf.subarray(8);
        send(wireMethod(0, 10, 10, u8(0), u8(9), table(cat(sstr('product'), Buffer.from('S'), lstr('FakeMQ'))), lstr('PLAIN AMQPLAIN'), lstr('en_US')));
      }
      while (buf.length >= 7) {
        const size = buf.readUInt32BE(3);
        if (buf.length < size + 8) break;
        const type = buf[0]!;
        const channel = buf.readUInt16BE(1);
        const payload = Buffer.from(buf.subarray(7, 7 + size));
        buf = buf.subarray(size + 8);
        if (type === 1) method(channel, payload);
      }
    });
  });
  server.on('connection', (s: Socket) => {
    me.connections++;
    sockets.add(s);
    s.on('error', () => undefined);
  });
  server.on('tlsClientError', () => undefined);
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  me.port = (server.address() as AddressInfo).port;
  return me;
}

const span = { child: () => ({ setAttributes: () => undefined, end: () => undefined, fail: () => undefined }) };
async function run(step: Record<string, unknown>, vars: Record<string, string> = { AMQP_PASSWORD: PASSWORD }) {
  const svc = fakeServices({ timeoutMs: 4000, vars });
  const test = { name: 't', type: 'amqp', ...amqpSampler.read(step, 'in the step "t"') };
  return amqpSampler.run(test as never, svc.vars, svc, span as never, new AbortController().signal);
}

describe('amqp steps over TLS (amqps://)', () => {
  it('amqps:// with insecure: true signs in and works through TLS', async () => {
    const b = await broker();
    const r = await run({ url: `amqps://app:{{AMQP_PASSWORD}}@127.0.0.1:${b.port}`, insecure: true, purge: 'orders' });
    expect(r.ctx.body).toEqual({ purged: 5 });
    expect([b.connections, b.handshakes]).toEqual([1, 1]);
    expect(b.header).toEqual(Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 0, 9, 1]));
    expect(b.login).toEqual({ mechanism: 'PLAIN', response: `\0app\0${PASSWORD}` });
    expect(b.purged).toBe('orders');
    expect(b.methods).toEqual(['10.11', '10.31', '10.40', '20.10', '50.30', '20.40', '10.50']);
    expect(r.input).toContain(`amqps://127.0.0.1:${b.port}`);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('a certificate that is not trusted ends the step before anything is sent: no protocol header, no sign-in', async () => {
    const b = await broker();
    const failure = await run({ url: `amqps://app:{{AMQP_PASSWORD}}@127.0.0.1:${b.port}`, purge: 'orders' }).then(
      () => undefined,
      (e: Error & { kind?: string }) => e,
    );
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^amqps://127\\.0\\.0\\.1:${b.port}/: .*certificate`));
    expect(failure!.message).not.toContain(PASSWORD);
    expect([b.connections, b.handshakes]).toEqual([1, 0]);
    expect(b.header).toBeUndefined();
    expect(b.login).toBeUndefined();
    expect(b.methods).toEqual([]);
  });

  it.skipIf(!canTrust)('the certificate is checked: with its CA among the trusted ones the step needs no insecure:', async () => {
    const b = await broker();
    const r = await trustingTheCa(() => run({ url: `amqps://app:{{AMQP_PASSWORD}}@127.0.0.1:${b.port}`, purge: 'orders' }));
    expect(r.ctx.body).toEqual({ purged: 5 });
    expect(b.login?.response).toBe(`\0app\0${PASSWORD}`);
    // and it is untrusted again afterwards
    await expect(run({ url: `amqps://app:{{AMQP_PASSWORD}}@127.0.0.1:${b.port}`, purge: 'orders' })).rejects.toMatchObject({ kind: 'NetworkError' });
  });
});
