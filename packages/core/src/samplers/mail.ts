/**
 * The mail step: send a message with SMTP, or read a mailbox with POP3 or IMAP. The scheme of `url:` says which.
 *
 *   - name: Send the invitation
 *     type: mail
 *     url: "smtp://{{smtpUser}}:{{smtpPassword}}@mail.example.com:587"   # smtps:// for TLS from the start (465)
 *     requireTls: true                     # refuse to go on when the server offers no STARTTLS
 *     send:
 *       from: Ada <ada@example.com>
 *       to: [bob@example.com]              # or "bob@example.com, eve@example.com"; also cc:, bcc:
 *       subject: Your invitation
 *       text: "Open https://app.example.com/invite/{{code}}"
 *       html: "<a href='https://app.example.com/invite/{{code}}'>Open</a>"
 *       headers: { X-Campaign: spring }
 *       attachments: [{ name: terms.txt, content: "…", contentType: text/plain }]   # or contentBase64:
 *     assertions: [{ type: equals, path: $.rejected.length, expected: 0 }]
 *
 *   - name: Wait for the confirmation mail
 *     type: mail
 *     url: "imap://{{imapUser}}:{{imapPassword}}@mail.example.com:143"   # imaps:// for TLS from the start (993)
 *     startTls: true
 *     mailbox: INBOX
 *     waitFor: { subject: Confirm your address, timeoutMs: 20000 }
 *     timeoutMs: 30000                     # the step's own limit: longer than the wait
 *     extract: { confirmLink: "$.links[0]" }
 *
 *   - { name: Newest mail, type: mail, url: "pop3://{{user}}:{{password}}@mail.example.com:110", fetch: last }
 *
 * What a step does (one thing per step):
 *   smtp://, smtps://   send: { … }                         body { accepted: [..], rejected: [{ address, code, message }], response, messageId }
 *   pop3://, pop3s://   list: true                          body { count, messages: [{ number, size }] }
 *                       fetch: 3 | last                     body: the message
 *                       delete: 3        (write: true)      body { deleted: 3 }
 *   imap://, imaps://   search: { subject, from, to, text, since, unseen } with limit: (10, at most 50)
 *                                                           body { count, messages: [{ uid, size, seen, flags, from, to, cc, subject, date, messageId, headers }] }, newest first
 *                       fetch: uid | last                   body: the message (with uid)
 *                       waitFor: { subject | from | to | text, since, unseen, timeoutMs }   looks every second; body: the newest message that matches
 *                       delete: uid, markSeen: uid   (write: true)   body { deleted: uid } / { seen: uid }
 *                                                           (`expungedAll: true` with it when the server has no UID EXPUNGE:
 *                                                           every message that was marked as deleted went with this one)
 *
 * A message, wherever it is read: `{ from, to: [..], cc: [..], subject, date, messageId, text, html, headers: { … },
 * attachments: [{ name, contentType, size }], links: [..] }`. `links` are the http(s) addresses in the text and the HTML.
 *
 * An answer of the server that says no (a 5xx of SMTP, -ERR, NO or BAD) fails the step with the server's words:
 * `status` is the SMTP code (or 500) and the body is `{ error, code }`. When it worked `status` is 200. A step that
 * sends, deletes or marks changes data: a production environment asks first. The password is never in the results.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { TestBase } from '../model/types.js';
import type { Sampler, SamplerResult } from '../runner/samplers.js';
import { tlsServerName } from './tcp.js';
import { isLocalHost } from '../net/local-host.js';
import { MAX_MESSAGE_BYTES, splitAddresses, type MailAttachment } from './mail-message.js';
import { smtpSend } from './mail-smtp.js';
import { pop3Run } from './mail-pop3.js';
import { imapRun, type ImapCriteria } from './mail-imap.js';

export interface MailSend {
  from: string;
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: MailAttachment[];
}

export interface MailSearch {
  subject?: string;
  from?: string;
  to?: string;
  text?: string;
  /** A date (2026-12-05): messages that arrived on it or later. */
  since?: string;
  unseen?: boolean;
}

/** (`type: 'mail'` is not one of TestBase's types until the step type is wired in: the rest of TestBase is taken as it is.) */
export interface MailTest extends Omit<TestBase, 'type'> {
  type: 'mail';
  /** smtp://, smtps://, pop3://, pop3s://, imap:// or imaps://, with user:password@ before the host. */
  url: string;
  /** Instead of the user and password in the URL (a password with @ or / in it is easier here). */
  user?: string;
  password?: string;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  /** SMTP: stop when the connection cannot be made secure. */
  requireTls?: boolean;
  /** POP3 and IMAP: switch to TLS (STLS / STARTTLS) before the password is sent. */
  startTls?: boolean;
  /** Send the password without TLS to a server outside this computer's network (refused otherwise). */
  allowClearPassword?: boolean;
  /** The step may delete or mark messages. */
  write?: boolean;
  /** SMTP: the name the step gives in EHLO (default [127.0.0.1]). */
  clientName?: string;
  send?: MailSend;
  list?: boolean;
  fetch?: number | string;
  delete?: number | string;
  mailbox?: string;
  search?: MailSearch;
  limit?: number;
  waitFor?: MailSearch & { timeoutMs?: number };
  markSeen?: number | string;
}

export type MailProtocol = 'smtp' | 'pop3' | 'imap';

const SCHEMES: Record<string, { protocol: MailProtocol; tls: boolean; port: number }> = {
  smtp: { protocol: 'smtp', tls: false, port: 587 },
  smtps: { protocol: 'smtp', tls: true, port: 465 },
  pop3: { protocol: 'pop3', tls: false, port: 110 },
  pop3s: { protocol: 'pop3', tls: true, port: 995 },
  imap: { protocol: 'imap', tls: false, port: 143 },
  imaps: { protocol: 'imap', tls: true, port: 993 },
};

/** The longest line a server may send. */
const MAX_LINE = 1024 * 1024;
/** The most bytes of a server kept before they are read: the largest message, and room for the lines around it. */
const MAX_BUFFERED = MAX_MESSAGE_BYTES + 2 * MAX_LINE;

export interface MailAddress {
  scheme: string;
  protocol: MailProtocol;
  tls: boolean;
  host: string;
  port: number;
  user?: string;
  password?: string;
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** `imap://user:password@host:143`: its parts. The user and password end at the last @, so a password may have an @ in it. */
export function parseMailUrl(text: string): MailAddress | undefined {
  const m = /^([a-z0-9]+):\/\/(?:(.*)@)?(\[[^\]]+\]|[^:/?#@\s]+)(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!m) return undefined;
  const scheme = m[1]!.toLowerCase();
  const kind = SCHEMES[scheme];
  if (!kind) return undefined;
  const port = m[4] ? Number(m[4]) : kind.port;
  if (port < 1 || port > 65535) return undefined;
  const info = m[2];
  const colon = info === undefined ? -1 : info.indexOf(':');
  const user = info === undefined ? undefined : decoded(colon < 0 ? info : info.slice(0, colon));
  const password = info === undefined || colon < 0 ? undefined : decoded(info.slice(colon + 1));
  return { scheme, protocol: kind.protocol, tls: kind.tls, host: m[3]!.replace(/^\[|\]$/g, ''), port, ...(user ? { user } : {}), ...(password ? { password } : {}) };
}

/** The server said no: the step fails with its words, it does not crash. */
export class MailRefused extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'MailRefused';
  }
}

/**
 * One connection to a mail server: lines and counted bytes in, bytes out, and the switch to TLS in the middle
 * (STARTTLS, STLS). Every wait ends at the step's time limit, when the run is cancelled, or when the server goes away.
 */
export class MailConn {
  secure: boolean;
  private socket!: Socket;
  /** What came and was not read yet. With `store`: the part of it that is used, with room behind it for what comes next. */
  private buf: Buffer = Buffer.alloc(0);
  private store?: Buffer;
  private storeEnd = 0;
  private failed?: ApsError;
  private waiter?: { take: () => Buffer | undefined; ok: (b: Buffer) => void; fail: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
  private readonly until: number;
  private readonly onAbort = () => this.fail(new ApsError('CancelledError', 'Cancelled'));

  private constructor(private o: { name: string; host: string; port: number; tls: boolean; tlsWith: ConnectionOptions; timeoutMs: number; signal: AbortSignal }) {
    this.secure = o.tls;
    this.until = performance.now() + o.timeoutMs;
  }

  get name(): string {
    return this.o.name;
  }

  static async open(o: { name: string; host: string; port: number; tls: boolean; tlsWith: ConnectionOptions; timeoutMs: number; signal: AbortSignal }): Promise<MailConn> {
    const c = new MailConn(o);
    if (o.signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
    o.signal.addEventListener('abort', c.onAbort, { once: true });
    const from = currentSourceAddress(); // under load: this user's own address
    const socket = o.tls
      ? tlsConnect({
          host: o.host,
          port: o.port,
          lookup: policyLookup as never,
          ...(from ? { localAddress: from } : {}),
          servername: tlsServerName(o.host),
          ...o.tlsWith,
        })
      : netConnect({ host: o.host, port: o.port, lookup: policyLookup as never, ...(from ? { localAddress: from } : {}) });
    try {
      await c.ready(socket, o.tls ? 'secureConnect' : 'connect', 'connect');
    } catch (e) {
      c.close();
      throw e;
    }
    return c;
  }

  /** Wait until the socket is connected (or its TLS is up), then read from it. */
  private ready(socket: Socket, event: string, doing: string): Promise<void> {
    this.socket = socket;
    return new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => done(new ApsError('TimeoutError', `${this.o.name} did not ${doing} within ${this.o.timeoutMs} ms`)), Math.max(1, this.until - performance.now()));
      const done = (e?: Error) => {
        clearTimeout(timer);
        socket.removeListener('error', onError);
        this.o.signal.removeEventListener('abort', onAbort);
        if (e) {
          socket.destroy();
          return fail(e);
        }
        socket.on('data', (d: Buffer) => this.onData(d));
        socket.on('error', (err) => this.fail(new ApsError('NetworkError', `${this.o.name}: ${err.message}`)));
        socket.on('close', () => this.fail(new ApsError('NetworkError', `${this.o.name} closed the connection`)));
        ok();
      };
      const onError = (err: Error) => done(new ApsError('NetworkError', `${this.o.name}: ${err.message}`));
      const onAbort = () => done(new ApsError('CancelledError', 'Cancelled'));
      socket.once('error', onError);
      this.o.signal.addEventListener('abort', onAbort, { once: true });
      socket.once(event, () => done());
    });
  }

  /**
   * Put `d` behind what is kept. The room doubles when it runs out, so a long message is not copied anew for each piece of
   * it; bytes that were handed out are never written over.
   */
  private append(d: Buffer): void {
    if (!this.buf.length) {
      this.buf = d;
      this.store = undefined;
      return;
    }
    const kept = this.buf.length;
    if (!this.store || this.store.length - this.storeEnd < d.length) {
      const store = Buffer.allocUnsafeSlow(2 * (kept + d.length));
      this.buf.copy(store);
      this.store = store;
      this.storeEnd = kept;
    }
    d.copy(this.store, this.storeEnd);
    this.storeEnd += d.length;
    this.buf = this.store.subarray(this.storeEnd - kept - d.length, this.storeEnd);
  }

  private onData(d: Buffer): void {
    this.append(d);
    // (a server that keeps sending what nobody reads does not fill the memory)
    if (this.buf.length > MAX_BUFFERED) return this.fail(new ApsError('ProtocolError', `${this.o.name} sent more than ${MAX_BUFFERED} bytes that the step did not ask for`));
    const w = this.waiter;
    if (!w) return;
    let got: Buffer | undefined;
    try {
      got = w.take();
    } catch (e) {
      return this.fail(e as ApsError);
    }
    if (got === undefined) return;
    this.waiter = undefined;
    clearTimeout(w.timer);
    w.ok(got);
  }

  private fail(e: ApsError): void {
    this.failed ??= e;
    const w = this.waiter;
    this.waiter = undefined;
    if (w) {
      clearTimeout(w.timer);
      w.fail(this.failed);
    }
    this.socket.destroy();
  }

  private read(take: () => Buffer | undefined, what: string): Promise<Buffer> {
    return new Promise<Buffer>((ok, fail) => {
      // what already came is read first: a server may answer and close in one go
      let got: Buffer | undefined;
      try {
        got = take();
      } catch (e) {
        return fail(e as Error);
      }
      if (got !== undefined) return ok(got);
      if (this.failed) return fail(this.failed);
      const timer = setTimeout(() => this.fail(new ApsError('TimeoutError', `${this.o.name} did not send ${what} within ${this.o.timeoutMs} ms`)), Math.max(1, this.until - performance.now()));
      this.waiter = { take, ok, fail, timer };
    });
  }

  /** What to throw when the server says no (its words, and the code when the protocol has one). */
  refused(message: string, code?: number): MailRefused {
    return new MailRefused(message, code);
  }

  /** The next line, without its line break. */
  readLine(): Promise<Buffer> {
    return this.read(() => {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) {
        if (this.buf.length > MAX_LINE) throw new ApsError('ProtocolError', `${this.o.name} sent a line longer than ${MAX_LINE} bytes`);
        return undefined;
      }
      const line = this.buf.subarray(0, nl > 0 && this.buf[nl - 1] === 0x0d ? nl - 1 : nl);
      this.buf = this.buf.subarray(nl + 1);
      return line;
    }, 'an answer');
  }

  /** The next `n` bytes as they are (an IMAP literal). */
  readBytes(n: number): Promise<Buffer> {
    return this.read(() => {
      if (this.buf.length < n) return undefined;
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return out;
    }, `${n} bytes`);
  }

  write(data: string | Buffer): void {
    if (this.failed) throw this.failed;
    this.socket.write(data);
  }

  /** Switch the connection to TLS, after the server agreed to it. */
  async startTls(): Promise<void> {
    // bytes that came in the clear after the server's yes are not the server's: they must not be read as if TLS covered them
    if (this.buf.length) throw new ApsError('ProtocolError', `${this.o.name} sent more after agreeing to TLS, before TLS began: the connection is not trusted`);
    if (this.failed) throw this.failed;
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('close');
    plain.removeAllListeners('error');
    plain.on('error', () => undefined);
    try {
      // `host`: what the certificate is checked against when the url has an address (a connection handed to node:tls has
      // no name of its own: the check would be against "localhost")
      await this.ready(
        tlsConnect({ socket: plain, host: this.o.host, servername: tlsServerName(this.o.host), ...this.o.tlsWith }),
        'secureConnect',
        'finish the TLS handshake',
      );
    } catch (e) {
      // the connection is gone: a goodbye after this (QUIT, LOGOUT) fails at once, it does not wait for the time limit
      this.failed ??= e as ApsError;
      throw e;
    }
    this.secure = true;
  }

  close(): void {
    this.o.signal.removeEventListener('abort', this.onAbort);
    this.failed ??= new ApsError('NetworkError', `${this.o.name}: the connection is closed`);
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter = undefined;
    }
    this.socket?.destroy();
  }
}

/* ------------------------------------------------------------------ the step */

const OPERATIONS = ['send', 'list', 'fetch', 'delete', 'search', 'waitFor', 'markSeen'] as const;
type Operation = (typeof OPERATIONS)[number];
const ALLOWED: Record<MailProtocol, Operation[]> = { smtp: ['send'], pop3: ['list', 'fetch', 'delete'], imap: ['search', 'fetch', 'waitFor', 'delete', 'markSeen'] };
const NEEDS: Record<MailProtocol, string> = {
  smtp: 'send: { from, to, subject, text }',
  pop3: 'one of list: true, fetch: a number or last, delete: a number',
  imap: 'one of search: { … }, fetch: a uid or last, waitFor: { subject, timeoutMs }, delete: a uid, markSeen: a uid',
};
const SEARCH_KEYS = ['subject', 'from', 'to', 'text', 'since', 'unseen'];
const SEND_KEYS = ['from', 'to', 'cc', 'bcc', 'subject', 'text', 'html', 'headers', 'attachments'];
const templated = (v: unknown) => typeof v === 'string' && /\{\{/.test(v);
const present = (v: unknown) => v !== undefined && v !== null && v !== false;
const config = (message: string) => new ApsError('ConfigurationError', message);

const operationsOf = (t: Record<string, unknown>): Operation[] => OPERATIONS.filter((k) => present(t[k]));

/** One operation, one the protocol has; `write: true` for the ones that change the mailbox. */
function checkOperation(protocol: MailProtocol, scheme: string, given: Operation[], write: boolean, where: string): Operation {
  const wrong = given.filter((k) => !ALLOWED[protocol].includes(k));
  if (wrong.length) throw config(`A mail step on ${scheme}:// has no ${wrong.join(', ')}: it takes ${NEEDS[protocol]} ${where}`);
  if (given.length !== 1) throw config(`A mail step on ${scheme}:// ${given.length ? `does one thing, not ${given.join(' and ')}` : 'needs something to do'}: ${NEEDS[protocol]} ${where}`);
  const op = given[0]!;
  if ((op === 'delete' || op === 'markSeen') && !write) throw config(`${op}: changes the mailbox: say write: true if that is meant ${where}`);
  return op;
}

const addressList = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => splitAddresses(String(x))) : typeof v === 'string' ? splitAddresses(v) : []);

function readSend(v: unknown, where: string): MailSend {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw config(`send: is the message: { from, to, subject, text } ${where}`);
  const s = v as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !SEND_KEYS.includes(k));
  if (unknown.length) throw config(`send: has ${SEND_KEYS.join(', ')}, not ${unknown.join(', ')} ${where}`);
  if (typeof s.from !== 'string' || !s.from.trim()) throw config(`send: needs from: the sender's address ${where}`);
  for (const k of ['to', 'cc', 'bcc']) {
    const list = s[k];
    if (list !== undefined && list !== null && typeof list !== 'string' && !(Array.isArray(list) && list.every((x) => typeof x === 'string')))
      throw config(`send.${k}: is an address, addresses with commas between them, or a list of addresses ${where}`);
  }
  if (![s.to, s.cc, s.bcc].some((x) => addressList(x).length)) throw config(`send: needs to: at least one address (or cc:, bcc:) ${where}`);
  for (const k of ['subject', 'text', 'html']) if (s[k] !== undefined && s[k] !== null && typeof s[k] === 'object') throw config(`send.${k}: is text ${where}`);
  if (s.headers !== undefined && s.headers !== null && (typeof s.headers !== 'object' || Array.isArray(s.headers) || Object.values(s.headers).some((x) => typeof x === 'object' && x !== null)))
    throw config(`send.headers: is a map of header names to values ${where}`);
  let attachments: MailAttachment[] | undefined;
  if (s.attachments !== undefined && s.attachments !== null) {
    if (!Array.isArray(s.attachments)) throw config(`send.attachments: is a list of { name, content or contentBase64, contentType } ${where}`);
    attachments = s.attachments.map((x, i) => {
      const a = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
      const name = a.name ?? a.filename;
      if (typeof name !== 'string' || !name.trim()) throw config(`Attachment ${i + 1} needs name: the file name ${where}`);
      if ((a.content === undefined) === (a.contentBase64 === undefined)) throw config(`Attachment ${i + 1} (${name}) has content: (text) or contentBase64: (bytes), one of them ${where}`);
      if (a.contentBase64 !== undefined && !templated(a.contentBase64) && !/^[A-Za-z0-9+/=\s_-]*$/.test(String(a.contentBase64)))
        throw config(`contentBase64: of attachment ${i + 1} (${name}) is not base64 ${where}`);
      return {
        name,
        ...(a.content !== undefined ? { content: String(a.content) } : { contentBase64: String(a.contentBase64) }),
        ...(a.contentType !== undefined && a.contentType !== null ? { contentType: String(a.contentType) } : {}),
      };
    });
  }
  const text = (k: string) => (s[k] !== undefined && s[k] !== null ? { [k]: String(s[k]) } : {});
  const list = (k: string) => (s[k] !== undefined && s[k] !== null ? { [k]: s[k] as string | string[] } : {});
  return {
    from: s.from,
    ...list('to'),
    ...list('cc'),
    ...list('bcc'),
    ...text('subject'),
    ...text('text'),
    ...text('html'),
    ...(s.headers ? { headers: Object.fromEntries(Object.entries(s.headers as Record<string, unknown>).map(([k, x]) => [k, String(x ?? '')])) } : {}),
    ...(attachments?.length ? { attachments } : {}),
  };
}

function readSearch(v: unknown, key: 'search' | 'waitFor', where: string): MailSearch & { timeoutMs?: number } {
  if (v === true && key === 'search') return {};
  const keys = key === 'waitFor' ? [...SEARCH_KEYS, 'timeoutMs'] : SEARCH_KEYS;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw config(`${key}: says which messages: { ${keys.join(', ')} } ${where}`);
  const s = v as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !keys.includes(k));
  if (unknown.length) throw config(`${key}: has ${keys.join(', ')}, not ${unknown.join(', ')} ${where}`);
  const out: MailSearch & { timeoutMs?: number } = {};
  for (const k of ['subject', 'from', 'to', 'text', 'since'] as const) {
    if (s[k] === undefined || s[k] === null) continue;
    if (typeof s[k] === 'object' && !(s[k] instanceof Date)) throw config(`${key}.${k}: is text ${where}`);
    // (YAML reads 2026-12-05 as a date)
    out[k] = s[k] instanceof Date ? (s[k] as Date).toISOString().slice(0, 10) : String(s[k]);
  }
  if (out.since !== undefined && !templated(out.since) && isNaN(new Date(out.since).getTime())) throw config(`${key}.since: is a date (2026-12-05), not "${out.since}" ${where}`);
  if (s.unseen === true || s.unseen === 'true') out.unseen = true;
  if (key === 'waitFor') {
    if (!out.subject && !out.from && !out.to && !out.text) throw config(`waitFor: needs what the message is known by: subject, from, to or text ${where}`);
    if (s.timeoutMs !== undefined && s.timeoutMs !== null) {
      const ms = Number(s.timeoutMs);
      if (!Number.isInteger(ms) || ms < 100 || ms > 600_000) throw config(`waitFor.timeoutMs: is how long to wait, in milliseconds (100 to 600000) ${where}`);
      out.timeoutMs = ms;
    }
  }
  return out;
}

/** A message number or uid as written: a whole number, `last` where that is allowed, or a {{variable}}. */
function readNumber(v: unknown, key: string, last: boolean, where: string): number | string {
  if (templated(v)) return String(v);
  if (last && typeof v === 'string' && v.trim().toLowerCase() === 'last') return 'last';
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 4294967295) throw config(`${key}: is the number of a message${last ? ' or last' : ''}, not ${JSON.stringify(v)} ${where}`);
  return n;
}

function numberAtRun(v: number | string, key: string, last: boolean, name: string, resolve: (s: string) => string): number | 'last' {
  const r = readNumber(typeof v === 'string' ? resolve(v) : v, key, last, `in "${name}"`);
  if (typeof r === 'string' && r !== 'last') throw config(`${key}: of "${name}" is not a number after its variables were filled in`);
  return r as number | 'last';
}

/** The address without the user and password, for the results. */
export const shownMailAddress = (a: MailAddress) => `${a.scheme}://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`;
export const mailHostUrl = (a: MailAddress) => new URL(`http://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`);
const round = (ms: number) => Math.round(ms * 100) / 100;

const sampler = {
  type: 'mail',
  aliases: ['email'],
  summary: 'mail (send with SMTP, read a mailbox with POP3 or IMAP)',
  read(raw: Record<string, unknown>, where: string): Record<string, unknown> {
    const url = raw.url ?? raw.address ?? raw.server;
    if (typeof url !== 'string' || !url.trim()) throw config(`A mail step needs url: smtp://, pop3:// or imap:// with the server (imap://user:password@host:143) ${where}`);
    const scheme = /^([a-z0-9]+):\/\//i.exec(url.trim())?.[1]?.toLowerCase();
    if (scheme ? !SCHEMES[scheme] : !/^\s*\{\{/.test(url))
      throw config(`url: starts with smtp://, smtps://, pop3://, pop3s://, imap:// or imaps://, not "${url.replace(/\/\/.*@/, '//').slice(0, 60)}" ${where}`);
    if (!templated(url) && !parseMailUrl(url)) throw config(`url: is ${scheme}://user:password@host:port ${where}`);
    const write = raw.write === true || raw.write === 'true';
    const given = operationsOf(raw);
    if (present(raw.list) && raw.list !== true && raw.list !== 'true') throw config(`list: is true (the messages of the mailbox, by number and size) ${where}`);
    if (scheme) checkOperation(SCHEMES[scheme]!.protocol, scheme, given, write, where);
    else if (!given.length) throw config(`A mail step needs something to do: send:, list:, fetch:, search:, waitFor:, delete: or markSeen: ${where}`);
    const out: Record<string, unknown> = { url: url.trim() };
    for (const k of ['user', 'password', 'clientName', 'mailbox'] as const) {
      if (raw[k] === undefined || raw[k] === null) continue;
      if (typeof raw[k] === 'object') throw config(`${k}: is text ${where}`);
      out[k] = String(raw[k]);
    }
    Object.assign(out, readStepTls({ ...raw, insecure: raw.insecure === true || raw.insecure === 'true' }, where));
    for (const k of ['requireTls', 'startTls', 'allowClearPassword'] as const) if (raw[k] === true || raw[k] === 'true') out[k] = true;
    if (write) out.write = true;
    if (present(raw.send)) out.send = readSend(raw.send, where);
    if (present(raw.list)) out.list = true;
    if (present(raw.fetch)) out.fetch = readNumber(raw.fetch, 'fetch', true, where);
    if (present(raw.delete)) out.delete = readNumber(raw.delete, 'delete', false, where);
    if (present(raw.markSeen)) out.markSeen = readNumber(raw.markSeen, 'markSeen', false, where);
    if (present(raw.search)) out.search = readSearch(raw.search, 'search', where);
    if (present(raw.waitFor)) out.waitFor = readSearch(raw.waitFor, 'waitFor', where);
    if (raw.limit !== undefined && raw.limit !== null) {
      const limit = Number(raw.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw config(`limit: is how many messages a search gives (1 to 50) ${where}`);
      out.limit = limit;
    }
    return out;
  },
  async run(test: MailTest, scope: { resolve(text: string): string }, svc: Parameters<Sampler['run']>[2], span: Parameters<Sampler['run']>[3], signal: AbortSignal): Promise<SamplerResult> {
    const resolve = (s: string) => scope.resolve(s);
    const urlText = resolve(test.url);
    const at = parseMailUrl(urlText);
    if (!at) throw config(`The url of "${test.name}" is not smtp://, pop3:// or imap:// with a host (imap://user:password@host:143): ${urlText.replace(/\/\/.*@/, '//***@').slice(0, 80)}`);
    const user = test.user !== undefined ? resolve(test.user) : at.user;
    const password = test.password !== undefined ? resolve(test.password) : at.password;
    // SMTP sends the password as base64 (AUTH PLAIN with the user, AUTH LOGIN alone): a server may repeat that too.
    // (A short password is not one the redactor keeps: it is taken out here as well.)
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const secrets = !password ? [] : at.protocol === 'smtp' ? [b64(`\0${user ?? ''}\0${password}`), password, b64(password)] : [password];
    for (const secret of secrets) svc.redactor.addSecret(secret);
    const clean = (s: string) => svc.redactor.redactString(secrets.reduce((text, secret) => text.split(secret).join('***'), s));
    const op = checkOperation(at.protocol, at.scheme, operationsOf(test as unknown as Record<string, unknown>), !!test.write, `in "${test.name}"`);
    const name = shownMailAddress(at);
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    // a test server on this computer or its network may have no TLS; to any other the password needs it
    const clearPassword = !!test.allowClearPassword || isLocalHost(at.host);

    // everything the step sends is made ready (and refused) before a connection is opened
    let work: (conn: MailConn) => Promise<{ body: unknown; input: string; metadata?: Record<string, unknown> }>;
    if (at.protocol === 'smtp') {
      const s = scope as unknown as { resolveDeep<T>(v: T): T };
      const send = s.resolveDeep(test.send!);
      const message = {
        from: send.from,
        to: addressList(send.to),
        cc: addressList(send.cc),
        bcc: addressList(send.bcc),
        subject: send.subject,
        text: send.text,
        html: send.html,
        headers: send.headers,
        attachments: send.attachments,
      };
      if (!message.to.length && !message.cc.length && !message.bcc.length) throw config(`"${test.name}" has nobody to send to after its variables were filled in`);
      const clientName = test.clientName !== undefined ? resolve(test.clientName) : undefined;
      const sendOn = smtpSend({ message, user, password, requireTls: !!test.requireTls, clearPassword, clientName });
      work = async (conn) => {
        const r = await sendOn(conn);
        return {
          body: r.body,
          input: `${name} · send "${(message.subject ?? '').slice(0, 80)}" to ${r.recipients} recipient${r.recipients === 1 ? '' : 's'}`,
          metadata: { tls: conn.secure, auth: r.auth, bytesSent: r.bytes },
        };
      };
    } else if (at.protocol === 'pop3') {
      const what =
        op === 'list'
          ? ({ list: true } as const)
          : op === 'fetch'
            ? { fetch: numberAtRun(test.fetch!, 'fetch', true, test.name, resolve) }
            : { delete: numberAtRun(test.delete!, 'delete', false, test.name, resolve) as number };
      work = async (conn) => ({
        body: await pop3Run(conn, { user, password, startTls: !!test.startTls, clearPassword, ...what }),
        input: `${name} · ${op}${op === 'list' ? '' : ` ${'fetch' in what ? what.fetch : what.delete}`}`,
        metadata: { tls: conn.secure },
      });
    } else {
      const mailbox = test.mailbox !== undefined ? resolve(test.mailbox) : 'INBOX';
      const criteria = (c: MailSearch): ImapCriteria => {
        const since = c.since !== undefined ? new Date(resolve(c.since)) : undefined;
        if (since && isNaN(since.getTime())) throw config(`since: of "${test.name}" is not a date (2026-12-05): ${resolve(c.since!).slice(0, 40)}`);
        const text = (v: string | undefined) => (v !== undefined ? resolve(v) : undefined);
        return { subject: text(c.subject), from: text(c.from), to: text(c.to), text: text(c.text), since, unseen: !!c.unseen };
      };
      // the wait ends before the step's own limit does, so the step says what it waited for
      const wait = test.waitFor ? Math.min(test.waitFor.timeoutMs ?? 30_000, Math.max(500, timeoutMs - 1000)) : 0;
      const what =
        op === 'search'
          ? { search: criteria(test.search!), limit: test.limit ?? 10 }
          : op === 'waitFor'
            ? { waitFor: criteria(test.waitFor!), waitMs: wait }
            : op === 'fetch'
              ? { fetch: numberAtRun(test.fetch!, 'fetch', true, test.name, resolve) }
              : op === 'delete'
                ? { delete: numberAtRun(test.delete!, 'delete', false, test.name, resolve) as number }
                : { markSeen: numberAtRun(test.markSeen!, 'markSeen', false, test.name, resolve) as number };
      const said = op === 'search' || op === 'waitFor' ? '' : ` ${String((what as Record<string, unknown>)[op])}`;
      work = async (conn) => ({
        body: await imapRun(conn, { user, password, startTls: !!test.startTls, clearPassword, mailbox, write: !!test.write, signal, ...what }),
        input: `${name} · ${mailbox} · ${op}${said}`,
        metadata: { tls: conn.secure, mailbox },
      });
    }

    await assertUrlAllowed(mailHostUrl(at));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    const s = span.child(`${name} ${op}`, 'internal', { attributes: { protocol: at.protocol, operation: op } });
    const t0 = performance.now();
    let conn: MailConn | undefined;
    try {
      conn = await MailConn.open({ name, host: at.host, port: at.port, tls: at.tls, tlsWith, timeoutMs, signal });
      const r = await work(conn);
      const ms = round(performance.now() - t0);
      const text = clean(JSON.stringify(r.body));
      s.setAttributes({ durationMs: ms });
      s.end({ status: 'ok', output: text.slice(0, 16_000) });
      return {
        ctx: { status: 200, body: r.body, text, latencyMs: ms },
        input: clean(r.input),
        output: text.slice(0, 20_000),
        metadata: { server: name, protocol: at.protocol, operation: op, ...(user ? { user } : {}), ...r.metadata },
      };
    } catch (e) {
      if (!(e instanceof MailRefused)) {
        // (an error may carry the server's words: the password is taken out of them)
        const err = e instanceof ApsError ? new ApsError(e.kind, clean(e.message), { why: e.why, suggestions: e.suggestions }) : e;
        s.fail(err);
        throw err;
      }
      const ms = round(performance.now() - t0);
      const message = clean(e.message);
      const status = e.code ?? 500;
      const body = { error: message, code: status };
      s.end({ status: 'error', error: message });
      return {
        ctx: { status, body, text: message, latencyMs: ms },
        input: clean(`${name} · ${op}`),
        output: message.slice(0, 20_000),
        metadata: { server: name, protocol: at.protocol, operation: op, ...(user ? { user } : {}), refused: true },
        checks: [{ type: 'mail', name: 'server answer', passed: false, source: 'deterministic' as const, message: `${name} refused: ${message}` }],
      };
    } finally {
      conn?.close();
    }
  },
  production(test: MailTest): { action: string; changesData: boolean } {
    const op = operationsOf(test as unknown as Record<string, unknown>)[0];
    return {
      action:
        op === 'send'
          ? `Mail sent by "${test.name}"`
          : op === 'delete'
            ? `Mail deleted by "${test.name}"`
            : op === 'markSeen'
              ? `Mail marked as seen by "${test.name}"`
              : `Mailbox read by "${test.name}"`,
      changesData: op === 'send' || op === 'delete' || op === 'markSeen',
    };
  },
  targets(test: MailTest, resolve: (text: string) => string): string[] {
    const a = parseMailUrl(resolve(test.url));
    return a ? [mailHostUrl(a).origin] : [];
  },
};

/** (Typed by its own step until `mail` is one of the model's step types.) */
export const mailSampler = sampler as unknown as Sampler<TestBase> & typeof sampler;
