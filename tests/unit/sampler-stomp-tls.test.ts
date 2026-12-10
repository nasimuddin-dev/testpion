import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import * as tls from 'node:tls';
import { fakeServices } from '../helpers.js';
import { stompSampler } from '../../packages/core/src/samplers/stomp.js';

/*
 * stomps:// : a small STOMP broker behind TLS (node:tls), with the test-only certificate of tests/fixtures/tls (a
 * server certificate for 127.0.0.1, signed by a CA this computer does not trust). The step's only TLS option is
 * `insecure`.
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

interface Frame {
  command: string;
  headers: Record<string, string>;
  body: string;
}
interface Broker {
  port: number;
  /** Connections that reached the port, and those whose TLS handshake finished. */
  connections: number;
  handshakes: number;
  /** The frames that came through TLS. */
  frames: Frame[];
}

const servers: tls.Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((ok) => s.close(ok))));
});

async function broker(): Promise<Broker> {
  const me: Broker = { port: 0, connections: 0, handshakes: 0, frames: [] };
  const server = tls.createServer({ key: pem('server.key'), cert: pem('server.crt') }, (socket) => {
    me.handshakes++;
    let buf: Buffer = Buffer.alloc(0);
    const send = (text: string) => void (socket.destroyed || socket.write(Buffer.concat([Buffer.from(text), Buffer.from([0])])));
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        while (buf.length && (buf[0] === 10 || buf[0] === 13)) buf = buf.subarray(1);
        const headEnd = buf.indexOf('\n\n');
        if (headEnd < 0) return;
        const [command, ...lines] = buf.subarray(0, headEnd).toString().split('\n') as [string, ...string[]];
        const headers: Record<string, string> = {};
        for (const line of lines) headers[line.slice(0, line.indexOf(':'))] ??= line.slice(line.indexOf(':') + 1);
        const start = headEnd + 2;
        const end = headers['content-length'] !== undefined ? start + Number(headers['content-length']) : buf.indexOf(0, start);
        if (end < 0 || buf.length < end + 1) return;
        const f: Frame = { command, headers, body: buf.toString('utf8', start, end) };
        buf = buf.subarray(end + 1);
        me.frames.push(f);
        if (f.command === 'CONNECT') {
          if (f.headers.passcode !== PASSWORD) send('ERROR\nmessage:Bad CONNECT\n\n');
          else send('CONNECTED\nversion:1.2\nserver:FakeMQ/1.0\nheart-beat:0,0\n\n');
        } else if (f.headers.receipt) send(`RECEIPT\nreceipt-id:${f.headers.receipt}\n\n`);
        if (f.command === 'DISCONNECT') socket.end();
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
async function run(step: Record<string, unknown>, vars: Record<string, string> = { STOMP_PASSWORD: PASSWORD }) {
  const svc = fakeServices({ timeoutMs: 4000, vars });
  const test = { name: 't', type: 'stomp', ...stompSampler.read(step, 'in the step "t"') };
  return stompSampler.run(test as never, svc.vars, svc, span as never, new AbortController().signal);
}
const send = { destination: '/queue/orders', body: 'hello' };

describe('stomp steps over TLS (stomps://)', () => {
  it('stomps:// with insecure: true signs in and sends through TLS', async () => {
    const b = await broker();
    const r = await run({ url: `stomps://app:{{STOMP_PASSWORD}}@127.0.0.1:${b.port}`, insecure: true, send });
    expect(r.ctx.body).toMatchObject({ receipt: true });
    expect([b.connections, b.handshakes]).toEqual([1, 1]);
    expect(b.frames.map((f) => f.command)).toEqual(['CONNECT', 'SEND', 'DISCONNECT']);
    expect(b.frames[0]!.headers).toMatchObject({ login: 'app', passcode: PASSWORD, host: '127.0.0.1' });
    expect(b.frames[1]).toMatchObject({ headers: { destination: '/queue/orders' }, body: 'hello' });
    expect(r.input).toContain(`stomps://127.0.0.1:${b.port}`);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('stomp+ssl:// is TLS too', async () => {
    const b = await broker();
    const r = await run({ url: `stomp+ssl://app:{{STOMP_PASSWORD}}@127.0.0.1:${b.port}`, insecure: true, send });
    expect(r.ctx.body).toMatchObject({ receipt: true });
    expect(b.handshakes).toBe(1);
  });

  it('a certificate that is not trusted ends the step before anything is sent: no CONNECT, no passcode', async () => {
    const b = await broker();
    const failure = await run({ url: `stomps://app:{{STOMP_PASSWORD}}@127.0.0.1:${b.port}`, send }).then(
      () => undefined,
      (e: Error & { kind?: string }) => e,
    );
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^stomps://127\\.0\\.0\\.1:${b.port}: .*certificate`));
    expect(failure!.message).not.toContain(PASSWORD);
    expect([b.connections, b.handshakes]).toEqual([1, 0]);
    expect(b.frames).toEqual([]);
  });

  it.skipIf(!canTrust)('the certificate is checked: with its CA among the trusted ones the step needs no insecure:', async () => {
    const b = await broker();
    const r = await trustingTheCa(() => run({ url: `stomps://app:{{STOMP_PASSWORD}}@127.0.0.1:${b.port}`, send }));
    expect(r.ctx.body).toMatchObject({ receipt: true });
    expect(b.frames[0]!.headers.passcode).toBe(PASSWORD);
    // and it is untrusted again afterwards
    await expect(run({ url: `stomps://app:{{STOMP_PASSWORD}}@127.0.0.1:${b.port}`, send })).rejects.toMatchObject({ kind: 'NetworkError' });
  });
});
