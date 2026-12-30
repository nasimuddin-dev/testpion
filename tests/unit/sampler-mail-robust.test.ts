import { afterAll, describe, expect, it, vi } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as tls from 'node:tls';
import { fakeServices, tempDir } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { ensureRootCertificate, leafSigner } from '../../packages/core/src/debugger/certificate.js';
import { setDnsResolverForTests, setNetworkPolicy } from '../../packages/core/src/net/policy.js';
import { MailConn, mailSampler } from '../../packages/core/src/samplers/mail.js';
import { linksOf, parseHeaderParams, parseMessage } from '../../packages/core/src/samplers/mail-message.js';

/*
 * The mail step against messages and servers that are wrong, slow or hostile: a message is whatever somebody sent to the
 * mailbox, and a server is whatever answers on the port. (The step as it is meant to work: sampler-mail.test.ts.)
 */
const PASSWORD = 's3cret-pw!';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** What a server reads: lines that end with CRLF. */
class Wire {
  private buf = Buffer.alloc(0);
  private wake?: () => void;
  private closed = false;
  constructor(readonly s: Socket) {
    s.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake?.();
    });
    s.on('close', () => {
      this.closed = true;
      this.wake?.();
    });
    s.on('error', () => undefined);
  }
  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf('\r\n');
      if (i >= 0) {
        const l = this.buf.subarray(0, i).toString('utf8');
        this.buf = this.buf.subarray(i + 2);
        return l;
      }
      if (this.closed) throw new Error('closed');
      await new Promise<void>((ok) => (this.wake = ok));
    }
  }
  say(text: string | Buffer): void {
    if (!this.s.destroyed) this.s.write(text);
  }
}

// test-only certificates (tests/fixtures/tls), signed by a CA this computer does not trust
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const UNTRUSTED = { key: pem('server.key'), cert: pem('server.crt') };
/** The server's side of STARTTLS / STLS: the same connection, read through TLS from here on. */
const secured = (w: Wire, cert: { key: string; cert: string } = UNTRUSTED): Wire => {
  w.s.removeAllListeners('data');
  const t = new tls.TLSSocket(w.s, { isServer: true, ...cert });
  t.on('error', () => undefined);
  return new Wire(t);
};

const servers: Server[] = [];
const sockets = new Set<Socket>();
async function serve(handler: (w: Wire) => Promise<void>): Promise<number> {
  const server = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    void handler(new Wire(s)).catch(() => undefined);
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return (server.address() as AddressInfo).port;
}
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
});

/** A connection as the step opens it, without the step. */
const openConn = (port: number, timeoutMs: number) =>
  MailConn.open({ name: `imap://127.0.0.1:${port}`, host: '127.0.0.1', port, tls: false, tlsWith: {}, timeoutMs, signal: new AbortController().signal });

/** An IMAP server that says OK to everything, but for the commands `answer` knows (by their verb: LOGIN, UID STORE …). */
function imapServer(answer: (verb: string, tag: string, w: Wire) => string | undefined, o: { greeting?: string; seen?: string[]; starttls?: { key: string; cert: string } } = {}) {
  return async (first: Wire) => {
    let w = first;
    w.say(o.greeting ?? '* OK fake IMAP ready\r\n');
    for (;;) {
      const line = await w.line();
      const [tag, ...words] = line.split(' ');
      const verb = words
        .slice(0, words[0]?.toUpperCase() === 'UID' ? 2 : 1)
        .join(' ')
        .toUpperCase();
      o.seen?.push(verb);
      w.say(answer(verb, tag!, w) ?? `${tag} OK ${verb} completed\r\n`);
      if (verb === 'STARTTLS' && o.starttls) w = secured(w, o.starttls);
      if (verb === 'LOGOUT') return void w.s.end();
    }
  };
}

/** An SMTP server for one message; `o.auth` answers the sign-in (AUTH PLAIN's line, or the password line of AUTH LOGIN). */
function smtpServer(o: { offer?: string; auth?: (line: string) => string; starttls?: { key: string; cert: string }; seen?: string[] } = {}) {
  return async (first: Wire) => {
    let w = first;
    w.say('220 fake.example.com ESMTP\r\n');
    for (;;) {
      const line = await w.line();
      o.seen?.push(line);
      const verb = line.split(' ')[0]!.toUpperCase();
      if (verb === 'EHLO') w.say(`250-fake.example.com\r\n${o.starttls && !(w.s instanceof tls.TLSSocket) ? '250-STARTTLS\r\n' : ''}${o.offer ? `250-AUTH ${o.offer}\r\n` : ''}250 8BITMIME\r\n`);
      else if (line === 'STARTTLS' && o.starttls) {
        w.say('220 Ready to start TLS\r\n');
        w = secured(w, o.starttls);
      } else if (line.startsWith('AUTH PLAIN ')) w.say(o.auth!(line));
      else if (line === 'AUTH LOGIN') {
        w.say('334 VXNlcm5hbWU6\r\n');
        await w.line();
        w.say('334 UGFzc3dvcmQ6\r\n');
        w.say(o.auth!(await w.line()));
      } else if (verb === 'DATA') {
        w.say('354 go on\r\n');
        while ((await w.line()) !== '.');
        w.say('250 queued\r\n');
      } else if (verb === 'QUIT') {
        w.say('221 bye\r\n');
        return void w.s.end();
      } else w.say('250 ok\r\n');
    }
  };
}

const where = 'in test.yaml';
const svc = fakeServices({ timeoutMs: 5000, vars: { mailPassword: PASSWORD } });
const run = async (step: Record<string, unknown>) => {
  const test = { name: 'Mail', type: 'mail', ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}), ...mailSampler.read(step, where) };
  return mailSampler.run(test as never, svc.vars, svc, new Tracer('mail', svc.redactor).start('step', 'internal'), new AbortController().signal);
};
const body = (r: { ctx: { body: unknown } }) => r.ctx.body as Record<string, unknown>;
const send = { from: 'ada@example.com', to: 'bob@example.com', subject: 'Hi', text: 'Hello' };
const failureOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error) => e,
  );
const mail = (headers: string[], text = 'Hello') => Buffer.from([...headers, '', text, ''].join('\r\n'), 'latin1');

describe('mail step: a message nobody checked', () => {
  it('looks for links in a time that grows with the message, not with its square', () => {
    const t0 = performance.now();
    // each of these took a quadratic time: tags that never close, quotes that never close, punctuation without end
    expect(linksOf('', '<'.repeat(3_000_000))).toEqual([]);
    expect(linksOf('', 'href="'.repeat(500_000))).toEqual([]);
    expect(linksOf('', `<a href='https://a.example.com/x' ${'<'.repeat(100_000)}`)).toEqual(['https://a.example.com/x']);
    expect(linksOf(`See http://a.example.com/${'.'.repeat(200_000)} and http://b.example.com/y.`, '')).toEqual(['http://a.example.com/', 'http://b.example.com/y']);
    expect(linksOf(`http://c.example.com/${'.'.repeat(200_000)}x`, '')).toHaveLength(1);
    const m = parseMessage(mail(['Subject: big', 'Content-Type: text/html'], `<a href="https://first.example.com/">x</a>${'<'.repeat(4_000_000)}<a href="https://last.example.com/">y</a>`));
    expect(m.truncated).toBe(true);
    expect(m.html).toHaveLength(256 * 1024);
    // (links are looked for in the part that is kept)
    expect(m.links).toEqual(['https://first.example.com/']);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it('keeps a character reference that names no character as it is written', () => {
    expect(linksOf('', '<a href="https://x.example.com/?a=&#x110000;&amp;b=&#99999999;&amp;c=&#xD800;&amp;d=&#x41;&#66;">x</a>')).toEqual([
      'https://x.example.com/?a=&#x110000;&b=&#99999999;&c=&#xD800;&d=AB',
    ]);
    const m = parseMessage(mail(['Content-Type: text/html'], '<p>https://y.example.com/&#x7fffffff;z</p>'));
    expect(m.links).toEqual(['https://y.example.com/&#x7fffffff;z']);
  });

  it('reads headers and parameters that are named like parts of an object', () => {
    const p = parseHeaderParams('text/plain; constructor*=UTF-8\'\'made; __proto__*0="pro"; __proto__*1="to"; charset=utf-8; toString=x; constructor=plain');
    expect(p.value).toBe('text/plain');
    expect(Object.keys(p.params).sort()).toEqual(['__proto__', 'charset', 'constructor', 'tostring']);
    expect(p.params.charset).toBe('utf-8');
    expect(p.params.constructor).toBe('made');
    expect(Object.getOwnPropertyDescriptor(p.params, '__proto__')?.value).toBe('proto');
    const m = parseMessage(mail(['Constructor: built', 'Constructor: twice', '__proto__: p', 'Subject: s', "Content-Type: text/plain; constructor*=UTF-8''x; __proto__*0=y"]));
    expect(m.headers.constructor).toBe('built, twice');
    expect(Object.getOwnPropertyDescriptor(m.headers, '__proto__')?.value).toBe('p');
    expect(m.subject).toBe('s');
    expect(m.text).toBe('Hello\r\n');
    expect(JSON.parse(JSON.stringify(m)).headers.subject).toBe('s');
  });

  it('splits the addresses as they are written: a comma inside an encoded name belongs to the name', () => {
    const m = parseMessage(
      mail([
        'To: =?UTF-8?Q?Doe=2C_John?= <john@example.org>,',
        ` =?UTF-8?B?${b64('Zoë; Ångström')}?= <zoe@example.org>, plain@example.org`,
        'Cc: =?UTF-8?Q?A=2C_B?= <ab@example.org>',
        'Cc: c@example.org',
      ]),
    );
    expect(m.to).toEqual(['Doe, John <john@example.org>', 'Zoë; Ångström <zoe@example.org>', 'plain@example.org']);
    expect(m.cc).toEqual(['A, B <ab@example.org>', 'c@example.org']);
    // (the header itself is still the whole decoded line)
    expect(m.headers.to).toBe('Doe, John <john@example.org>, Zoë; Ångström <zoe@example.org>, plain@example.org');
  });

  it('a boundary ends a part only as a whole line: the boundary of a multipart inside may begin with it', () => {
    const m = parseMessage(
      mail(
        ['Content-Type: multipart/mixed; boundary="abc"'],
        [
          '--abc',
          'Content-Type: multipart/alternative; boundary="abcdef"',
          '',
          '--abcdef',
          'Content-Type: text/plain',
          '',
          'the text',
          '--abcdef',
          'Content-Type: text/html',
          '',
          '<p>the html</p>',
          '--abcdef--',
          '--abc  ',
          'Content-Type: application/pdf; name="a.pdf"',
          'Content-Transfer-Encoding: base64',
          '',
          'JVBERi0=',
          '--abc--',
        ].join('\r\n'),
      ),
    );
    expect(m.text).toBe('the text');
    expect(m.html).toBe('<p>the html</p>');
    expect(m.attachments).toEqual([{ name: 'a.pdf', contentType: 'application/pdf', size: 5 }]);
  });
});

describe('mail step: a server that is wrong', () => {
  it('SMTP: the password is not in the results when the server repeats what was sent, as base64 too', async () => {
    const plain = await serve(smtpServer({ offer: 'PLAIN', auth: (line) => `535 5.7.8 Not accepted: ${line}\r\n` }));
    const r = await run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${plain}`, send });
    expect(r.ctx.status).toBe(535);
    expect(r.checks![0]!.message).toMatch(/refused the user and password: 535 5\.7\.8 Not accepted: AUTH PLAIN /);
    const token = b64(`\0ada\0${PASSWORD}`);
    expect(JSON.stringify(r)).not.toContain(token);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);

    // a password too short for the redactor to keep, with AUTH LOGIN (the password alone as base64)
    const login = await serve(smtpServer({ offer: 'LOGIN', auth: (line) => `535 5.7.8 Not accepted: ${line}\r\n` }));
    const short = await run({ url: `smtp://ada:pw1@127.0.0.1:${login}`, send });
    expect(short.ctx.status).toBe(535);
    expect(short.checks![0]!.message).toMatch(/Not accepted: \*\*\*/);
    expect(JSON.stringify(short)).not.toContain(b64('pw1'));
  });

  it('SMTP: an answer without end is refused', async () => {
    const port = await serve(async (w) => {
      for (let i = 0; i < 400; i++) w.say(`220-${'x'.repeat(400)}\r\n`);
    });
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send })).rejects.toMatchObject({ name: 'ProtocolError', message: expect.stringMatching(/sent an answer of more than 65536 characters/) });
  });

  it('IMAP: a {n} at the end of a refusal or of a greeting is words, not bytes to wait for', async () => {
    const port = await serve(imapServer((verb, tag) => (verb === 'EXAMINE' ? `${tag} NO no such mailbox {5}\r\n` : undefined), { greeting: '* OK ready {3}\r\n' }));
    const t0 = Date.now();
    const r = await run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${port}`, search: true });
    expect(r.ctx.status).toBe(500);
    expect(body(r).error).toBe('The server refused to open the mailbox INBOX: NO no such mailbox {5}');
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('IMAP: a delete on a server without UID EXPUNGE says that every message marked as deleted went', async () => {
    const answer = (uidplus: boolean) => (verb: string, tag: string) =>
      verb === 'CAPABILITY'
        ? `* CAPABILITY IMAP4rev1${uidplus ? ' UIDPLUS' : ''}\r\n${tag} OK done\r\n`
        : verb === 'UID STORE'
          ? `* 1 FETCH (UID 7 FLAGS (\\Deleted))\r\n${tag} OK done\r\n`
          : undefined;
    const seen: string[] = [];
    const old = await serve(imapServer(answer(false), { seen }));
    const r = await run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${old}`, write: true, delete: 7 });
    expect(body(r)).toEqual({ deleted: 7, expungedAll: true });
    expect(seen).toEqual(['LOGIN', 'SELECT', 'CAPABILITY', 'UID STORE', 'EXPUNGE', 'LOGOUT']);
    const now = await serve(imapServer(answer(true)));
    expect(body(await run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${now}`, write: true, delete: 7 }))).toEqual({ deleted: 7 });
  });

  it('IMAP: answers without end to one command, and bytes nobody asked for, end the step: they do not fill the memory', async () => {
    const chunk = Buffer.from(`* OK ${'x'.repeat(65_000)}\r\n`);
    /** Send `chunk` until the client hangs up. */
    const flood = (w: Wire) => {
      const more = () => {
        while (!w.s.destroyed && w.s.write(chunk));
        if (!w.s.destroyed) w.s.once('drain', more);
      };
      more();
    };
    const answering = await serve(
      imapServer((verb, _tag, w) => {
        if (verb !== 'LOGIN') return undefined;
        flood(w);
        return '* OK the sign-in goes on\r\n';
      }),
    );
    const t0 = Date.now();
    await expect(run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${answering}`, search: true })).rejects.toMatchObject({
      name: 'ProtocolError',
      message: expect.stringMatching(/sent more than 16777216 bytes of answers to one command/),
    });

    // while the step waits between two looks nobody reads: what comes then is kept only up to a limit
    // (on a slow computer the next look can come first: then the bytes count as its answers, up to the limit above)
    const unasked = await serve(
      imapServer((verb, tag, w) => {
        if (verb !== 'UID SEARCH') return undefined;
        setTimeout(() => flood(w), 50);
        return `* SEARCH\r\n${tag} OK nothing yet\r\n`;
      }),
    );
    await expect(run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${unasked}`, waitFor: { subject: 'never', timeoutMs: 4000 } })).rejects.toMatchObject({
      name: 'ProtocolError',
      message: expect.stringMatching(/sent more than \d+ bytes (that the step did not ask for|of answers to one command)/),
    });
    expect(Date.now() - t0).toBeLessThan(8000);

    // and a connection that nobody reads at all, so only the first limit can end it
    const port = await serve(async (w) => flood(w));
    const conn = await openConn(port, 20_000);
    await vi.waitFor(() => expect(() => conn.write('A1 NOOP\r\n')).toThrow(/sent more than \d+ bytes that the step did not ask for/), { timeout: 15_000, interval: 20 });
    conn.close();
  }, 30_000);

  it('a long answer in many small pieces: every byte once, in order, and lines read earlier stay as they were', async () => {
    const line = Buffer.from('first line\r\n');
    const body = Buffer.alloc(3_000_000);
    for (let i = 0; i < body.length; i++) body[i] = 97 + (i % 25);
    const port = await serve(async (w) => {
      w.say(Buffer.concat([line, body.subarray(0, 1000)]));
      for (let at = 1000; at < body.length; at += 997) w.say(body.subarray(at, at + 997));
      w.say('last line\r\n');
    });
    const conn = await openConn(port, 20_000);
    const first = await conn.readLine();
    const got = await conn.readBytes(body.length);
    expect((await conn.readLine()).toString()).toBe('last line');
    expect(got.equals(body)).toBe(true);
    expect(first.toString()).toBe('first line');
    conn.close();
  }, 30_000);
});

describe('mail step: the switch to TLS', () => {
  it('a certificate that is refused after STLS / STARTTLS ends the step at once, not at the time limit', async () => {
    const seen: string[] = [];
    const imap = await serve(imapServer(() => undefined, { starttls: UNTRUSTED, seen }));
    const t0 = Date.now();
    const i = await failureOf(run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${imap}`, startTls: true, search: true }));
    expect(i).toMatchObject({ name: 'NetworkError' });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(seen).toEqual(['STARTTLS']);

    const pop = await serve(async (first) => {
      let w = first;
      w.say('+OK ready\r\n');
      for (;;) {
        const line = await w.line();
        seen.push(line);
        w.say('+OK\r\n');
        if (line === 'STLS') w = secured(w);
      }
    });
    const t1 = Date.now();
    const p = await failureOf(run({ url: `pop3://ada:{{mailPassword}}@127.0.0.1:${pop}`, startTls: true, list: true }));
    expect(p).toMatchObject({ name: 'NetworkError' });
    expect(Date.now() - t1).toBeLessThan(2500);
    expect(seen.join(' ')).not.toMatch(/USER|PASS|LOGIN/);
  });
});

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

describe.skipIf(!canTrust)('mail step: the certificate after STARTTLS is checked against the address of the url', () => {
  // a CA of this test and two certificates of it: one for the address 127.0.0.1 only, one for the name localhost only
  const dir = tempDir('tp-mail-tls-');
  afterAll(() => dir.cleanup());
  const root = ensureRootCertificate(dir.dir);
  const sign = leafSigner(root);

  it('a certificate for the address is accepted, one for another name (localhost) is refused before the sign-in', async () => {
    const seen: string[] = [];
    const right = await serve(smtpServer({ starttls: sign('127.0.0.1'), offer: 'PLAIN', auth: () => '235 ok\r\n', seen }));
    const r = await trusting(root.certPem, () => run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${right}`, requireTls: true, send }));
    expect(r.ctx.status).toBe(200);
    expect(r.metadata).toMatchObject({ tls: true, auth: 'PLAIN' });

    seen.length = 0;
    const other = await serve(smtpServer({ starttls: sign('localhost'), offer: 'PLAIN', auth: () => '235 ok\r\n', seen }));
    const failure = await trusting(root.certPem, () => failureOf(run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${other}`, send })));
    expect(failure).toMatchObject({ name: 'NetworkError' });
    expect(failure!.message).toMatch(/127\.0\.0\.1/);
    expect(seen.filter((l) => l.startsWith('AUTH'))).toEqual([]);

    const imap = await serve(imapServer(() => undefined, { starttls: sign('localhost'), seen }));
    seen.length = 0;
    expect(await trusting(root.certPem, () => failureOf(run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${imap}`, startTls: true, search: true })))).toMatchObject({ name: 'NetworkError' });
    expect(seen).toEqual(['STARTTLS']);
  });
});

describe('mail step: the network policy', () => {
  it('the name is looked up under the policy when the connection is made: a name that answers differently then is refused', async () => {
    const seen: string[] = [];
    const port = await serve(smtpServer({ seen }));
    const asked: string[] = [];
    try {
      // without the policy the name is this computer, through the engine's own lookup
      setDnsResolverForTests((host, options, cb) => {
        asked.push(host);
        if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
        else cb(null, '127.0.0.1', 4);
      });
      const ok = await run({ url: `smtp://mail.tp-test.example:${port}`, send });
      expect(ok.ctx.status).toBe(200);
      expect(asked).toContain('mail.tp-test.example');
      // with it: a public address when the url is checked, a private one when the connection is made (DNS rebinding)
      let calls = 0;
      setDnsResolverForTests((_host, options, cb) => {
        const address = calls++ ? '127.0.0.1' : '93.184.216.34';
        if ((options as { all?: boolean }).all) cb(null, [{ address, family: 4 }]);
        else cb(null, address, 4);
      });
      setNetworkPolicy({ blockPrivateNetworks: true });
      seen.length = 0;
      await expect(run({ url: `smtp://mail.tp-test.example:${port}`, send })).rejects.toMatchObject({
        name: 'NetworkError',
        message: expect.stringMatching(/Blocked by the network policy: mail\.tp-test\.example \(127\.0\.0\.1\)/),
      });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(seen).toEqual([]);
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
      setDnsResolverForTests();
    }
  });
});
