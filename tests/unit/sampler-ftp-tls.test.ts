import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { fakeServices, tempDir } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { ensureRootCertificate, leafSigner } from '../../packages/core/src/debugger/certificate.js';
import { ftpSampler } from '../../packages/core/src/samplers/ftp.js';

/*
 * FTP over TLS as the client does it: explicit TLS (AUTH TLS on the plain control connection, then PBSZ 0 and PROT P, so
 * every data connection is TLS too). ftps:// and tls: true mean the same. The certificate is the test-only one of
 * tests/fixtures/tls (for localhost and 127.0.0.1, signed by a CA this computer does not trust). The step's only TLS
 * option is `insecure`.
 */
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const CA = pem('ca.crt');
const SERVER = { key: pem('server.key'), cert: pem('server.crt') };
// (signed by the same CA, but for another name: not a certificate of 127.0.0.1)
const OTHER = { key: pem('client.key'), cert: pem('client.crt') };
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

const PASSWORD = 's3cret-pw';
const HELLO = 'hello, wörld, through TLS\n';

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

interface FakeFtps {
  port: number;
  /** The commands that came in the clear, and those that came through TLS. */
  clear: string[];
  secured: string[];
  /** Every byte that came on the control connection once TLS was agreed, and on the data connections. */
  controlWire: Buffer[];
  dataWire: Buffer[];
  /** Data connections whose TLS handshake finished. */
  dataHandshakes: number;
  /** For each of them: whether it took up the TLS session of the control connection, and the TLS version. */
  dataSessions: Array<{ reused: boolean; protocol: string | null }>;
  files: Map<string, Buffer>;
  close(): Promise<void>;
}
interface Options {
  /** The certificate of the control connection, and of the data connections (default: the server's). */
  control?: { key: string; cert: string };
  data?: { key: string; cert: string };
  /** The answer to AUTH TLS (default 234) and to PROT P (default 200). */
  auth?: string;
  prot?: string;
  /** Bytes sent in the clear right after the answer to AUTH TLS, in the same packet. */
  afterAuth?: string;
  /** The highest TLS version the server speaks (default: the newest). */
  maxVersion?: 'TLSv1.2' | 'TLSv1.3';
  /** Implicit TLS: the control connection is TLS from its first byte, and AUTH is not known. */
  implicit?: boolean;
}

async function startFtps(o: Options = {}): Promise<FakeFtps> {
  const controlContext = tls.createSecureContext({ ...(o.control ?? SERVER), ...(o.maxVersion ? { maxVersion: o.maxVersion } : {}) });
  // (one context for both when they have one certificate, as a server has: a session of the control connection is known on the data connection)
  const dataContext = o.data ? tls.createSecureContext(o.data) : controlContext;
  const sockets = new Set<Socket>();
  const servers = new Set<Server>();
  const me: FakeFtps = {
    port: 0,
    clear: [],
    secured: [],
    controlWire: [],
    dataWire: [],
    dataHandshakes: 0,
    dataSessions: [],
    files: new Map([['hello.txt', Buffer.from(HELLO)]]),
    close: async () => {
      for (const s of sockets) s.destroy();
      for (const d of servers) d.close();
      await new Promise((ok) => server.close(ok));
    },
  };
  const keep = (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  };
  const server = createServer((plain) => {
    keep(plain);
    let c: Duplex = plain;
    let isSecure = false;
    let protect = false;
    let data: Promise<Duplex> | undefined;
    const say = (text: string) => c.write(`${text}\r\n`);
    const passive = async (): Promise<number> => {
      const d = createServer();
      servers.add(d);
      await new Promise<void>((ok) => d.listen(0, '127.0.0.1', ok));
      data = new Promise<Duplex>((ok) =>
        d.once('connection', (s) => {
          keep(s);
          d.close();
          servers.delete(d);
          if (!protect) {
            s.on('data', (x) => me.dataWire.push(x));
            return ok(s);
          }
          const t = new tls.TLSSocket(tapped(s, me.dataWire), { isServer: true, secureContext: dataContext });
          t.on('error', () => undefined);
          t.on('secure', () => {
            me.dataHandshakes++;
            me.dataSessions.push({ reused: t.isSessionReused(), protocol: t.getProtocol() });
          });
          ok(t);
        }),
      );
      return (d.address() as AddressInfo).port;
    };
    const handle = async (line: string): Promise<void> => {
      (isSecure ? me.secured : me.clear).push(line);
      const sp = line.indexOf(' ');
      const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      if (verb === 'AUTH') {
        if (o.auth) return void say(o.auth);
        plain.removeAllListeners('data');
        plain.write(`234 Go ahead\r\n${o.afterAuth ?? ''}`);
        const t = new tls.TLSSocket(tapped(plain, me.controlWire), { isServer: true, secureContext: controlContext });
        t.on('error', () => undefined);
        c = t;
        isSecure = true;
        read(t);
      } else if (verb === 'PBSZ') say('200 PBSZ=0');
      else if (verb === 'PROT') {
        if (o.prot) return void say(o.prot);
        protect = arg === 'P';
        say('200 Protection set');
      } else if (verb === 'USER') say('331 Password, please');
      else if (verb === 'PASS') say(arg === PASSWORD ? '230 Signed in' : '530 Login incorrect');
      else if (verb === 'TYPE') say('200 Type set');
      else if (verb === 'FEAT') say('502 Not implemented');
      else if (verb === 'EPSV') say(`229 Entering Extended Passive Mode (|||${await passive()}|)`);
      else if (verb === 'LIST') {
        const s = await data!;
        say('150 Here it comes');
        s.end('-rw-r--r--   1 ada  staff        27 Jan  2 03:04 hello.txt\r\n');
        say('226 Done');
      } else if (verb === 'RETR') {
        const f = me.files.get(arg);
        if (!f) return void say(`550 ${arg}: No such file`);
        const s = await data!;
        say('150 Opening');
        s.end(f);
        say('226 Transfer complete');
      } else if (verb === 'STOR') {
        const s = await data!;
        say('150 Send it');
        const parts: Buffer[] = [];
        s.on('data', (d: Buffer) => parts.push(d));
        await new Promise((ok) => s.once('end', ok));
        me.files.set(arg, Buffer.concat(parts));
        s.end();
        say('226 Stored');
      } else if (verb === 'QUIT') c.end('221 Bye\r\n');
      else say('500 Unknown command');
    };
    let chain = Promise.resolve();
    const read = (from: Duplex) => {
      let buf = '';
      from.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        for (let at = buf.indexOf('\r\n'); at >= 0; at = buf.indexOf('\r\n')) {
          const line = buf.slice(0, at);
          buf = buf.slice(at + 2);
          chain = chain.then(() => handle(line)).catch(() => undefined);
        }
      });
    };
    if (o.implicit) {
      const t = new tls.TLSSocket(tapped(plain, me.controlWire), { isServer: true, secureContext: controlContext });
      t.on('error', () => undefined);
      c = t;
      isSecure = true;
      read(t);
      t.write('220 FakeFTP ready\r\n');
      return;
    }
    read(plain);
    plain.write('220 FakeFTP ready\r\n');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  me.port = (server.address() as AddressInfo).port;
  return me;
}

let ftp: FakeFtps | undefined;
afterEach(async () => {
  await ftp?.close();
  ftp = undefined;
});

async function run(raw: Record<string, unknown>) {
  const svc = fakeServices({ timeoutMs: 5000, vars: { FTP_PASSWORD: PASSWORD } });
  const test = { name: 'step', type: 'ftp', ...ftpSampler.read(raw, 'in step "x"') };
  return ftpSampler.run(test as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), new AbortController().signal);
}
const failureOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error & { kind?: string }) => e,
  );
const url = (scheme = 'ftps') => `${scheme}://ada:{{FTP_PASSWORD}}@127.0.0.1:${ftp!.port}`;
const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks?.find((c) => !c.passed)?.message ?? '';
const NOT_ACCEPTED = /\(the certificate was not accepted; insecure: true skips the check, for development only\)/;
/** Neither the sign-in nor a file crossed the wire as it is. */
const nothingInTheClear = (f: FakeFtps, ...more: string[]) => {
  for (const wire of [Buffer.concat(f.controlWire), Buffer.concat(f.dataWire)]) for (const text of [PASSWORD, 'USER', 'PASS', ...more]) expect(wire.includes(text)).toBe(false);
  expect(f.clear.join('\n')).not.toMatch(/USER|PASS/);
};

describe('ftp steps over TLS (ftps://, tls: true)', () => {
  it('implicit: true is TLS from the first byte: no AUTH, the data connection is protected, nothing is in the clear', async () => {
    ftp = await startFtps({ implicit: true });
    const r = await run({ url: url(), implicit: true, insecure: true, get: 'hello.txt' });
    expect(r.ctx.body).toEqual({ text: HELLO, bytes: Buffer.byteLength(HELLO) });
    expect(ftp.clear).toEqual([]);
    expect(ftp.secured).toEqual(['PBSZ 0', 'PROT P', 'USER ada', `PASS ${PASSWORD}`, 'TYPE I', 'EPSV', 'RETR hello.txt', 'QUIT']);
    nothingInTheClear(ftp, HELLO.slice(0, 5));
    // the certificate is checked as with explicit TLS
    const refused = await run({ url: url(), implicit: true, get: 'hello.txt' }).then((x) => failed(x), (e: Error) => e.message);
    expect(refused).toMatch(/certificate/);
  });

  it('implicit without a port in the url goes to 990, and ftps://host:990 is implicit by itself', async () => {
    for (const raw of [{ url: 'ftps://127.0.0.1', implicit: true }, { url: 'ftp://ada:p@127.0.0.1/x', implicit: true }, { url: 'ftps://127.0.0.1:990' }]) {
      const e = await run({ ...raw, list: '' }).then((x) => `${String(x.input)} ${failed(x)}`, (x: Error) => x.message);
      expect(e).toContain('127.0.0.1:990');
    }
  });

  it('ftps:// asks for TLS first (AUTH TLS), protects the data connection (PBSZ 0, PROT P), then signs in and gets the file', async () => {
    ftp = await startFtps();
    const r = await run({ url: url(), insecure: true, get: 'hello.txt' });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ text: HELLO, bytes: Buffer.byteLength(HELLO) });
    expect(r.checks).toBeUndefined();
    expect(ftp.clear).toEqual(['AUTH TLS']);
    expect(ftp.secured).toEqual(['PBSZ 0', 'PROT P', 'USER ada', `PASS ${PASSWORD}`, 'TYPE I', 'EPSV', 'RETR hello.txt', 'QUIT']);
    expect(r.metadata).toMatchObject({ server: `ftps://127.0.0.1:${ftp.port}`, tls: true, code: 226, passive: 'EPSV' });
    expect(r.input).toBe(`ftps://127.0.0.1:${ftp.port} · ada · get hello.txt`);
    // the data connection was TLS: a handshake record first, and the file nowhere as it is
    expect(ftp.dataHandshakes).toBe(1);
    expect(ftp.dataWire[0]![0]).toBe(0x16);
    nothingInTheClear(ftp, 'hello, w');
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('tls: true on an ftp:// url is the same, for a file sent and for a listing', async () => {
    ftp = await startFtps();
    const put = await run({ url: url('ftp'), tls: true, insecure: true, put: { path: 'up.txt', content: 'sent through TLS' } });
    expect(put.ctx.body).toEqual({ path: 'up.txt', bytes: 16 });
    expect(put.metadata).toMatchObject({ server: `ftps://127.0.0.1:${ftp.port}`, tls: true });
    expect(ftp.files.get('up.txt')?.toString()).toBe('sent through TLS');
    expect(ftp.clear).toEqual(['AUTH TLS']);
    expect(ftp.dataHandshakes).toBe(1);
    nothingInTheClear(ftp, 'sent through');

    const list = await run({ url: url('ftp'), tls: true, insecure: true, list: '' });
    expect(list.ctx.body).toMatchObject({ entries: [{ name: 'hello.txt', type: 'file', size: 27 }] });
    expect(ftp.dataHandshakes).toBe(2);
    nothingInTheClear(ftp, 'hello.txt');
  });

  it('the data connection takes up the TLS session of the control connection, with TLS 1.3 and with TLS 1.2 (servers ask for it)', async () => {
    // (TLS 1.3 gives its session after the handshake; by the time of a transfer the control connection has it)
    ftp = await startFtps();
    const r = await run({ url: url(), insecure: true, get: 'hello.txt' });
    expect(r.ctx.body).toMatchObject({ text: HELLO });
    expect(ftp.dataSessions).toEqual([{ reused: true, protocol: 'TLSv1.3' }]);
    await ftp.close();
    ftp = await startFtps({ maxVersion: 'TLSv1.2' });
    const old = await run({ url: url(), insecure: true, put: { path: 'up.txt', content: 'x' } });
    expect(old.ctx.status).toBe(200);
    expect(ftp.dataSessions).toEqual([{ reused: true, protocol: 'TLSv1.2' }]);
  });

  it('a certificate that is not trusted ends the step before the sign-in: nothing but AUTH TLS was sent', async () => {
    ftp = await startFtps();
    const failure = await failureOf(run({ url: url(), get: 'hello.txt' }));
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^ftps://127\\.0\\.0\\.1:${ftp.port}: .*certificate`));
    expect(failure!.message).toMatch(NOT_ACCEPTED);
    expect(failure!.message).not.toContain(PASSWORD);
    expect(ftp.clear).toEqual(['AUTH TLS']);
    expect(ftp.secured).toEqual([]);
    nothingInTheClear(ftp);
  });

  it('a server that refuses AUTH TLS fails the step: the sign-in is never sent in the clear instead', async () => {
    ftp = await startFtps({ auth: '502 AUTH not understood' });
    const r = await run({ url: url(), insecure: true, get: 'hello.txt' });
    expect(r.ctx.status).toBe(502);
    expect(failed(r)).toMatch(/TLS \(AUTH TLS\) was refused by ftps:\/\/127\.0\.0\.1:\d+: 502 AUTH not understood/);
    expect(ftp.clear).toEqual(['AUTH TLS', 'QUIT']);
    expect(ftp.secured).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('a server that will not protect the data connection (PROT P) fails the step before the sign-in', async () => {
    ftp = await startFtps({ prot: '536 Protection level not supported' });
    const r = await run({ url: url(), insecure: true, get: 'hello.txt' });
    expect(r.ctx.status).toBe(536);
    expect(failed(r)).toMatch(/TLS for the data connection \(PROT P\) was refused/);
    expect(ftp.clear).toEqual(['AUTH TLS']);
    expect(ftp.secured).toEqual(['PBSZ 0', 'PROT P', 'QUIT']);
  });

  it('what came in the clear after the answer to AUTH TLS is not read as if TLS covered it', async () => {
    // answers slipped in before TLS would stand for the server's answers to PBSZ, PROT and the sign-in
    ftp = await startFtps({ afterAuth: '200 injected\r\n200 injected\r\n230 injected\r\n' });
    const failure = await failureOf(run({ url: url(), insecure: true, get: 'hello.txt' }));
    expect(failure).toMatchObject({ kind: 'ProtocolError' });
    expect(failure!.message).toMatch(/sent more after agreeing to TLS, before TLS began/);
    expect(ftp.clear).toEqual(['AUTH TLS']);
    expect(ftp.secured).toEqual([]);
    nothingInTheClear(ftp);
  });
});

describe.skipIf(!canTrust)('ftp steps over TLS: the certificate is checked', () => {
  it('with its CA among the trusted ones the step needs no insecure:, for the control and the data connection', async () => {
    ftp = await startFtps();
    const r = await trusting(CA, () => run({ url: url(), get: 'hello.txt' }));
    expect(r.ctx.body).toEqual({ text: HELLO, bytes: Buffer.byteLength(HELLO) });
    expect(ftp.dataHandshakes).toBe(1);
    // and it is untrusted again afterwards
    await expect(run({ url: url(), get: 'hello.txt' })).rejects.toMatchObject({ kind: 'NetworkError' });
  });

  it('the data connection has its own check: a certificate for another name there fails the transfer', async () => {
    ftp = await startFtps({ data: OTHER });
    const failure = await trusting(CA, () => failureOf(run({ url: url(), get: 'hello.txt' })));
    expect(failure).toMatchObject({ kind: 'NetworkError' });
    expect(failure!.message).toMatch(new RegExp(`^ftps://127\\.0\\.0\\.1:${ftp.port} \\(data\\): `));
    expect(failure!.message).toMatch(NOT_ACCEPTED);
    expect(failure!.message).not.toContain('hello, w');
    expect(ftp.dataHandshakes).toBe(0);
    // (with insecure: true the same server is read)
    const r = await run({ url: url(), insecure: true, get: 'hello.txt' });
    expect(r.ctx.body).toMatchObject({ text: HELLO });
  });

  describe('against the address of the url', () => {
    // a CA of this test and two certificates of it: one for the address 127.0.0.1 only, one for the name localhost only
    const dir = tempDir('tp-ftp-tls-');
    afterAll(() => dir.cleanup());
    const root = ensureRootCertificate(dir.dir);
    const sign = leafSigner(root);

    it('a certificate for the address of the url is accepted on the control and the data connection', async () => {
      ftp = await startFtps({ control: sign('127.0.0.1') });
      const r = await trusting(root.certPem, () => run({ url: url(), get: 'hello.txt' }));
      expect(r.ctx.body).toMatchObject({ text: HELLO });
      expect(ftp.dataHandshakes).toBe(1);
    });

    it('a certificate for another name is refused, on the control connection and on the data connection', async () => {
      ftp = await startFtps({ control: sign('localhost') });
      const failure = await trusting(root.certPem, () => failureOf(run({ url: url(), get: 'hello.txt' })));
      expect(failure).toMatchObject({ kind: 'NetworkError' });
      expect(failure!.message).toMatch(NOT_ACCEPTED);
      expect(ftp.secured).toEqual([]);
      await ftp.close();

      ftp = await startFtps({ control: sign('127.0.0.1'), data: sign('localhost') });
      const onData = await trusting(root.certPem, () => failureOf(run({ url: url(), get: 'hello.txt' })));
      expect(onData).toMatchObject({ kind: 'NetworkError' });
      expect(onData!.message).toMatch(/\(data\): .*127\.0\.0\.1/);
      expect(ftp.dataHandshakes).toBe(0);
    });
  });
});
