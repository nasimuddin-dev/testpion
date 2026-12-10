import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { fakeServices, tempDir, waitFor } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { ensureRootCertificate, leafSigner } from '../../packages/core/src/debugger/certificate.js';
import { ldapSampler } from '../../packages/core/src/samplers/ldap.js';

/*
 * LDAP over TLS: ldaps:// (TLS from the start) and startTls: true (the StartTLS operation on an ldap:// connection, then
 * TLS on the same connection, before the bind). The certificate is the test-only one of tests/fixtures/tls (for
 * localhost and 127.0.0.1, signed by a CA this computer does not trust). The step's only TLS option is `insecure`.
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

/* A BER reader and writer of the test's own (not the client's ber.ts), as in sampler-ldap.test.ts. */
interface Tlv {
  tag: number;
  value: Buffer;
  kids: Tlv[];
}
function dec(buf: Buffer, at = 0): { tlv: Tlv; end: number } | undefined {
  if (buf.length < at + 2) return undefined;
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let p = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (buf.length < p + n) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!;
  }
  if (buf.length < p + len) return undefined;
  const value = buf.subarray(p, p + len);
  const kids: Tlv[] = [];
  if (tag & 0x20)
    for (let q = 0; q < value.length;) {
      const k = dec(value, q)!;
      kids.push(k.tlv);
      q = k.end;
    }
  return { tlv: { tag, value, kids }, end: p + len };
}
const enc = (tag: number, ...parts: Buffer[]): Buffer => {
  const c = Buffer.concat(parts);
  const l = c.length < 128 ? [c.length] : c.length < 256 ? [0x81, c.length] : [0x82, c.length >> 8, c.length & 255];
  return Buffer.concat([Buffer.from([tag, ...l]), c]);
};
const str = (s: string | Buffer, tag = 0x04) => enc(tag, Buffer.from(s));
const int = (n: number, tag = 0x02) => enc(tag, Buffer.from([n]));
const num = (t: Tlv) => t.value.readIntBE(0, t.value.length);
const txt = (t: Tlv) => t.value.toString('utf8');
const resultMsg = (id: number, tag: number, code: number, diag = '') => enc(0x30, int(id), enc(tag, int(code, 0x0a), str(''), str(diag)));

const ADMIN = 'cn=admin,dc=example,dc=org';
const PASSWORD = 's3cret-pw';
const START_TLS = '1.3.6.1.4.1.1466.20037';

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

interface Seen {
  op: string;
  /** Whether it came through TLS. */
  secured: boolean;
  [k: string]: unknown;
}
interface FakeLdap {
  port: number;
  seen: Seen[];
  /** TLS handshakes that finished. */
  handshakes: number;
  /** Every byte that came once StartTLS was agreed (ldap://). */
  wire: Buffer[];
  close(): Promise<void>;
}
interface Options {
  /** TLS from the start (ldaps://). */
  ldaps?: boolean;
  certificate?: { key: string; cert: string };
  /** The result code of StartTLS when the server refuses it. */
  refuseStartTls?: number;
  /** Bytes sent in the clear right after the answer to StartTLS, in the same packet. */
  afterStartTls?: Buffer;
}

async function startLdap(o: Options = {}): Promise<FakeLdap> {
  const certificate = o.certificate ?? SERVER;
  const context = tls.createSecureContext(certificate);
  const sockets = new Set<Socket>();
  const me: FakeLdap = {
    port: 0,
    seen: [],
    handshakes: 0,
    wire: [],
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((ok) => server.close(ok));
    },
  };
  const serve = (c: Duplex, secured: boolean, plain?: Socket): void => {
    let buf: Buffer = Buffer.alloc(0);
    c.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (let got = dec(buf); got; got = dec(buf)) {
        buf = buf.subarray(got.end);
        const id = num(got.tlv.kids[0]!);
        const op = got.tlv.kids[1]!;
        const k = op.kids;
        if (op.tag === 0x42) me.seen.push({ op: 'unbind', secured });
        else if (op.tag === 0x60) {
          me.seen.push({ op: 'bind', secured, dn: txt(k[1]!), password: txt(k[2]!) });
          c.write(txt(k[1]!) === ADMIN && txt(k[2]!) === PASSWORD ? resultMsg(id, 0x61, 0) : resultMsg(id, 0x61, 49, 'wrong password'));
        } else if (op.tag === 0x63) {
          me.seen.push({ op: 'search', secured, base: txt(k[0]!) });
          c.write(Buffer.concat([enc(0x30, int(id), enc(0x64, str('uid=jo,ou=people,dc=example,dc=org'), enc(0x30, enc(0x30, str('cn'), enc(0x31, str('Jo')))))), resultMsg(id, 0x65, 0)]));
        } else if (op.tag === 0x77) {
          me.seen.push({ op: 'extended', secured, name: txt(k[0]!), nameTag: k[0]!.tag });
          if (!plain || secured || txt(k[0]!) !== START_TLS || o.refuseStartTls !== undefined) {
            c.write(resultMsg(id, 0x78, o.refuseStartTls ?? 2, 'StartTLS is not offered here'));
            continue;
          }
          // yes, and from here on the same connection is read through TLS
          plain.removeAllListeners('data');
          plain.write(Buffer.concat([resultMsg(id, 0x78, 0), o.afterStartTls ?? Buffer.alloc(0)]));
          const t = new tls.TLSSocket(tapped(plain, me.wire), { isServer: true, secureContext: context });
          t.on('error', () => undefined);
          t.on('secure', () => me.handshakes++);
          serve(t, true);
          return;
        } else me.seen.push({ op: 'unknown', secured, tag: op.tag });
      }
    });
  };
  const keep = (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  };
  let server: Server;
  if (o.ldaps) {
    server = tls.createServer(certificate, (s) => {
      me.handshakes++;
      serve(s, true);
    });
    server.on('connection', keep);
    server.on('tlsClientError', () => undefined);
  } else
    server = createServer((s) => {
      keep(s);
      serve(s, false, s);
    });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  me.port = (server.address() as AddressInfo).port;
  return me;
}

let ldap: FakeLdap | undefined;
afterEach(async () => {
  await ldap?.close();
  ldap = undefined;
});

async function run(raw: Record<string, unknown>, vars: Record<string, string> = { LDAP_PASSWORD: PASSWORD }) {
  const svc = fakeServices({ timeoutMs: 5000, vars });
  const test = { name: 'step', type: 'ldap', ...ldapSampler.read(raw, 'in step "x"') };
  return ldapSampler.run(test as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), new AbortController().signal);
}
const failureOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error & { kind?: string }) => e,
  );
const url = (scheme = 'ldap') => `${scheme}://127.0.0.1:${ldap!.port}`;
const bind = { dn: ADMIN, password: '{{LDAP_PASSWORD}}' };
const search = { base: 'ou=people,dc=example,dc=org', filter: '(uid=jo)' };
const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks?.find((c) => !c.passed)?.message ?? '';
const ops = () => ldap!.seen.map((s) => `${s.secured ? 'tls' : 'clear'} ${s.op}`);
const unbound = () => waitFor(() => ldap!.seen.some((s) => s.op === 'unbind'), 5000, 'the unbind');
const NOT_ACCEPTED = /\(the certificate was not accepted; insecure: true skips the check, for development only\)/;
/** Neither the bind nor the search crossed the wire as it is. */
const nothingInTheClear = (l: FakeLdap, password = PASSWORD) => {
  const wire = Buffer.concat(l.wire);
  for (const text of [password, ADMIN, 'ou=people']) expect(wire.includes(text)).toBe(false);
  expect(l.seen.filter((s) => !s.secured && s.op !== 'extended' && s.op !== 'unbind')).toEqual([]);
};

describe('ldap steps over TLS: ldaps://', () => {
  it('ldaps:// with insecure: true binds and searches through TLS', async () => {
    ldap = await startLdap({ ldaps: true });
    const r = await run({ url: url('ldaps'), insecure: true, bind, search });
    expect(r.ctx.status).toBe(200);
    expect(r.checks).toBeUndefined();
    expect((r.ctx.body as { entries: unknown[] }).entries).toEqual([{ dn: 'uid=jo,ou=people,dc=example,dc=org', attributes: { cn: ['Jo'] } }]);
    expect(r.metadata).toMatchObject({ server: `ldaps://127.0.0.1:${ldap.port}`, tls: true });
    await unbound();
    expect(ops()).toEqual(['tls bind', 'tls search', 'tls unbind']);
    expect(ldap.seen[0]).toMatchObject({ dn: ADMIN, password: PASSWORD });
    expect(ldap.handshakes).toBe(1);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('a certificate that is not trusted ends the step before the bind', async () => {
    ldap = await startLdap({ ldaps: true });
    const failure = await failureOf(run({ url: url('ldaps'), bind, search }));
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^ldaps://127\\.0\\.0\\.1:${ldap.port}: .*certificate`));
    expect(failure!.message).toMatch(NOT_ACCEPTED);
    expect(failure!.message).not.toContain(PASSWORD);
    expect(ldap.handshakes).toBe(0);
    expect(ldap.seen).toEqual([]);
  });
});

describe('ldap steps over TLS: startTls: true', () => {
  it('asks for StartTLS first, then binds and searches through TLS on the same connection', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), startTls: true, insecure: true, bind, search });
    expect(r.ctx.status).toBe(200);
    expect(r.checks).toBeUndefined();
    expect((r.ctx.body as { entries: unknown[] }).entries).toHaveLength(1);
    expect(r.metadata).toMatchObject({ server: `ldap://127.0.0.1:${ldap.port}`, tls: true });
    await unbound();
    expect(ops()).toEqual(['clear extended', 'tls bind', 'tls search', 'tls unbind']);
    // (the name of the operation, as the [0] of an extended request)
    expect(ldap.seen[0]).toMatchObject({ name: START_TLS, nameTag: 0x80 });
    expect(ldap.seen[1]).toMatchObject({ dn: ADMIN, password: PASSWORD });
    expect(ldap.handshakes).toBe(1);
    // the first byte after StartTLS is a TLS handshake record
    expect(ldap.wire[0]![0]).toBe(0x16);
    nothingInTheClear(ldap);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('a certificate that is not trusted ends the step before the bind: nothing but StartTLS was sent', async () => {
    ldap = await startLdap();
    const failure = await failureOf(run({ url: url(), startTls: true, bind, search }));
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^ldap://127\\.0\\.0\\.1:${ldap.port}: .*certificate`));
    expect(failure!.message).toMatch(NOT_ACCEPTED);
    expect(failure!.message).not.toContain(PASSWORD);
    expect(ldap.handshakes).toBe(0);
    expect(ops()).toEqual(['clear extended']);
    nothingInTheClear(ldap);
  });

  it('a server that refuses StartTLS fails the step: the bind is never sent in the clear instead', async () => {
    ldap = await startLdap({ refuseStartTls: 52 });
    const r = await run({ url: url(), startTls: true, insecure: true, bind, search });
    expect(r.checks?.length).toBe(1);
    expect(failed(r)).toMatch(/StartTLS/);
    expect(failed(r)).toMatch(/unavailable/);
    await unbound();
    expect(ops()).toEqual(['clear extended', 'clear unbind']);
    expect(ldap.handshakes).toBe(0);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('what came in the clear after the answer to StartTLS is not read as if TLS covered it', async () => {
    // a "bind succeeded" slipped in before TLS would stand for the server's answer: a wrong password would pass
    ldap = await startLdap({ afterStartTls: resultMsg(2, 0x61, 0) });
    const failure = await failureOf(run({ url: url(), startTls: true, insecure: true, bind }, { LDAP_PASSWORD: 'not-the-password' }));
    expect(failure).toMatchObject({ kind: 'ProtocolError' });
    expect(failure!.message).toMatch(/sent more after agreeing to TLS, before TLS began/);
    expect(failure!.message).not.toContain('not-the-password');
    expect(ops()).toEqual(['clear extended']);
    nothingInTheClear(ldap, 'not-the-password');
  });
});

describe.skipIf(!canTrust)('ldap steps over TLS: the certificate is checked', () => {
  it('with its CA among the trusted ones the step needs no insecure:, for ldaps:// and for StartTLS', async () => {
    ldap = await startLdap({ ldaps: true });
    const direct = await trusting(CA, () => run({ url: url('ldaps'), bind, search }));
    expect(direct.ctx.status).toBe(200);
    // and it is untrusted again afterwards
    await expect(run({ url: url('ldaps'), bind, search })).rejects.toMatchObject({ kind: 'NetworkError' });
    await ldap.close();

    ldap = await startLdap();
    const upgraded = await trusting(CA, () => run({ url: url(), startTls: true, bind, search }));
    expect(upgraded.ctx.status).toBe(200);
    expect(ldap.handshakes).toBe(1);
    nothingInTheClear(ldap);
  });

  describe('against the address of the url', () => {
    // a CA of this test and two certificates of it: one for the address 127.0.0.1 only, one for the name localhost only
    const dir = tempDir('tp-ldap-tls-');
    afterAll(() => dir.cleanup());
    const root = ensureRootCertificate(dir.dir);
    const sign = leafSigner(root);

    for (const ldaps of [true, false]) {
      const how = ldaps ? 'ldaps://' : 'StartTLS';
      const step = () => ({ url: url(ldaps ? 'ldaps' : 'ldap'), ...(ldaps ? {} : { startTls: true }), bind, search });

      it(`${how}: a certificate for the address of the url is accepted`, async () => {
        ldap = await startLdap({ ldaps, certificate: sign('127.0.0.1') });
        const r = await trusting(root.certPem, () => run(step()));
        expect(r.ctx.status).toBe(200);
        expect(ldap.handshakes).toBe(1);
      });

      it(`${how}: a certificate for another name is refused, before the bind`, async () => {
        ldap = await startLdap({ ldaps, certificate: sign('localhost') });
        const failure = await trusting(root.certPem, () => failureOf(run(step())));
        expect(failure).toMatchObject({ kind: 'NetworkError' });
        expect(failure!.message).toMatch(/127\.0\.0\.1 is not in the cert's list/);
        expect(failure!.message).toMatch(NOT_ACCEPTED);
        expect(ldap.seen.filter((s) => s.op === 'bind')).toEqual([]);
      });
    }
  });
});
