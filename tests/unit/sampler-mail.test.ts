import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
import { fakeServices } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { mailSampler, parseMailUrl } from '../../packages/core/src/samplers/mail.js';
import { buildMessage, decodeQuotedPrintable, decodeWords, encodeQuotedPrintable, encodeWords, linksOf, parseHeaderParams, parseMessage } from '../../packages/core/src/samplers/mail-message.js';
import { dotStuff } from '../../packages/core/src/samplers/mail-smtp.js';
import { imapDate, imapValues, searchCommand } from '../../packages/core/src/samplers/mail-imap.js';

const PASSWORD = 's3cret-pw!';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

/** A message as a server holds it: mixed > alternative (quoted-printable text and HTML) + an attachment, an encoded-word subject. */
const SAMPLE = [
  'Received: from a.example.com by b.example.com; Sat, 05 Dec 2026 09:00:01 +0000',
  'Received: from c.example.com by a.example.com; Sat, 05 Dec 2026 09:00:00 +0000',
  'From: =?UTF-8?Q?Jos=C3=A9_Mart=C3=ADn?= <jose@example.com>',
  'To: ada@example.com, "Bob, Jr." <bob@example.com>',
  'Cc: eve@example.com',
  `Subject: =?UTF-8?B?${b64('Bestätige')}?=`,
  ' =?ISO-8859-1?Q?_deine_Adre=DFe?=',
  'Date: Sat, 05 Dec 2026 10:00:00 +0100',
  'Message-ID: <abc123@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed;',
  ' boundary="mix"',
  '',
  'This is a message in MIME format.',
  '--mix',
  'Content-Type: multipart/alternative; boundary=alt',
  '',
  '--alt',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Gr=C3=BC=C3=9Fe! Your code is 482913. Confirm at https://app.example.com/con=',
  'firm?token=3Dabc123&u=3D7.',
  '.a line that begins with a dot',
  'weird ending {3}',
  ')',
  '--alt',
  'Content-Type: text/html; charset=iso-8859-1',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<p>Gr=FC=DFe! <a href=3D"https://app.example.com/confirm?token=3Dabc123&amp;u=3D7">Confirm</a>',
  "or <a href=3D'https://app.example.com/help'>help</a></p>",
  '--alt--',
  '--mix',
  'Content-Type: application/pdf; name="report.pdf"',
  'Content-Transfer-Encoding: base64',
  "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
  '',
  'JVBERi0xLjQK',
  'Jcfsj6IK',
  '--mix--',
  '',
].join('\r\n');
const simple = (subject: string, from: string, text: string) =>
  `From: ${from}\r\nTo: ada@example.com\r\nSubject: ${subject}\r\nDate: Tue, 01 Dec 2026 08:00:00 +0000\r\nMessage-ID: <${subject.replace(/\W/g, '')}@example.com>\r\n\r\n${text}\r\n`;

const expectSample = (m: Record<string, unknown>) => {
  expect(m.from).toBe('José Martín <jose@example.com>');
  expect(m.to).toEqual(['ada@example.com', '"Bob, Jr." <bob@example.com>']);
  expect(m.cc).toEqual(['eve@example.com']);
  expect(m.subject).toBe('Bestätige deine Adreße');
  expect(m.date).toBe('2026-12-05T09:00:00.000Z');
  expect(m.messageId).toBe('<abc123@example.com>');
  expect(m.text).toBe('Grüße! Your code is 482913. Confirm at https://app.example.com/confirm?token=abc123&u=7.\r\n.a line that begins with a dot\r\nweird ending {3}\r\n)');
  expect(m.html).toContain('<p>Grüße! <a href="https://app.example.com/confirm?token=abc123&amp;u=7">Confirm</a>');
  expect(m.attachments).toEqual([{ name: 'résumé.pdf', contentType: 'application/pdf', size: 15 }]);
  expect(m.links).toEqual(['https://app.example.com/confirm?token=abc123&u=7', 'https://app.example.com/help']);
  const headers = m.headers as Record<string, string>;
  expect(headers['content-type']).toBe('multipart/mixed; boundary="mix"');
  expect(headers.received).toContain('b.example.com');
  expect(headers.received).toContain('c.example.com');
};

/* ------------------------------------------------------------------ the fake servers */

/** What a server reads: lines that end with CRLF (a bare LF does not end one) and counted bytes. */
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
  private async until<T>(take: () => T | undefined): Promise<T> {
    for (;;) {
      const v = take();
      if (v !== undefined) return v;
      if (this.closed) throw new Error('closed');
      await new Promise<void>((ok) => (this.wake = ok));
    }
  }
  line(): Promise<string> {
    return this.until(() => {
      const i = this.buf.indexOf('\r\n');
      if (i < 0) return undefined;
      const l = this.buf.subarray(0, i).toString('utf8');
      this.buf = this.buf.subarray(i + 2);
      return l;
    });
  }
  bytes(n: number): Promise<Buffer> {
    return this.until(() => {
      if (this.buf.length < n) return undefined;
      const b = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return b;
    });
  }
  say(text: string | Buffer): void {
    this.s.write(text);
  }
}

// test-only certificates (tests/fixtures/tls): a server certificate for 127.0.0.1
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const TLS = { key: pem('server.key'), cert: pem('server.crt') };
/** The server's side of STARTTLS / STLS: the same connection, read through TLS from here on. */
const secured = (w: Wire): Wire => {
  w.s.removeAllListeners('data');
  return new Wire(new TLSSocket(w.s, { isServer: true, ...TLS }));
};

const servers: Server[] = [];
const sockets = new Set<Socket>();
async function serve(handler: (w: Wire) => Promise<void>, tls = false): Promise<number> {
  const server = (tls ? (on: (s: Socket) => void) => createTlsServer(TLS, on) : createServer)((s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    void handler(new Wire(s)).catch(() => undefined);
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return (server.address() as AddressInfo).port;
}

interface SmtpSeen {
  connections: number;
  lines: string[];
  auth?: { user: string; password: string };
  from?: string;
  rcpt: string[];
  /** The DATA lines as they came (dot-stuffed) and the message they carry. */
  wire: string[];
  message: string;
  /** How many lines had come when TLS began. */
  securedAfter?: number;
}
const newSmtpSeen = (): SmtpSeen => ({ connections: 0, lines: [], rcpt: [], wire: [], message: '' });

function smtpServer(seen: SmtpSeen, o: { auth?: 'PLAIN' | 'LOGIN' | 'CRAM-MD5'; starttls?: boolean; afterStartTls?: string } = {}) {
  return async (first: Wire) => {
    let w = first;
    seen.connections++;
    w.say('220 fake.example.com ESMTP ready\r\n');
    const signIn = (user: string, password: string) => {
      seen.auth = { user, password };
      w.say(password === PASSWORD ? '235 2.7.0 Authentication successful\r\n' : `535 5.7.8 Bad credentials for ${user}: ${password}\r\n`);
    };
    for (;;) {
      const line = await w.line();
      seen.lines.push(line);
      const verb = line.split(' ')[0]!.toUpperCase();
      if (verb === 'EHLO')
        w.say(
          `250-fake.example.com greets ${line.slice(5)}\r\n250-SIZE 1000000\r\n${o.starttls && !(w.s instanceof TLSSocket) ? '250-STARTTLS\r\n' : ''}${o.auth && (!o.starttls || w.s instanceof TLSSocket) ? `250-AUTH ${o.auth}\r\n` : ''}250 8BITMIME\r\n`,
        );
      else if (line === 'STARTTLS' && o.starttls) {
        w.say(`220 2.0.0 Ready to start TLS\r\n${o.afterStartTls ?? ''}`);
        seen.securedAfter = seen.lines.length;
        w = secured(w);
      } else if (verb === 'AUTH' && /^AUTH PLAIN \S+$/.test(line)) {
        const [, user, password] = unb64(line.slice(11)).split('\0');
        signIn(user!, password!);
      } else if (line === 'AUTH LOGIN') {
        w.say(`334 ${b64('Username:')}\r\n`);
        const user = unb64(await w.line());
        w.say(`334 ${b64('Password:')}\r\n`);
        signIn(user, unb64(await w.line()));
      } else if (verb === 'MAIL') {
        seen.from = /^MAIL FROM:<([^>]*)>$/.exec(line)?.[1];
        w.say(seen.from ? '250 2.1.0 Sender ok\r\n' : '501 5.5.4 Syntax\r\n');
      } else if (verb === 'RCPT') {
        const to = /^RCPT TO:<([^>]*)>$/.exec(line)?.[1];
        if (!to) w.say('501 5.5.4 Syntax\r\n');
        else if (to.startsWith('nobody')) w.say('550-5.1.1 No such user here\r\n550 5.1.1 Try postmaster\r\n');
        else {
          seen.rcpt.push(to);
          w.say('250 2.1.5 Recipient ok\r\n');
        }
      } else if (line === 'DATA') {
        w.say('354 End data with <CR><LF>.<CR><LF>\r\n');
        for (;;) {
          const l = await w.line();
          if (l === '.') break;
          seen.wire.push(l);
        }
        seen.message = seen.wire.map((l) => (l.startsWith('.') ? l.slice(1) : l)).join('\r\n');
        w.say('250 2.0.0 Ok: queued as 4242\r\n');
      } else if (line === 'QUIT') {
        w.say('221 2.0.0 Bye\r\n');
        w.s.end();
        return;
      } else w.say('500 5.5.2 Command not recognized\r\n');
    }
  };
}

interface Pop3Box {
  lines: string[];
  messages: Array<{ raw: string; deleted?: boolean }>;
}

function pop3Server(box: Pop3Box, o: { stls?: boolean } = {}) {
  return async (first: Wire) => {
    let w = first;
    w.say('+OK fake POP3 ready\r\n');
    let user = '';
    let authed = false;
    const marked = new Set<number>();
    const live = () => box.messages.map((m, i) => ({ m, n: i + 1 })).filter((x) => !x.m.deleted && !marked.has(x.n));
    for (;;) {
      const line = await w.line();
      box.lines.push(line);
      const [verb, arg] = line.split(' ');
      const one = live().find((x) => x.n === Number(arg));
      if (verb === 'USER') {
        user = arg ?? '';
        w.say('+OK send PASS\r\n');
      } else if (verb === 'PASS') {
        authed = user === 'ada' && line.slice(5) === PASSWORD;
        w.say(authed ? '+OK maildrop locked and ready\r\n' : `-ERR [AUTH] Invalid login for ${user}: ${line.slice(5)}\r\n`);
      } else if (verb === 'QUIT') {
        if (authed) for (const n of marked) box.messages[n - 1]!.deleted = true;
        w.say('+OK bye\r\n');
        w.s.end();
        return;
      } else if (line === 'STLS' && o.stls) {
        w.say('+OK begin TLS\r\n');
        w = secured(w);
      } else if (!authed) w.say('-ERR not signed in\r\n');
      else if (line === 'STAT') w.say(`+OK ${live().length} ${live().reduce((n, x) => n + x.m.raw.length, 0)}\r\n`);
      else if (line === 'LIST')
        w.say(
          `+OK ${live().length} messages\r\n${live()
            .map((x) => `${x.n} ${Buffer.byteLength(x.m.raw)}\r\n`)
            .join('')}.\r\n`,
        );
      else if (verb === 'RETR' && one) w.say(`+OK ${Buffer.byteLength(one.m.raw)} octets\r\n${one.m.raw.replace(/^\./gm, '..')}.\r\n`);
      else if (verb === 'DELE' && one) {
        marked.add(one.n);
        w.say(`+OK message ${one.n} deleted\r\n`);
      } else if (verb === 'RETR' || verb === 'DELE') w.say('-ERR no such message\r\n');
      else w.say('-ERR unknown command\r\n');
    }
  };
}

interface ImapMessage {
  uid: number;
  flags: Set<string>;
  raw: string;
  subject: string;
  from: string;
  date: Date;
}
interface ImapBox {
  /** Every command as it came on the wire (a literal's bytes follow its {n} after a line break), and as its words. */
  raw: string[];
  commands: string[][];
  messages: ImapMessage[];
}

/** The words of a command: atoms, quoted strings (with \" and \\), parenthesised lists kept as one word. */
function imapWords(text: string, literals: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === ' ') i++;
    else if (c === '\u0000') {
      out.push(literals.shift()!);
      i++;
    } else if (c === '"') {
      let s = '';
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++;
        s += text[i];
      }
      i++;
      out.push(s);
    } else if (c === '(') {
      const end = text.indexOf(')', i);
      out.push(text.slice(i, end + 1));
      i = end + 1;
    } else {
      let j = i;
      while (j < text.length && text[j] !== ' ') j++;
      out.push(text.slice(i, j));
      i = j;
    }
  }
  return out;
}

function imapServer(box: ImapBox, o: { uidplus?: boolean; starttls?: boolean } = { uidplus: true }) {
  return async (first: Wire) => {
    let w = first;
    w.say('* OK [CAPABILITY IMAP4rev1] fake IMAP ready\r\n');
    let authed = false;
    let selected: 'ro' | 'rw' | undefined;
    for (;;) {
      // a command is a line; where it ends with {n} the server says go on and n bytes follow, then the line goes on
      let wire = '';
      let text = '';
      const literals: string[] = [];
      for (;;) {
        const line = await w.line();
        wire += line;
        const lit = /\{(\d+)\}$/.exec(line);
        if (!lit) {
          text += line;
          break;
        }
        text += `${line.slice(0, lit.index)}\u0000`;
        w.say('+ go on\r\n');
        const bytes = (await w.bytes(Number(lit[1]))).toString('utf8');
        literals.push(bytes);
        wire += `\r\n${bytes}`;
      }
      box.raw.push(wire);
      const [tag, ...words] = imapWords(text, literals);
      box.commands.push(words);
      const verb = words
        .slice(0, words[0]?.toUpperCase() === 'UID' ? 2 : 1)
        .join(' ')
        .toUpperCase();
      const args = words.slice(verb.includes(' ') ? 2 : 1);
      const ok = (more = `${verb} completed`) => w.say(`${tag} OK ${more}\r\n`);
      const seq = (m: ImapMessage) => box.messages.indexOf(m) + 1;
      const fetch = (m: ImapMessage, items: string) => {
        const head = m.raw.slice(0, m.raw.indexOf('\r\n\r\n') + 4);
        const parts = [`UID ${m.uid}`];
        if (/RFC822\.SIZE/.test(items)) parts.push(`RFC822.SIZE ${Buffer.byteLength(m.raw)}`);
        // (the literal is in the middle: the flags come after it)
        if (/BODY\.PEEK\[HEADER\]/.test(items)) parts.push(`BODY[HEADER] {${Buffer.byteLength(head)}}\r\n${head}`);
        if (/BODY\.PEEK\[\]/.test(items)) parts.push(`BODY[] {${Buffer.byteLength(m.raw)}}\r\n${m.raw}`);
        if (/BODY\[\]/.test(items)) m.flags.add('\\Seen');
        parts.push(`FLAGS (${[...m.flags].join(' ')})`);
        w.say(`* ${seq(m)} FETCH (${parts.join(' ')})\r\n`);
      };
      const set = (s: string) => box.messages.filter((m) => s.split(',').includes(String(m.uid)));
      if (verb === 'CAPABILITY') {
        w.say(`* CAPABILITY IMAP4rev1${o.uidplus ? ' UIDPLUS' : ''}\r\n`);
        ok();
      } else if (verb === 'LOGOUT') {
        w.say('* BYE fake IMAP signing off\r\n');
        ok();
        w.s.end();
        return;
      } else if (verb === 'STARTTLS' && o.starttls) {
        ok('begin TLS');
        w = secured(w);
      } else if (verb === 'LOGIN') {
        authed = args[0] === 'ada' && args[1] === PASSWORD;
        if (authed) ok();
        else w.say(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials for ${args[0]}: ${args[1]}\r\n`);
      } else if (!authed) w.say(`${tag} BAD sign in first\r\n`);
      else if (verb === 'EXAMINE' || verb === 'SELECT') {
        if (args[0] !== 'INBOX') w.say(`${tag} NO [NONEXISTENT] Unknown mailbox: ${args[0]}\r\n`);
        else {
          selected = verb === 'SELECT' ? 'rw' : 'ro';
          w.say(`* FLAGS (\\Seen \\Deleted)\r\n* ${box.messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] ok\r\n`);
          ok(`[${selected === 'rw' ? 'READ-WRITE' : 'READ-ONLY'}] ${verb} completed`);
        }
      } else if (!selected) w.say(`${tag} BAD no mailbox selected\r\n`);
      else if (verb === 'NOOP') {
        w.say(`* ${box.messages.length} EXISTS\r\n`);
        ok();
      } else if (verb === 'UID SEARCH') {
        let hits = [...box.messages];
        let bad = '';
        const has = (hay: string, needle: string) => hay.toLowerCase().includes(needle.toLowerCase());
        for (let i = 0; i < args.length && !bad; i++) {
          const key = args[i]!.toUpperCase();
          if (key === 'ALL') continue;
          else if (key === 'CHARSET') i++;
          else if (key === 'UNSEEN') hits = hits.filter((m) => !m.flags.has('\\Seen'));
          else if (key === 'SINCE') {
            const d = /^(\d{1,2})-([A-Z][a-z]{2})-(\d{4})$/.exec(args[++i] ?? '');
            if (!d) bad = 'SINCE needs a date';
            else hits = hits.filter((m) => m.date.getTime() >= new Date(`${d[1]} ${d[2]} ${d[3]} UTC`).getTime());
          } else if (['SUBJECT', 'FROM', 'TO', 'TEXT'].includes(key)) {
            const needle = args[++i]!;
            hits = hits.filter((m) => has(key === 'SUBJECT' ? m.subject : key === 'FROM' ? m.from : key === 'TO' ? 'ada@example.com' : m.raw, needle));
          } else bad = `Unknown search key ${args[i]}`;
        }
        if (bad) w.say(`${tag} BAD ${bad}\r\n`);
        else {
          w.say(`* SEARCH${hits.map((m) => ` ${m.uid}`).join('')}\r\n`);
          ok();
        }
      } else if (verb === 'UID FETCH') {
        for (const m of set(args[0]!)) fetch(m, args[1]!);
        ok();
      } else if (verb === 'FETCH') {
        const m = box.messages[Number(args[0]) - 1];
        if (m) fetch(m, args[1]!);
        ok();
      } else if (verb === 'UID STORE') {
        if (selected !== 'rw') w.say(`${tag} NO [READ-ONLY] The mailbox is read-only\r\n`);
        else {
          for (const m of set(args[0]!)) {
            for (const f of args[2]!.replace(/[()]/g, '').split(' ')) m.flags.add(f);
            w.say(`* ${seq(m)} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(' ')}))\r\n`);
          }
          ok();
        }
      } else if (verb === 'UID EXPUNGE' || verb === 'EXPUNGE') {
        if (verb === 'UID EXPUNGE' && !o.uidplus) w.say(`${tag} BAD Unknown command\r\n`);
        else {
          for (const m of box.messages.filter((x) => x.flags.has('\\Deleted') && (verb === 'EXPUNGE' || x.uid === Number(args[0])))) {
            w.say(`* ${seq(m)} EXPUNGE\r\n`);
            box.messages.splice(box.messages.indexOf(m), 1);
          }
          ok();
        }
      } else w.say(`${tag} BAD Unknown command\r\n`);
    }
  };
}

const newImapBox = (): ImapBox => ({
  raw: [],
  commands: [],
  messages: [
    {
      uid: 4,
      flags: new Set(['\\Seen']),
      raw: simple('Welcome', 'Team <team@example.com>', 'Hello and welcome.'),
      subject: 'Welcome',
      from: 'team@example.com',
      date: new Date('2026-11-20T08:00:00Z'),
    },
    { uid: 7, flags: new Set(), raw: SAMPLE, subject: 'Bestätige deine Adreße', from: 'jose@example.com', date: new Date('2026-12-05T09:00:00Z') },
    {
      uid: 9,
      flags: new Set(),
      raw: simple('Weekly report', 'Reports <reports@example.com>', 'Numbers at https://reports.example.com/w49'),
      subject: 'Weekly report',
      from: 'reports@example.com',
      date: new Date('2026-12-04T08:00:00Z'),
    },
  ],
});

/* ------------------------------------------------------------------ running a step */

const where = 'in test.yaml';
const svc = fakeServices({ timeoutMs: 5000, vars: { mailPassword: PASSWORD, evil: 'Hi\r\nBcc: mallory@example.com', uid: '7' } });
const run = async (step: Record<string, unknown>, o: { signal?: AbortSignal } = {}) => {
  const test = { name: 'Mail', type: 'mail', ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}), ...mailSampler.read(step, where) };
  const span = new Tracer('mail', svc.redactor).start('step', 'internal');
  return mailSampler.run(test as never, svc.vars, svc, span, o.signal ?? new AbortController().signal);
};
const body = (r: { ctx: { body: unknown } }) => r.ctx.body as Record<string, unknown>;

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
});

/* ------------------------------------------------------------------ the tests */

describe('mail step: reading the step', () => {
  const bad = (step: Record<string, unknown>) => {
    try {
      mailSampler.read(step, where);
    } catch (e) {
      expect((e as Error).name).toBe('ConfigurationError');
      expect((e as Error).message.endsWith(where)).toBe(true);
      return (e as Error).message;
    }
    throw new Error('the step was read without a problem');
  };
  const send = { from: 'a@example.com', to: 'b@example.com', text: 'hi' };

  it('refuses a step that cannot run, and says what to write', () => {
    expect(bad({})).toMatch(/needs url:/);
    expect(bad({ url: 'http://mail.example.com', list: true })).toMatch(/starts with smtp:\/\//);
    expect(bad({ url: 'mail.example.com:25', send })).toMatch(/starts with smtp:\/\//);
    expect(bad({ url: 'smtp://mail.example.com:99999', send })).toMatch(/user:password@host:port/);
    expect(bad({ url: 'smtp://mail.example.com' })).toMatch(/needs something to do: send:/);
    expect(bad({ url: 'smtp://mail.example.com', fetch: 1 })).toMatch(/has no fetch/);
    expect(bad({ url: 'pop3://mail.example.com', list: true, fetch: 1 })).toMatch(/does one thing, not list and fetch/);
    expect(bad({ url: 'pop3://mail.example.com', search: {} })).toMatch(/has no search/);
    expect(bad({ url: 'pop3://mail.example.com', delete: 1 })).toMatch(/write: true/);
    expect(bad({ url: 'imap://mail.example.com', markSeen: 3 })).toMatch(/write: true/);
    expect(bad({ url: 'imap://mail.example.com', fetch: 'first' })).toMatch(/number of a message or last/);
    expect(bad({ url: 'imap://mail.example.com', delete: 'last', write: true })).toMatch(/number of a message/);
    expect(bad({ url: 'imap://mail.example.com', search: true, limit: 51 })).toMatch(/1 to 50/);
    expect(bad({ url: 'imap://mail.example.com', search: { title: 'x' } })).toMatch(/not title/);
    expect(bad({ url: 'imap://mail.example.com', search: { since: 'yesterday-ish' } })).toMatch(/is a date/);
    expect(bad({ url: 'imap://mail.example.com', waitFor: { timeoutMs: 1000 } })).toMatch(/subject, from, to or text/);
    expect(bad({ url: 'imap://mail.example.com', waitFor: { subject: 'x', timeoutMs: 5 } })).toMatch(/100 to 600000/);
    expect(bad({ url: 'smtp://mail.example.com', send: { to: 'b@example.com' } })).toMatch(/needs from:/);
    expect(bad({ url: 'smtp://mail.example.com', send: { from: 'a@example.com', text: 'x' } })).toMatch(/at least one address/);
    expect(bad({ url: 'smtp://mail.example.com', send: { ...send, body: 'x' } })).toMatch(/not body/);
    expect(bad({ url: 'smtp://mail.example.com', send: { ...send, attachments: [{ name: 'a.txt', content: 'x', contentBase64: 'eA==' }] } })).toMatch(/one of them/);
    expect(bad({ url: 'smtp://mail.example.com', send: { ...send, attachments: [{ content: 'x' }] } })).toMatch(/needs name:/);
    // the password of a url that is refused is not in the message
    expect(bad({ url: `ftp://ada:${PASSWORD}@mail.example.com`, list: true })).not.toContain(PASSWORD);
  });

  it('keeps the step as written, with its aliases and a url that is a variable', () => {
    expect(mailSampler.read({ server: ' imaps://{{user}}:{{pw}}@mail.example.com ', search: true, limit: '5', mailbox: 'Sent', insecure: true, startTls: 'true' }, where)).toEqual({
      url: 'imaps://{{user}}:{{pw}}@mail.example.com',
      search: {},
      limit: 5,
      mailbox: 'Sent',
      insecure: true,
      startTls: true,
    });
    expect(mailSampler.read({ url: '{{MAIL_URL}}', fetch: 'LAST' }, where)).toEqual({ url: '{{MAIL_URL}}', fetch: 'last' });
    expect(mailSampler.read({ url: 'imap://h', write: true, delete: '{{uid}}' }, where)).toEqual({ url: 'imap://h', write: true, delete: '{{uid}}' });
    expect(mailSampler.read({ url: 'imap://h', waitFor: { subject: 'Code', since: new Date('2026-12-05T00:00:00Z'), unseen: true, timeoutMs: 2000 } }, where)).toEqual({
      url: 'imap://h',
      waitFor: { subject: 'Code', since: '2026-12-05', unseen: true, timeoutMs: 2000 },
    });
    expect(mailSampler.read({ url: 'smtp://h', send: { ...send, attachments: [{ filename: 'a.txt', content: 'x' }], headers: { 'X-N': 5 } } }, where).send).toEqual({
      ...send,
      headers: { 'X-N': '5' },
      attachments: [{ name: 'a.txt', content: 'x' }],
    });
  });

  it('reads the url: default ports, a password with @ and : in it, percent-encoding', () => {
    expect(parseMailUrl('smtp://mail.example.com')).toEqual({ scheme: 'smtp', protocol: 'smtp', tls: false, host: 'mail.example.com', port: 587 });
    expect(parseMailUrl('smtps://mail.example.com')).toMatchObject({ tls: true, port: 465 });
    expect(parseMailUrl('pop3://h')).toMatchObject({ protocol: 'pop3', tls: false, port: 110 });
    expect(parseMailUrl('pop3s://h')).toMatchObject({ tls: true, port: 995 });
    expect(parseMailUrl('imap://h/')).toMatchObject({ protocol: 'imap', tls: false, port: 143 });
    expect(parseMailUrl('IMAPS://[::1]:9993')).toMatchObject({ tls: true, host: '::1', port: 9993 });
    expect(parseMailUrl('imap://ada@example.com:p@ss:w/rd@mail.example.com:143')).toMatchObject({ user: 'ada@example.com', password: 'p@ss:w/rd', host: 'mail.example.com' });
    expect(parseMailUrl('imap://ada%40example.com:p%20w@h')).toMatchObject({ user: 'ada@example.com', password: 'p w' });
    expect(parseMailUrl('imap://h:0')).toBeUndefined();
    expect(parseMailUrl('gopher://h')).toBeUndefined();
  });

  it('says what changes data, and where it sends', () => {
    const production = (step: Record<string, unknown>) => mailSampler.production({ name: 'Mail', type: 'mail', ...mailSampler.read(step, where) } as never);
    expect(production({ url: 'smtp://h', send })).toEqual({ action: 'Mail sent by "Mail"', changesData: true });
    expect(production({ url: 'imap://h', write: true, delete: 3 }).changesData).toBe(true);
    expect(production({ url: 'imap://h', write: true, markSeen: 3 }).changesData).toBe(true);
    expect(production({ url: 'pop3://h', write: true, delete: 3 }).changesData).toBe(true);
    expect(production({ url: 'imap://h', search: true }).changesData).toBe(false);
    expect(production({ url: 'pop3://h', fetch: 'last' }).changesData).toBe(false);
    expect(mailSampler.targets({ url: 'smtp://ada:{{pw}}@mail.example.com' } as never, (s) => s.replace('{{pw}}', 'x'))).toEqual(['http://mail.example.com:587']);
    expect(mailSampler.targets({ url: 'nonsense' } as never, (s) => s)).toEqual([]);
  });
});

describe('mail step: a message', () => {
  it('reads a multipart message: encoded words, quoted-printable, charsets, the attachment, the links', () => {
    expectSample(parseMessage(Buffer.from(SAMPLE, 'latin1')) as unknown as Record<string, unknown>);
    // the same with bare LF line ends
    expectSample({ ...parseMessage(Buffer.from(SAMPLE.replace(/\r\n/g, '\n'), 'latin1')), text: parseMessage(Buffer.from(SAMPLE, 'latin1')).text } as unknown as Record<string, unknown>);
  });

  it('builds a message that reads back the same', () => {
    const long = 'Überraschung für José: 日本語のテキスト, ein sehr langer Betreff, der über mehrere Zeilen geht — fertig';
    const { raw, messageId } = buildMessage({
      from: 'Zoë Ångström <zoe@example.com>',
      to: ['bob@example.com', '"Smith, Al" <al@example.com>'],
      cc: ['eve@example.com'],
      bcc: ['hidden@example.com'],
      subject: long,
      text: `Grüße!\n.dot line\n${'long '.repeat(40)}end \nhttps://app.example.com/a?b=1`,
      html: '<p>Grüße <a href="https://app.example.com/a?b=1&amp;c=2">x</a></p>',
      headers: { 'X-Campaign': 'frühling', 'Reply-To': 'reply@example.com' },
      attachments: [
        { name: 'notes.txt', content: 'plain notes', contentType: 'text/plain' },
        { name: 'größe.bin', contentBase64: Buffer.from([0, 1, 2, 250, 251, 252, 253]).toString('base64') },
      ],
      date: new Date('2026-12-05T10:00:00Z'),
    });
    const wire = raw.toString('latin1');
    expect(/[^\x00-\x7f]/.test(wire)).toBe(false);
    expect(/(^|[^\r])\n/.test(wire)).toBe(false);
    expect(wire.split('\r\n').every((l) => l.length <= 78)).toBe(true);
    expect(wire).not.toMatch(/hidden@example\.com|^Bcc:/im);
    expect(wire).toContain('Date: Sat, 05 Dec 2026 10:00:00 +0000');
    expect(messageId).toMatch(/^<[0-9a-f]{24}\.[0-9a-z]+@example\.com>$/);
    const m = parseMessage(raw);
    expect(m).toMatchObject({
      from: 'Zoë Ångström <zoe@example.com>',
      to: ['bob@example.com', '"Smith, Al" <al@example.com>'],
      cc: ['eve@example.com'],
      subject: long,
      date: '2026-12-05T10:00:00.000Z',
      messageId,
    });
    expect(m.text).toBe(`Grüße!\r\n.dot line\r\n${'long '.repeat(40)}end \r\nhttps://app.example.com/a?b=1`);
    expect(m.html).toBe('<p>Grüße <a href="https://app.example.com/a?b=1&amp;c=2">x</a></p>');
    expect(m.headers['x-campaign']).toBe('frühling');
    expect(m.headers['reply-to']).toBe('reply@example.com');
    expect(m.headers['content-type']).toMatch(/^multipart\/mixed; boundary="/);
    expect(m.attachments).toEqual([
      { name: 'notes.txt', contentType: 'text/plain', size: 11 },
      { name: 'größe.bin', contentType: 'application/octet-stream', size: 7 },
    ]);
    expect(m.links).toEqual(['https://app.example.com/a?b=1', 'https://app.example.com/a?b=1&c=2']);
    // a text alone is one plain part, no multipart
    expect(buildMessage({ from: 'a@example.com', to: ['b@example.com'], subject: 'Hi', text: 'Hello' }).raw.toString()).toMatch(
      /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nHello\r\n$/,
    );
  });

  it('refuses a line break in a header value, a header name that is not one, and an address that is not one', () => {
    const base = { from: 'a@example.com', to: ['b@example.com'], text: 'x' };
    const refused = (m: Parameters<typeof buildMessage>[0]) => {
      try {
        buildMessage(m);
      } catch (e) {
        expect((e as Error).name).toBe('ConfigurationError');
        return (e as Error).message;
      }
      throw new Error('built');
    };
    expect(refused({ ...base, subject: 'Hi\r\nBcc: x@example.com' })).toMatch(/subject: has a line break/);
    expect(refused({ ...base, subject: 'Hi\nthere' })).toMatch(/line break/);
    expect(refused({ ...base, to: ['b@example.com\r\nRCPT TO:<x@example.com>'] })).toMatch(/line break/);
    expect(refused({ ...base, from: 'a@example.com\rX: y' })).toMatch(/line break/);
    expect(refused({ ...base, headers: { 'X-A': 'one\r\ntwo' } })).toMatch(/The header X-A has a line break/);
    expect(refused({ ...base, headers: { 'X A:': 'v' } })).toMatch(/not a header name/);
    expect(refused({ ...base, headers: { subject: 'again' } })).toMatch(/written by the step itself/);
    expect(refused({ ...base, attachments: [{ name: 'a\r\nb.txt', content: 'x' }] })).toMatch(/line break/);
    expect(refused({ ...base, attachments: [{ name: 'a.txt', content: 'x', contentType: 'text/plain\r\nX: y' }] })).toMatch(/line break/);
    expect(refused({ ...base, from: 'not an address' })).toMatch(/not a mail address/);
  });

  it('encodes and decodes: encoded words, quoted-printable, parameters in pieces, links', () => {
    const subject = 'Ünïcödé '.repeat(20).trim();
    const words = encodeWords(subject).split('\r\n ');
    expect(words.length).toBeGreaterThan(1);
    expect(words.every((w) => w.length <= 75 && /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(w))).toBe(true);
    expect(decodeWords(words.join(' '))).toBe(subject);
    expect(encodeWords('plain ascii')).toBe('plain ascii');
    expect(decodeWords('=?utf-8?q?caf=C3=A9_au_lait?= and =?windows-1252?B?gA==?= =?US-ASCII?Q?x?=')).toBe('café au lait and €x');
    const text = `tab\t\ntrailing space \n=equals= ${'é'.repeat(60)}\nend`;
    const qp = encodeQuotedPrintable(text);
    expect(qp.split('\r\n').every((l) => l.length <= 76 && !/[ \t]$/.test(l))).toBe(true);
    expect(decodeQuotedPrintable(qp).toString('utf8')).toBe(text.replace(/\n/g, '\r\n'));
    expect(parseHeaderParams('Attachment; filename*0*=UTF-8\'\'na%C3%AFve%20; filename*1*=file; filename*2=".txt"; size=12')).toEqual({
      value: 'attachment',
      params: { size: '12', filename: 'naïve file.txt' },
    });
    expect(parseHeaderParams('text/plain; charset="utf-8"; name="a \\"b\\".txt"')).toEqual({ value: 'text/plain', params: { charset: 'utf-8', name: 'a "b".txt' } });
    expect(
      linksOf('See http://a.example.com/x, then (https://b.example.com/y?z=1).', '<a href=https://c.example.com>c</a> https://d.example.com/&amp;x <img src="https://img.example.com/i.png">'),
    ).toEqual(['http://a.example.com/x', 'https://b.example.com/y?z=1', 'https://c.example.com', 'https://d.example.com/&x']);
    expect(dotStuff(Buffer.from('.a\n..b\r\nc.\r\n.')).toString()).toBe('..a\r\n...b\r\nc.\r\n..\r\n');
  });
});

describe('mail step: SMTP', () => {
  const send = {
    from: 'Ada Lovelace <ada@example.com>',
    to: ['bob@example.com', 'Nobody <nobody@example.com>'],
    cc: 'carol@example.com, bob@example.com',
    bcc: 'audit@example.com',
    subject: 'Ihre Bestätigung',
    text: 'Dear Bob,\n.this line begins with a dot\n..and this with two\n.\nYour code is 123456.',
    html: '<p>Your code is <b>123456</b>: <a href="https://app.example.com/c/123456">confirm</a></p>',
    headers: { 'X-Test-Run': 'r-42' },
    attachments: [{ name: 'terms.txt', content: 'Line one\n.dot\n', contentType: 'text/plain' }],
  };

  it('signs in with AUTH PLAIN, names every recipient, sends the message dot-stuffed with CRLF, and reports a refused recipient', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN' }));
    const r = await run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${port}`, send });
    expect(r.ctx.status).toBe(200);
    expect(r.checks).toBeUndefined();
    // the bytes the server got
    expect(seen.lines[0]).toBe('EHLO [127.0.0.1]');
    expect(seen.auth).toEqual({ user: 'ada', password: PASSWORD });
    expect(seen.lines).toContain(`AUTH PLAIN ${b64(`\0ada\0${PASSWORD}`)}`);
    expect(seen.lines.slice(2)).toEqual([
      'MAIL FROM:<ada@example.com>',
      'RCPT TO:<bob@example.com>',
      'RCPT TO:<nobody@example.com>',
      'RCPT TO:<carol@example.com>',
      'RCPT TO:<audit@example.com>',
      'DATA',
      'QUIT',
    ]);
    expect(seen.from).toBe('ada@example.com');
    expect(seen.rcpt).toEqual(['bob@example.com', 'carol@example.com', 'audit@example.com']);
    // dot-stuffing: every line of the message that began with a dot came with one more
    expect(seen.wire).toContain('..this line begins with a dot');
    expect(seen.wire).toContain('...and this with two');
    expect(seen.wire).toContain('..');
    expect(seen.wire.some((l) => l.includes('\n') || l.includes('\r'))).toBe(false);
    // the message itself
    expect(seen.message).toMatch(
      /^From: Ada Lovelace <ada@example\.com>\r\nTo: bob@example\.com,\r\n Nobody <nobody@example\.com>\r\nCc: carol@example\.com,\r\n bob@example\.com\r\nSubject: =\?UTF-8\?B\?/,
    );
    expect(seen.message).not.toMatch(/audit@example\.com|^Bcc:/im);
    expect(seen.message).toMatch(/\r\nDate: [A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000\r\n/);
    expect(seen.message).toContain('\r\nX-Test-Run: r-42\r\n');
    const m = parseMessage(Buffer.from(seen.message, 'latin1'));
    expect(m.subject).toBe('Ihre Bestätigung');
    expect(m.text).toBe('Dear Bob,\r\n.this line begins with a dot\r\n..and this with two\r\n.\r\nYour code is 123456.');
    expect(m.html).toBe(send.html);
    expect(m.attachments).toEqual([{ name: 'terms.txt', contentType: 'text/plain', size: 14 }]);
    expect(m.links).toEqual(['https://app.example.com/c/123456']);
    // what the step gives
    const b = body(r);
    expect(b.accepted).toEqual(['bob@example.com', 'carol@example.com', 'audit@example.com']);
    expect(b.rejected).toEqual([{ address: 'nobody@example.com', code: 550, message: '5.1.1 No such user here 5.1.1 Try postmaster' }]);
    expect(b.response).toBe('250 2.0.0 Ok: queued as 4242');
    expect(b.messageId).toBe(m.messageId);
    expect(b.messageId).toMatch(/^<.+@example\.com>$/);
    expect(r.metadata).toMatchObject({ server: `smtp://127.0.0.1:${port}`, protocol: 'smtp', operation: 'send', user: 'ada', auth: 'PLAIN', tls: false });
    expect(r.input).toBe(`smtp://127.0.0.1:${port} · send "Ihre Bestätigung" to 4 recipients`);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(JSON.stringify(r)).not.toContain(b64(`\0ada\0${PASSWORD}`));
  });

  it('signs in with AUTH LOGIN when that is what the server offers; the user and password may be fields of the step', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'LOGIN' }));
    const r = await run({
      url: `smtp://127.0.0.1:${port}`,
      user: 'ada@example.com',
      password: '{{mailPassword}}',
      clientName: 'ci.example.com',
      send: { from: 'ada@example.com', to: 'bob@example.com', subject: 'Hi', text: 'Hello' },
    });
    expect(r.ctx.status).toBe(200);
    expect(seen.lines.slice(0, 2)).toEqual(['EHLO ci.example.com', 'AUTH LOGIN']);
    expect(seen.auth).toEqual({ user: 'ada@example.com', password: PASSWORD });
    expect(r.metadata).toMatchObject({ auth: 'LOGIN' });
    expect(seen.message).toMatch(/\r\nContent-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nHello$/);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it('sends without signing in when the url has no user', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN' }));
    const r = await run({ url: `smtp://127.0.0.1:${port}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'Hello' } });
    expect(r.ctx.status).toBe(200);
    expect(seen.lines).toEqual(['EHLO [127.0.0.1]', 'MAIL FROM:<ada@example.com>', 'RCPT TO:<bob@example.com>', 'DATA', 'QUIT']);
    expect(r.metadata).toMatchObject({ auth: 'none' });
  });

  it('a server that says no fails the step with its words: a wrong password, every recipient refused, no way to sign in', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN' }));
    const wrong = await run({ url: `smtp://ada:wrong-${PASSWORD}@127.0.0.1:${port}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } });
    expect(wrong.ctx.status).toBe(535);
    expect(wrong.checks).toHaveLength(1);
    expect(wrong.checks![0]).toMatchObject({ passed: false, type: 'mail' });
    expect(wrong.checks![0]!.message).toMatch(/refused: The server refused the user and password: 535 5\.7\.8 Bad credentials for ada: /);
    expect(body(wrong)).toMatchObject({ code: 535 });
    // (the server repeated the password: it is not in what the step gives)
    expect(seen.auth?.password).toBe(`wrong-${PASSWORD}`);
    expect(JSON.stringify(wrong)).not.toContain(PASSWORD);
    expect(seen.lines).not.toContain('DATA');

    const nobody = await run({ url: `smtp://127.0.0.1:${port}`, send: { from: 'ada@example.com', to: ['nobody@example.com', 'nobody2@example.com'], text: 'x' } });
    expect(nobody.ctx.status).toBe(550);
    expect(nobody.checks![0]!.message).toMatch(/refused every recipient: nobody@example\.com \(550 5\.1\.1 No such user here 5\.1\.1 Try postmaster\); nobody2@example\.com/);
    expect(seen.lines.filter((l) => l === 'DATA')).toHaveLength(0);

    const cram = newSmtpSeen();
    const cramPort = await serve(smtpServer(cram, { auth: 'CRAM-MD5' }));
    const none = await run({ url: `smtp://ada:${PASSWORD}@127.0.0.1:${cramPort}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } });
    expect(none.ctx.status).toBe(500);
    expect(none.checks![0]!.message).toMatch(/AUTH PLAIN or LOGIN\): it offers CRAM-MD5/);
    expect(cram.lines).toEqual(['EHLO [127.0.0.1]', 'QUIT']);
  });

  it('requireTls: true does not sign in or send on a server without STARTTLS', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN' }));
    const r = await run({ url: `smtp://ada:${PASSWORD}@127.0.0.1:${port}`, requireTls: true, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } });
    expect(r.ctx.status).toBe(500);
    expect(r.checks![0]!.message).toMatch(/does not offer STARTTLS/);
    expect(seen.lines).toEqual(['EHLO [127.0.0.1]', 'QUIT']);
    expect(seen.auth).toBeUndefined();
  });

  it('refuses a header value that got a line break from a variable, before it connects', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen));
    const base = { from: 'ada@example.com', to: 'bob@example.com', text: 'x' };
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send: { ...base, subject: '{{evil}}' } })).rejects.toMatchObject({
      name: 'ConfigurationError',
      message: expect.stringMatching(/subject: has a line break/),
    });
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send: { ...base, headers: { 'X-Note': 'a {{evil}}' } } })).rejects.toMatchObject({ name: 'ConfigurationError' });
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send: { ...base, to: 'bob@example.com, {{evil}} <x@example.com>' } })).rejects.toMatchObject({ name: 'ConfigurationError' });
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send: { ...base, from: 'ada@example.com>\r\nRCPT TO:<x@example.com' } })).rejects.toMatchObject({ name: 'ConfigurationError' });
    await new Promise((ok) => setTimeout(ok, 50));
    expect(seen.connections).toBe(0);
    expect(seen.lines).toEqual([]);
  });

  it('a server that does not answer ends at the time limit; a closed port is a network error; a cancelled run stops', async () => {
    const port = await serve(async () => new Promise(() => undefined));
    const t0 = Date.now();
    await expect(run({ url: `smtp://ada:${PASSWORD}@127.0.0.1:${port}`, timeoutMs: 300, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: `smtp://127.0.0.1:${port} did not send an answer within 300 ms`,
    });
    expect(Date.now() - t0).toBeLessThan(4000);

    const gone = await serve(async (w) => void w.s.destroy());
    await expect(run({ url: `smtp://127.0.0.1:${gone}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } })).rejects.toMatchObject({ name: 'NetworkError' });

    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await expect(run({ url: `smtp://127.0.0.1:${port}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } }, { signal: stop.signal })).rejects.toMatchObject({
      name: 'CancelledError',
    });

    const junk = await serve(async (w) => void w.say('HTTP/1.1 400 Bad Request\r\n\r\n'));
    await expect(run({ url: `smtp://127.0.0.1:${junk}`, send: { from: 'ada@example.com', to: 'bob@example.com', text: 'x' } })).rejects.toMatchObject({
      name: 'ProtocolError',
      message: expect.stringMatching(/did not answer like a mail server \(SMTP\)/),
    });
  });
});

describe('mail step: POP3', () => {
  let box: Pop3Box;
  let port: number;
  beforeAll(async () => {
    box = { lines: [], messages: [{ raw: simple('First', 'team@example.com', 'One.') }, { raw: simple('Gone', 'team@example.com', 'Deleted before.'), deleted: true }, { raw: SAMPLE }] };
    port = await serve(pop3Server(box));
  });
  const url = () => `pop3://ada:{{mailPassword}}@127.0.0.1:${port}`;

  it('lists the messages by number and size', async () => {
    box.lines.length = 0;
    const r = await run({ url: url(), list: true });
    expect(r.ctx.status).toBe(200);
    expect(box.lines).toEqual(['USER ada', `PASS ${PASSWORD}`, 'LIST', 'QUIT']);
    expect(body(r)).toEqual({
      count: 2,
      messages: [
        { number: 1, size: Buffer.byteLength(box.messages[0]!.raw) },
        { number: 3, size: Buffer.byteLength(SAMPLE) },
      ],
    });
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(r.input).toBe(`pop3://127.0.0.1:${port} · list`);
  });

  it('reads the last message and a message by number: the parsed message is the body', async () => {
    box.lines.length = 0;
    const last = await run({ url: url(), fetch: 'last' });
    expect(last.ctx.status).toBe(200);
    expect(box.lines).toEqual(['USER ada', `PASS ${PASSWORD}`, 'STAT', 'LIST', 'RETR 3', 'QUIT']);
    expect(body(last).number).toBe(3);
    // (the line that begins with a dot came with two and is read with one)
    expectSample(body(last));
    const first = await run({ url: url(), fetch: 1 });
    expect(body(first)).toMatchObject({
      number: 1,
      subject: 'First',
      from: 'team@example.com',
      to: ['ada@example.com'],
      cc: [],
      text: 'One.\r\n',
      html: '',
      attachments: [],
      links: [],
      date: '2026-12-01T08:00:00.000Z',
    });
  });

  it('deletes a message only with write: true, and the deletion happens at QUIT', async () => {
    box.lines.length = 0;
    expect(() => mailSampler.read({ url: 'pop3://h', delete: 1 }, where)).toThrow(/write: true/);
    const r = await run({ url: url(), write: true, delete: 1 });
    expect(body(r)).toEqual({ deleted: 1 });
    expect(box.lines.slice(2)).toEqual(['DELE 1', 'QUIT']);
    expect(box.messages[0]!.deleted).toBe(true);
    box.messages[0]!.deleted = false;
  });

  it('-ERR fails the step with the server’s words: no such message, a wrong password (which is not shown)', async () => {
    const missing = await run({ url: url(), fetch: 9 });
    expect(missing.ctx.status).toBe(500);
    expect(body(missing)).toEqual({ error: 'The server refused to give message 9: -ERR no such message', code: 500 });
    expect(missing.checks![0]).toMatchObject({ passed: false, message: `pop3://127.0.0.1:${port} refused: The server refused to give message 9: -ERR no such message` });
    box.lines.length = 0;
    // a password too short for the redactor to keep
    const wrong = await run({ url: `pop3://ada:pw1@127.0.0.1:${port}`, list: true });
    expect(wrong.ctx.status).toBe(500);
    expect(wrong.checks![0]!.message).toMatch(/refused the user and password: -ERR \[AUTH\] Invalid login for ada: \*\*\*/);
    expect(JSON.stringify(wrong)).not.toContain('pw1');
    expect(box.lines).toEqual(['USER ada', 'PASS pw1', 'QUIT']);
    const stls = await run({ url: url(), startTls: true, list: true });
    expect(stls.checks![0]!.message).toMatch(/refused STLS/);
    expect(box.lines).not.toContain(`PASS ${PASSWORD}`);
  });
});

describe('mail step: IMAP', () => {
  let box: ImapBox;
  let port: number;
  beforeAll(async () => {
    box = newImapBox();
    port = await serve(imapServer(box));
  });
  const url = () => `imap://ada:{{mailPassword}}@127.0.0.1:${port}`;
  const fresh = () => {
    const b = newImapBox();
    box.raw.length = 0;
    box.commands.length = 0;
    box.messages.splice(0, box.messages.length, ...b.messages);
  };

  it('searches: LOGIN, EXAMINE, a SEARCH with quoted strings, then the headers of the newest messages', async () => {
    fresh();
    const r = await run({ url: url(), search: { subject: 'report', unseen: true } });
    expect(r.ctx.status).toBe(200);
    expect(box.raw).toEqual([`A1 LOGIN "ada" "${PASSWORD}"`, 'A2 EXAMINE "INBOX"', 'A3 UID SEARCH UNSEEN SUBJECT "report"', 'A4 UID FETCH 9 (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER])', 'A5 LOGOUT']);
    const b = body(r) as { count: number; messages: Array<Record<string, unknown>> };
    expect(b.count).toBe(1);
    expect(b.messages).toEqual([
      {
        uid: 9,
        size: Buffer.byteLength(box.messages[2]!.raw),
        seen: false,
        flags: [],
        from: 'Reports <reports@example.com>',
        to: ['ada@example.com'],
        cc: [],
        subject: 'Weekly report',
        date: '2026-12-01T08:00:00.000Z',
        messageId: '<Weeklyreport@example.com>',
        headers: expect.objectContaining({ subject: 'Weekly report' }),
      },
    ]);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(r.input).toBe(`imap://127.0.0.1:${port} · INBOX · search`);

    // everything, the newest `limit` first; headers are decoded
    fresh();
    const all = body(await run({ url: url(), search: true, limit: 2 })) as { count: number; messages: Array<Record<string, unknown>> };
    expect(box.raw.slice(2, 4)).toEqual(['A3 UID SEARCH ALL', 'A4 UID FETCH 9,7 (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER])']);
    expect(all.count).toBe(3);
    expect(all.messages.map((m) => m.uid)).toEqual([9, 7]);
    expect(all.messages[1]).toMatchObject({ subject: 'Bestätige deine Adreße', from: 'José Martín <jose@example.com>', to: ['ada@example.com', '"Bob, Jr." <bob@example.com>'], seen: false });
    // reading the headers did not mark anything as seen
    expect(box.messages.map((m) => m.flags.has('\\Seen'))).toEqual([true, false, false]);
  });

  it('puts the step’s text into the SEARCH safely: quotes escaped, a literal for line breaks and other alphabets, a date', async () => {
    fresh();
    await run({ url: url(), search: { from: 'say "hi" \\ there', since: '2026-12-01' } });
    expect(box.raw[2]).toBe('A3 UID SEARCH SINCE 1-Dec-2026 FROM "say \\"hi\\" \\\\ there"');
    expect(box.commands[2]).toEqual(['UID', 'SEARCH', 'SINCE', '1-Dec-2026', 'FROM', 'say "hi" \\ there']);

    // a text that tries to end the command and start another: the server gets one command, the text as it is
    fresh();
    const attack = 'x" OR ALL\r\nA9 DELETE INBOX';
    const r = await run({ url: url(), search: { subject: attack, text: 'report' } });
    expect(body(r)).toEqual({ count: 0, messages: [] });
    expect(box.commands.map((c) => c.slice(0, 2).join(' '))).toEqual(['LOGIN ada', 'EXAMINE INBOX', 'UID SEARCH', 'LOGOUT']);
    expect(box.commands[2]).toEqual(['UID', 'SEARCH', 'SUBJECT', attack, 'TEXT', 'report']);
    expect(box.raw[2]).toBe(`A3 UID SEARCH SUBJECT {${attack.length}}\r\n${attack} TEXT "report"`);

    // letters outside ASCII: CHARSET UTF-8 and a literal counted in bytes
    fresh();
    const found = body(await run({ url: url(), search: { subject: 'Adreße' } })) as { messages: Array<{ uid: number }> };
    expect(box.raw[2]).toBe('A3 UID SEARCH CHARSET UTF-8 SUBJECT {7}\r\nAdreße');
    expect(found.messages.map((m) => m.uid)).toEqual([7]);
    expect(searchCommand({ unseen: true, since: new Date('2026-01-09T00:00:00Z'), to: 'ada' })).toEqual(['UID SEARCH', 'UNSEEN', 'SINCE 9-Jan-2026', 'TO', { text: 'ada' }]);
    expect(imapDate(new Date('2026-12-31T23:59:59Z'))).toBe('31-Dec-2026');
  });

  it('reads a message by uid and the last one: the literal is read by its length, and nothing is marked as seen', async () => {
    fresh();
    const r = await run({ url: url(), fetch: '{{uid}}' });
    expect(r.ctx.status).toBe(200);
    expect(box.raw.slice(1, 3)).toEqual(['A2 EXAMINE "INBOX"', 'A3 UID FETCH 7 (UID FLAGS BODY.PEEK[])']);
    expect(body(r)).toMatchObject({ uid: 7, seen: false, flags: [] });
    expectSample(body(r));
    expect(box.messages[1]!.flags.size).toBe(0);
    fresh();
    const last = await run({ url: url(), fetch: 'last' });
    expect(box.raw[2]).toBe('A3 FETCH 3 (UID FLAGS BODY.PEEK[])');
    expect(body(last)).toMatchObject({ uid: 9, subject: 'Weekly report', links: ['https://reports.example.com/w49'] });
    expect(r.ctx.text).toContain('482913');
  });

  it('reads the values of an answer: lists, quoted strings, NIL, literals with ) and {n} inside', () => {
    expect(
      imapValues([
        '* 2 FETCH (UID 7 FLAGS (\\Seen $Junk) ENVELOPE (NIL "a \\"b\\" c" ((NIL NIL "ada" "example.com"))) BODY[HEADER.FIELDS (FROM TO)] ',
        Buffer.from('From: x) {3}\r\n'),
        ' RFC822.SIZE 12)',
      ]),
    ).toEqual([
      '*',
      '2',
      'FETCH',
      [
        'UID',
        '7',
        'FLAGS',
        ['\\Seen', '$Junk'],
        'ENVELOPE',
        [null, 'a "b" c', [[null, null, 'ada', 'example.com']]],
        'BODY[HEADER.FIELDS (FROM TO)]',
        Buffer.from('From: x) {3}\r\n'),
        'RFC822.SIZE',
        '12',
      ],
    ]);
  });

  it('waits for a message that is still on its way: NOOP and SEARCH until it is there', async () => {
    fresh();
    setTimeout(
      () =>
        box.messages.push({
          uid: 12,
          flags: new Set(),
          raw: simple('Your sign-in code', 'Login <login@example.com>', 'Your code is 771204. Or open https://app.example.com/login?code=771204'),
          subject: 'Your sign-in code',
          from: 'login@example.com',
          date: new Date(),
        }),
      400,
    );
    const t0 = Date.now();
    const r = await run({ url: url(), waitFor: { subject: 'sign-in code', from: 'login@', timeoutMs: 4000 } });
    expect(r.ctx.status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    expect(Date.now() - t0).toBeLessThan(4500);
    expect(body(r)).toMatchObject({ uid: 12, subject: 'Your sign-in code', links: ['https://app.example.com/login?code=771204'] });
    expect(/code is (\d{6})/.exec(String(body(r).text))?.[1]).toBe('771204');
    const verbs = box.commands.map((c) => c.slice(0, c[0] === 'UID' ? 2 : 1).join(' '));
    expect(verbs.slice(0, 3)).toEqual(['LOGIN', 'EXAMINE', 'UID SEARCH']);
    expect(verbs).toContain('NOOP');
    expect(verbs.slice(-3)).toEqual(['UID SEARCH', 'UID FETCH', 'LOGOUT']);
    expect(box.raw.filter((l) => /UID SEARCH/.test(l)).every((l) => l.endsWith('UID SEARCH SUBJECT "sign-in code" FROM "login@"'))).toBe(true);

    // a message that is there already is found at once
    fresh();
    const now = await run({ url: url(), waitFor: { text: 'welcome' } });
    expect(body(now)).toMatchObject({ uid: 4, subject: 'Welcome', seen: true });
    expect(box.commands.some((c) => c[0] === 'NOOP')).toBe(false);
  });

  it('a wait that ends without the message is a timeout that says what it waited for, and still says LOGOUT', async () => {
    fresh();
    await expect(run({ url: url(), waitFor: { subject: 'never sent', timeoutMs: 300 } })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'No message (subject "never sent") came to INBOX within 300 ms',
    });
    expect(box.raw[box.raw.length - 1]).toMatch(/^A\d+ LOGOUT$/);
    // the step's own limit is the shorter one: the wait ends a second before it
    fresh();
    await expect(run({ url: url(), timeoutMs: 1300, waitFor: { subject: 'never sent', timeoutMs: 60000 } })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'No message (subject "never sent") came to INBOX within 500 ms',
    });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 150);
    await expect(run({ url: url(), waitFor: { subject: 'never sent', timeoutMs: 4000 } }, { signal: stop.signal })).rejects.toMatchObject({ name: 'CancelledError' });
  });

  it('deletes and marks as seen only with write: true (SELECT, STORE, EXPUNGE of that message)', async () => {
    fresh();
    expect(() => mailSampler.read({ url: 'imap://h', delete: 4 }, where)).toThrow(/write: true/);
    box.messages[2]!.flags.add('\\Deleted'); // somebody else's deletion that is waiting
    const r = await run({ url: url(), write: true, delete: 4 });
    expect(body(r)).toEqual({ deleted: 4 });
    expect(box.raw).toEqual([`A1 LOGIN "ada" "${PASSWORD}"`, 'A2 SELECT "INBOX"', 'A3 CAPABILITY', 'A4 UID STORE 4 +FLAGS (\\Deleted)', 'A5 UID EXPUNGE 4', 'A6 LOGOUT']);
    expect(box.messages.map((m) => m.uid)).toEqual([7, 9]);

    fresh();
    const seen = await run({ url: url(), write: true, markSeen: 9 });
    expect(body(seen)).toEqual({ seen: 9 });
    expect(box.raw.slice(1, 3)).toEqual(['A2 SELECT "INBOX"', 'A3 UID STORE 9 +FLAGS (\\Seen)']);
    expect(box.messages[2]!.flags.has('\\Seen')).toBe(true);

    fresh();
    const missing = await run({ url: url(), write: true, delete: 99 });
    expect(missing.ctx.status).toBe(500);
    expect(missing.checks![0]!.message).toMatch(/There is no message with uid 99 in INBOX/);
    expect(box.raw.some((l) => /EXPUNGE/.test(l))).toBe(false);
    expect(box.messages).toHaveLength(3);

    // a server without UID EXPUNGE: plain EXPUNGE
    const old = newImapBox();
    const oldPort = await serve(imapServer(old, { uidplus: false }));
    await run({ url: `imap://ada:${PASSWORD}@127.0.0.1:${oldPort}`, write: true, delete: 7 });
    expect(old.raw.slice(3, 5)).toEqual(['A4 UID STORE 7 +FLAGS (\\Deleted)', 'A5 EXPUNGE']);
    expect(old.messages.map((m) => m.uid)).toEqual([4, 9]);
  });

  it('NO and BAD fail the step with the server’s words: a wrong password (not shown), an unknown mailbox, a missing message', async () => {
    fresh();
    const wrong = await run({ url: `imap://ada:not-${PASSWORD}@127.0.0.1:${port}`, search: true });
    expect(wrong.ctx.status).toBe(500);
    expect(wrong.checks).toHaveLength(1);
    expect(wrong.checks![0]!.message).toMatch(/refused: The server refused the user and password: NO \[AUTHENTICATIONFAILED\] Invalid credentials for ada: /);
    expect(JSON.stringify(wrong)).not.toContain(PASSWORD);
    expect(box.raw.map((l) => l.split(' ')[1])).toEqual(['LOGIN', 'LOGOUT']);

    const mailbox = await run({ url: url(), mailbox: 'Archive "2026"', search: true });
    expect(body(mailbox)).toEqual({ error: 'The server refused to open the mailbox Archive "2026": NO [NONEXISTENT] Unknown mailbox: Archive "2026"', code: 500 });
    expect(box.raw).toContain('A2 EXAMINE "Archive \\"2026\\""');

    const missing = await run({ url: url(), fetch: 5 });
    expect(missing.checks![0]!.message).toMatch(/There is no message with uid 5 in INBOX/);

    box.messages.length = 0;
    const empty = await run({ url: url(), fetch: 'last' });
    expect(empty.checks![0]!.message).toMatch(/INBOX is empty/);

    const startTls = await run({ url: url(), startTls: true, search: true });
    expect(startTls.checks![0]!.message).toMatch(/refused STARTTLS/);
    expect(box.raw.slice(-2).map((l) => l.split(' ')[1])).toEqual(['STARTTLS', 'LOGOUT']);
  });

  it('a variable that is not a number is refused when the step runs', async () => {
    await expect(run({ url: url(), fetch: '{{evil}}' })).rejects.toMatchObject({ name: 'ConfigurationError' });
    await expect(run({ url: '{{nowhere}}', fetch: 1 })).rejects.toMatchObject({ name: 'ConfigurationError', message: expect.stringMatching(/is not smtp:\/\/, pop3:\/\/ or imap:\/\//) });
  });
});

describe('mail step: TLS', () => {
  const send = { from: 'ada@example.com', to: 'bob@example.com', subject: 'Hi', text: 'Hello' };

  it('SMTP switches to TLS when the server offers STARTTLS, and signs in only after it', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN', starttls: true }));
    const r = await run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${port}`, insecure: true, requireTls: true, send });
    expect(r.ctx.status).toBe(200);
    expect(seen.lines).toEqual([
      'EHLO [127.0.0.1]',
      'STARTTLS',
      'EHLO [127.0.0.1]',
      `AUTH PLAIN ${b64(`\0ada\0${PASSWORD}`)}`,
      'MAIL FROM:<ada@example.com>',
      'RCPT TO:<bob@example.com>',
      'DATA',
      'QUIT',
    ]);
    expect(seen.securedAfter).toBe(2);
    expect(seen.message).toMatch(/\r\n\r\nHello$/);
    expect(r.metadata).toMatchObject({ tls: true, auth: 'PLAIN' });

    // a certificate that is not trusted ends the step before the password is sent
    const strict = newSmtpSeen();
    const strictPort = await serve(smtpServer(strict, { auth: 'PLAIN', starttls: true }));
    await expect(run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${strictPort}`, send })).rejects.toMatchObject({ name: 'NetworkError' });
    expect(strict.lines).toEqual(['EHLO [127.0.0.1]', 'STARTTLS']);
    expect(strict.auth).toBeUndefined();
  });

  it('does not go on when the server sent more in the clear after agreeing to TLS', async () => {
    const seen = newSmtpSeen();
    const port = await serve(smtpServer(seen, { auth: 'PLAIN', starttls: true, afterStartTls: '250-injected\r\n250 AUTH PLAIN\r\n' }));
    await expect(run({ url: `smtp://ada:{{mailPassword}}@127.0.0.1:${port}`, insecure: true, send })).rejects.toMatchObject({
      name: 'ProtocolError',
      message: expect.stringMatching(/before TLS began/),
    });
    expect(seen.auth).toBeUndefined();
  });

  it('POP3 (STLS) and IMAP (STARTTLS) switch to TLS before the password when the step says startTls: true', async () => {
    const pop: Pop3Box = { lines: [], messages: [{ raw: SAMPLE }] };
    const popPort = await serve(pop3Server(pop, { stls: true }));
    const p = await run({ url: `pop3://ada:{{mailPassword}}@127.0.0.1:${popPort}`, startTls: true, insecure: true, fetch: 'last' });
    expect(pop.lines).toEqual(['STLS', 'USER ada', `PASS ${PASSWORD}`, 'STAT', 'LIST', 'RETR 1', 'QUIT']);
    expectSample(body(p));
    expect(p.metadata).toMatchObject({ tls: true });

    const box = newImapBox();
    const imapPort = await serve(imapServer(box, { uidplus: true, starttls: true }));
    const i = await run({ url: `imap://ada:{{mailPassword}}@127.0.0.1:${imapPort}`, startTls: true, insecure: true, fetch: 7 });
    expect(box.raw.map((l) => l.split(' ')[1])).toEqual(['STARTTLS', 'LOGIN', 'EXAMINE', 'UID', 'LOGOUT']);
    expectSample(body(i));
    expect(i.metadata).toMatchObject({ tls: true, mailbox: 'INBOX' });
  });

  it('imaps:// and smtps:// speak TLS from the first byte', async () => {
    const box = newImapBox();
    const imapPort = await serve(imapServer(box), true);
    const i = await run({ url: `imaps://ada:{{mailPassword}}@127.0.0.1:${imapPort}`, insecure: true, search: { subject: 'welcome' } });
    expect((body(i).messages as Array<{ uid: number }>).map((m) => m.uid)).toEqual([4]);
    expect(i.metadata).toMatchObject({ tls: true, server: `imaps://127.0.0.1:${imapPort}` });
    await expect(run({ url: `imaps://ada:{{mailPassword}}@127.0.0.1:${imapPort}`, search: true })).rejects.toMatchObject({ name: 'NetworkError' });

    const seen = newSmtpSeen();
    const smtpPort = await serve(smtpServer(seen, { auth: 'LOGIN' }), true);
    const s = await run({ url: `smtps://ada:{{mailPassword}}@127.0.0.1:${smtpPort}`, insecure: true, requireTls: true, send });
    expect(s.ctx.status).toBe(200);
    expect(seen.auth).toEqual({ user: 'ada', password: PASSWORD });
    expect(s.metadata).toMatchObject({ tls: true, auth: 'LOGIN' });
  });
});
