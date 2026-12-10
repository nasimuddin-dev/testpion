import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import * as tls from 'node:tls';
import { fakeServices } from '../helpers.js';
import { Tracer } from '../../packages/core/src/index.js';
import { redisSampler } from '../../packages/core/src/samplers/redis.js';
import { setTlsTrust } from '../../packages/core/src/net/proxy.js';

/*
 * rediss:// : a small Redis behind TLS (node:tls), with the test-only certificate of tests/fixtures/tls (a server
 * certificate for 127.0.0.1, signed by a CA this computer does not trust). The step's only TLS option is `insecure`.
 */
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const CA = pem('ca.crt');
// (Node 22.19 / 24.5 and later can add a CA for the process: the only way these clients trust a private one)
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
let server: tls.Server;
let port: number;
const sockets = new Set<Socket>();
/** Connections that reached the port, and those whose TLS handshake finished. */
let connections = 0;
let handshakes = 0;
/** Every command that came through TLS. */
let received: string[][] = [];

/** The whole commands in `buf` (lists of bulk texts), and the rest. */
function readCommands(buf: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let at = 0;
  for (;;) {
    let p = at;
    const line = () => {
      const eol = buf.indexOf('\r\n', p);
      if (eol < 0) return undefined;
      const text = buf.toString('latin1', p, eol);
      p = eol + 2;
      return text;
    };
    const head = line();
    if (head === undefined) break;
    if (!/^\*\d+$/.test(head)) throw new Error(`not a command: ${JSON.stringify(head)}`);
    const words: string[] = [];
    let whole = true;
    for (let i = 0; i < Number(head.slice(1)); i++) {
      const len = line();
      const n = len === undefined ? -1 : Number(len.slice(1));
      if (n < 0 || buf.length < p + n + 2) {
        whole = false;
        break;
      }
      words.push(buf.toString('utf8', p, p + n));
      p += n + 2;
    }
    if (!whole) break;
    commands.push(words);
    at = p;
  }
  return { commands, rest: buf.subarray(at) };
}

beforeAll(async () => {
  server = tls.createServer({ key: pem('server.key'), cert: pem('server.crt') }, (s) => {
    handshakes++;
    let authed = false;
    let buf: Buffer = Buffer.alloc(0);
    s.on('data', (d) => {
      const r = readCommands(Buffer.concat([buf, d]));
      buf = r.rest;
      for (const w of r.commands) {
        received.push(w);
        const name = w[0]!.toUpperCase();
        if (name === 'AUTH') {
          authed = w[w.length - 1] === PASSWORD;
          s.write(authed ? '+OK\r\n' : '-WRONGPASS invalid username-password pair\r\n');
        } else if (!authed) s.write('-NOAUTH Authentication required.\r\n');
        else if (name === 'SELECT') s.write('+OK\r\n');
        else if (name === 'PING') s.write('+PONG\r\n');
        else s.write(`-ERR unknown command '${w[0]}'\r\n`);
      }
    });
  });
  server.on('connection', (s: Socket) => {
    connections++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  received = [];
  connections = 0;
  handshakes = 0;
});

async function run(raw: Record<string, unknown>, vars: Record<string, string> = { REDIS_PASSWORD: PASSWORD }) {
  const svc = fakeServices({ vars, timeoutMs: 5000 });
  const tracer = new Tracer('t', svc.redactor);
  const test = { name: 'step', type: 'redis', ...redisSampler.read(raw, 'in t.yaml') };
  const result = await redisSampler.run(test as never, svc.vars, svc, tracer.start('step', 'internal'), new AbortController().signal);
  return { ...result, body: result.ctx.body as Record<string, unknown> };
}

describe('redis steps over TLS (rediss://)', () => {
  it('rediss:// with insecure: true signs in and sends its commands through TLS', async () => {
    const r = await run({ url: `rediss://default:{{REDIS_PASSWORD}}@127.0.0.1:${port}/2`, insecure: true, command: 'PING' });
    expect(r.body.reply).toBe('PONG');
    expect(r.metadata).toMatchObject({ tls: true });
    expect(received).toEqual([['AUTH', 'default', PASSWORD], ['SELECT', '2'], ['PING']]);
    expect([connections, handshakes]).toEqual([1, 1]);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('tls: true does the same for an address without a scheme', async () => {
    const r = await run({ address: `127.0.0.1:${port}`, password: '{{REDIS_PASSWORD}}', tls: true, insecure: true, command: 'PING' });
    expect(r.body.reply).toBe('PONG');
    expect(received).toEqual([['AUTH', PASSWORD], ['PING']]);
  });

  it('a certificate that is not trusted ends the step before anything is sent: no AUTH, no command', async () => {
    const failure = await run({ url: `rediss://default:{{REDIS_PASSWORD}}@127.0.0.1:${port}`, command: 'PING' }).then(
      () => undefined,
      (e: Error & { kind?: string }) => e,
    );
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^rediss://127\\.0\\.0\\.1:${port}: .*certificate`));
    expect(failure!.message).not.toContain(PASSWORD);
    expect(connections).toBe(1);
    expect(handshakes).toBe(0);
    expect(received).toEqual([]);
  });

  it.skipIf(!canTrust)('the certificate is checked: with its CA among the trusted ones the step needs no insecure:', async () => {
    const r = await trustingTheCa(() => run({ url: `rediss://default:{{REDIS_PASSWORD}}@127.0.0.1:${port}`, command: 'PING' }));
    expect(r.body.reply).toBe('PONG');
    expect(received).toEqual([['AUTH', 'default', PASSWORD], ['PING']]);
    // and it is untrusted again afterwards
    await expect(run({ url: `rediss://127.0.0.1:${port}`, command: 'PING' })).rejects.toMatchObject({ kind: 'NetworkError' });
  });

  it('a CA added in Settings (Certificates: extra CA) is trusted by the step, and no longer once it is removed', async () => {
    setTlsTrust({ extraCa: CA });
    try {
      const r = await run({ url: `rediss://default:{{REDIS_PASSWORD}}@127.0.0.1:${port}`, command: 'PING' });
      expect(r.body.reply).toBe('PONG');
    } finally {
      setTlsTrust({});
    }
    await expect(run({ url: `rediss://127.0.0.1:${port}`, command: 'PING' })).rejects.toMatchObject({ kind: 'NetworkError' });
  });
});
