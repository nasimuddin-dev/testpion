import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { fakeServices, tempDir } from '../helpers.js';
import { Tracer } from '../../packages/core/src/index.js';
import { ensureRootCertificate, leafSigner } from '../../packages/core/src/debugger/certificate.js';
import { natsSampler } from '../../packages/core/src/samplers/nats.js';

/*
 * NATS over TLS: the server says INFO in the clear, then both sides start TLS on the same connection (tls:// in the
 * url, or tls_required in the INFO). The certificate is the test-only one of tests/fixtures/tls (for 127.0.0.1, signed
 * by a CA this computer does not trust). The step's only TLS option is `insecure`.
 */
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const CA = pem('ca.crt');
const SERVER = { key: pem('server.key'), cert: pem('server.crt') };
// (Node 22.19 / 24.5 and later can add a CA for the process: the only way this client trusts a private one)
const trust = tls as unknown as { setDefaultCACertificates?: (certs: string[]) => void; getCACertificates?: (type?: string) => string[] };
const canTrust = typeof trust.setDefaultCACertificates === 'function' && typeof trust.getCACertificates === 'function';
async function trusting<T>(ca: string, fn: () => Promise<T>): Promise<T> {
  const before = trust.getCACertificates!('default');
  trust.setDefaultCACertificates!([...before, ca]);
  try {
    return await fn();
  } finally {
    trust.setDefaultCACertificates!(before);
  }
}

const PASSWORD = 'correct-horse-battery';

/** The connection as a stream that keeps every byte that came on it as it came (before TLS reads it). */
function tapped(s: Socket, raw: Buffer[]): Duplex {
  const d = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      if (s.destroyed) return done();
      s.write(chunk, () => done());
    },
    final(done) {
      s.end();
      done();
    },
  });
  s.on('data', (c) => {
    raw.push(c);
    d.push(c);
  });
  s.on('end', () => d.push(null));
  s.on('close', () => d.destroy());
  d.on('error', () => undefined);
  return d;
}

interface Op {
  op: string;
  rest: string;
  connect?: Record<string, unknown>;
  payload?: string;
}
interface FakeNats {
  port: number;
  /** What came through TLS, read as NATS. */
  ops: Op[];
  /** Every byte that came on the wire. */
  raw: Buffer[];
  handshakes: number;
}
interface Options {
  /** What the INFO says about TLS. */
  tlsRequired?: boolean;
  /** Bytes sent in the clear right after the INFO, in the same packet. */
  afterInfo?: string;
  certificate?: { key: string; cert: string };
  /** Answer nothing once TLS is on. */
  silent?: boolean;
}

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((ok) => s.close(ok))));
});

async function natsServer(o: Options = {}): Promise<FakeNats> {
  const me: FakeNats = { port: 0, ops: [], raw: [], handshakes: 0 };
  const context = tls.createSecureContext(o.certificate ?? SERVER);
  const server = createServer((plain) => {
    sockets.add(plain);
    plain.on('error', () => undefined);
    plain.write(
      `INFO ${JSON.stringify({ server_id: 'FAKE', version: '2.10.0', proto: 1, headers: true, max_payload: 1048576, auth_required: true, tls_required: o.tlsRequired ?? true })}\r\n${o.afterInfo ?? ''}`,
    );
    const s = new tls.TLSSocket(tapped(plain, me.raw), { isServer: true, secureContext: context });
    s.on('error', () => undefined);
    s.on('secure', () => me.handshakes++);
    let buf: Buffer = Buffer.alloc(0);
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const eol = buf.indexOf('\r\n');
        if (eol < 0) return;
        const line = buf.toString('utf8', 0, eol);
        const op = line.split(' ')[0]!.toUpperCase();
        const rest = line.slice(op.length + 1);
        if (op === 'PUB') {
          const size = Number(rest.split(' ').pop());
          if (buf.length < eol + 2 + size + 2) return;
          me.ops.push({ op, rest, payload: buf.toString('utf8', eol + 2, eol + 2 + size) });
          buf = buf.subarray(eol + 2 + size + 2);
          continue;
        }
        buf = buf.subarray(eol + 2);
        if (op === 'CONNECT') {
          const connect = JSON.parse(rest) as Record<string, unknown>;
          me.ops.push({ op, rest: '', connect });
          if (connect.pass !== PASSWORD && !o.silent) return void s.end(`-ERR 'Authorization Violation'\r\n`);
        } else {
          me.ops.push({ op, rest });
          if (op === 'PING' && !o.silent) s.write('PONG\r\n');
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  me.port = (server.address() as AddressInfo).port;
  return me;
}

async function run(raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number } = {}) {
  const svc = fakeServices({ vars: o.vars ?? { NATS_PASSWORD: PASSWORD }, timeoutMs: 5000 });
  const tracer = new Tracer('t', svc.redactor);
  const test = { name: 'step', type: 'nats', ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...natsSampler.read(raw, 'in t.yaml') };
  const result = await natsSampler.run(test as never, svc.vars, svc, tracer.start('step', 'internal'), new AbortController().signal);
  return { ...result, body: result.ctx.body as Record<string, unknown> };
}
const failureOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error & { kind?: string }) => e,
  );
const publish = { subject: 'orders.new', data: 'hello' };
/** Nothing of the sign-in or the message crossed the wire as it is. */
const nothingInTheClear = (n: FakeNats) => {
  const wire = Buffer.concat(n.raw);
  for (const text of [PASSWORD, 'CONNECT', 'orders.new']) expect(wire.includes(text)).toBe(false);
};

describe('nats steps over TLS', () => {
  it('tls:// starts TLS after the INFO: the sign-in and the message go through it', async () => {
    const n = await natsServer();
    const r = await run({ url: `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, insecure: true, publish });
    expect(r.metadata).toMatchObject({ tls: true });
    expect(n.handshakes).toBe(1);
    expect(n.ops.map((x) => x.op)).toEqual(['CONNECT', 'PING', 'PUB', 'PING']);
    expect(n.ops[0]!.connect).toMatchObject({ user: 'tester', pass: PASSWORD, tls_required: true });
    expect(n.ops[2]).toMatchObject({ rest: 'orders.new 5', payload: 'hello' });
    // (the first byte of the client is a TLS handshake record)
    expect(n.raw[0]![0]).toBe(0x16);
    nothingInTheClear(n);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('nats:// is upgraded when the INFO says tls_required', async () => {
    const n = await natsServer({ tlsRequired: true });
    const r = await run({ url: `nats://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, insecure: true, publish });
    expect(r.metadata).toMatchObject({ tls: true });
    expect(n.ops[0]!.connect).toMatchObject({ pass: PASSWORD, tls_required: true });
    expect(n.ops.map((x) => x.op)).toContain('PUB');
    nothingInTheClear(n);
  });

  it('tls:// (and tls: true) start TLS even when the INFO does not ask for it', async () => {
    for (const step of [{ url: (p: number) => `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${p}` }, { url: (p: number) => `nats://tester:{{NATS_PASSWORD}}@127.0.0.1:${p}`, tls: true }]) {
      const n = await natsServer({ tlsRequired: false });
      const r = await run({ ...step, url: step.url(n.port), insecure: true, publish });
      expect(r.metadata).toMatchObject({ tls: true });
      expect(n.handshakes).toBe(1);
      nothingInTheClear(n);
    }
  });

  it('a certificate that is not trusted ends the step before the sign-in, for tls:// and for the upgrade', async () => {
    for (const scheme of ['tls', 'nats']) {
      const n = await natsServer({ tlsRequired: true });
      const failure = await failureOf(run({ url: `${scheme}://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, publish }));
      expect(failure).toMatchObject({ kind: 'NetworkError' });
      expect(failure!.message).toMatch(new RegExp(`^${scheme}://127\\.0\\.0\\.1:${n.port}: .*certificate`));
      expect(failure!.message).not.toContain(PASSWORD);
      expect(n.handshakes).toBe(0);
      expect(n.ops).toEqual([]);
      nothingInTheClear(n);
    }
  });

  it.skipIf(!canTrust)('the certificate is checked: with its CA among the trusted ones the step needs no insecure:', async () => {
    const n = await natsServer();
    const r = await trusting(CA, () => run({ url: `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, publish }));
    expect(r.metadata).toMatchObject({ tls: true });
    expect(n.ops.map((x) => x.op)).toEqual(['CONNECT', 'PING', 'PUB', 'PING']);
  });

  it('what came in the clear after the INFO is not read as if TLS covered it', async () => {
    // two PONGs slipped in before TLS would stand for the server's answers to the sign-in and to the message: the step
    // would say it published to a server that confirmed nothing. They are dropped: the step waits for the real answer.
    const n = await natsServer({ afterInfo: 'PONG\r\nPONG\r\n', silent: true });
    const failure = await failureOf(run({ url: `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, insecure: true, publish }, { timeoutMs: 1000 }));
    expect(failure).toMatchObject({ kind: 'TimeoutError' });
    expect(failure!.message).toMatch(/did not answer the sign-in \(CONNECT\) within 1000 ms/);
    expect(n.ops.map((x) => x.op)).toEqual(['CONNECT', 'PING']);
    nothingInTheClear(n);
  });
});

describe.skipIf(!canTrust)('nats steps over TLS: the certificate is checked against the address of the url', () => {
  // a CA of this test and two certificates of it: one for the address 127.0.0.1 only, one for the name localhost only
  const dir = tempDir('tp-nats-tls-');
  afterAll(() => dir.cleanup());
  const root = ensureRootCertificate(dir.dir);
  const sign = leafSigner(root);

  it('a certificate for the address of the url is accepted', async () => {
    const n = await natsServer({ certificate: sign('127.0.0.1') });
    const r = await trusting(root.certPem, () => run({ url: `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, publish }));
    expect(r.metadata).toMatchObject({ tls: true });
    expect(n.handshakes).toBe(1);
  });

  it('a certificate for another name is refused, before the sign-in', async () => {
    const n = await natsServer({ certificate: sign('localhost') });
    const failure = await trusting(root.certPem, () => failureOf(run({ url: `tls://tester:{{NATS_PASSWORD}}@127.0.0.1:${n.port}`, publish })));
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(/127\.0\.0\.1 is not in the cert's list/);
    expect(n.ops).toEqual([]);
    nothingInTheClear(n);
  });
});
