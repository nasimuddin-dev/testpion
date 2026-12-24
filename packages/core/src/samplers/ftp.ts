/**
 * The FTP step: sign in to an FTP server and do one thing there: list a folder, get or put a file, delete, make a
 * folder, rename, or ask a file's size. The client is written here over node:net / node:tls.
 *
 *   - name: The export is there
 *     type: ftp
 *     url: "ftp://{{ftpHost}}:21/exports"     # ftps:// (or tls: true) for TLS; the path is the folder to start in
 *     user: "{{ftpUser}}"                     # or in the URL (ftp://user:password@host); without a user: anonymous
 *     password: "{{ftpPassword}}"
 *     get: report.csv                         # one operation for a step, see below
 *     assertions: [{ type: contains, expected: "id,total" }]
 *
 * Operations and the body the checks see:
 *   list: path              { entries: [{ name, type: file | dir | link | other, size?, modified? }], raw }
 *   get: path               { text, bytes } when the file is UTF-8 text, else { base64, bytes }
 *   put: { path, content }  { path, bytes }        (or contentBase64: for bytes)
 *   delete: path            { path }
 *   mkdir: path             { path }
 *   rename: { from, to }    { from, to }
 *   size: path              { path, size }
 *
 * Passive mode only (EPSV, then PASV); the data connection always goes to the host of the control connection, never to
 * an address the server names. Transfers are binary. ftps:// is explicit TLS (AUTH TLS, then PROT P: the data
 * connection is TLS too), or implicit TLS with `implicit: true` or on port 990 (the connection is TLS from its first byte; the data
 * connection is TLS too). `get` keeps at most `maxBytes` (default 1 MiB); a longer file fails the step. A reply of the
 * server that refuses (4xx, 5xx; 530 for a wrong password) fails the step: `ctx.status` is the FTP code and the body is
 * `{ code, message }`. put, delete, mkdir and rename change data: a production environment asks first.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket, type ConnectionOptions } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';
import { tlsServerName } from './tcp.js';

// (`type: 'ftp'` is not in TestType yet, so the step is not declared as `extends TestBase`)
export interface FtpTest extends Omit<TestBase, 'type'> {
  type: 'ftp';
  /** ftp://[user[:password]@]host[:21][/folder] or ftps://… */
  url: string;
  user?: string;
  password?: string;
  /** Explicit TLS, like ftps://. */
  tls?: boolean;
  /** Implicit TLS: the connection is TLS from its first byte (port 990), with no AUTH TLS. */
  implicit?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  list?: string;
  get?: string;
  put?: { path: string; content?: string; contentBase64?: string };
  delete?: string;
  mkdir?: string;
  rename?: { from: string; to: string };
  size?: string;
  /** The most bytes of a file or a listing kept (default 1 MiB, at most 16 MiB). */
  maxBytes?: number;
}

export interface FtpEntry {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size?: number;
  /** MLSD: the time as ISO text (UTC). LIST: the date as the server wrote it. */
  modified?: string;
}

const DEFAULT_BYTES = 1024 * 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const OPERATIONS = ['list', 'get', 'put', 'delete', 'mkdir', 'rename', 'size'] as const;
type Operation = (typeof OPERATIONS)[number];
const WRITES: string[] = ['put', 'delete', 'mkdir', 'rename'];
const hasVars = (s: string) => /\{\{/.test(s);
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The parts of an ftp:// or ftps:// URL. The user, password and folder are percent-decoded. */
export function parseFtpUrl(text: string): { host: string; port: number; tls: boolean; user?: string; password?: string; folder?: string } | undefined {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return undefined;
  }
  const scheme = u.protocol.toLowerCase();
  if ((scheme !== 'ftp:' && scheme !== 'ftps:') || !u.hostname) return undefined;
  const plain = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const folder = plain(u.pathname);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: u.port ? Number(u.port) : 21,
    tls: scheme === 'ftps:',
    ...(u.username ? { user: plain(u.username) } : {}),
    ...(u.password ? { password: plain(u.password) } : {}),
    ...(folder && folder !== '/' ? { folder } : {}),
  };
}

/** A URL for a message: without the user and password (to the last @: a password may have / or @ in it). */
const withoutUser = (url: string) => url.replace(/\/\/.*@/, '//***@');

/** A listing as entries. MLSD lines are `type=file;size=12;modify=20240102030405; name`; LIST lines are what `ls -l` or DOS `dir` prints. */
export function parseFtpListing(raw: string, mlsd: boolean): FtpEntry[] {
  const out: FtpEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e: FtpEntry | undefined;
    if (mlsd) {
      const sp = line.indexOf(' ');
      const facts = new Map(
        (sp < 0 ? '' : line.slice(0, sp))
          .split(';')
          .filter(Boolean)
          .map((f) => {
            const eq = f.indexOf('=');
            return [f.slice(0, eq).toLowerCase(), f.slice(eq + 1)] as [string, string];
          }),
      );
      const type = (facts.get('type') ?? '').toLowerCase();
      if (type === 'cdir' || type === 'pdir') continue; // the folder itself and the one above
      const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?$/.exec(facts.get('modify') ?? '');
      const size = facts.get('size');
      e = {
        name: sp < 0 ? line : line.slice(sp + 1),
        type: type === 'file' ? 'file' : type === 'dir' ? 'dir' : /link/.test(type) ? 'link' : 'other',
        ...(size !== undefined && /^\d+$/.test(size) ? { size: Number(size) } : {}),
        ...(m ? { modified: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ''}Z` } : {}),
      };
    } else {
      if (/^total \d+$/i.test(line.trim())) continue;
      const unix = /^([-dlbcps])[-rwxsStT]{9}[.+@]?\s+\d+\s+(?:\S+\s+){1,2}(\d+)\s+([A-Za-z]{3}\s+\d{1,2}\s+(?:\d{4}|\d{1,2}:\d{2}))\s(.+)$/.exec(line);
      const dos = unix ? null : /^(\d{2}-\d{2}-\d{2,4}\s+\d{1,2}:\d{2}(?:[AP]M)?)\s+(<DIR>|\d+)\s+(.+)$/i.exec(line);
      if (unix) {
        const type = unix[1] === 'd' ? 'dir' : unix[1] === 'l' ? 'link' : unix[1] === '-' ? 'file' : 'other';
        e = { name: type === 'link' ? unix[4]!.replace(/ -> .*$/, '') : unix[4]!, type, size: Number(unix[2]), modified: unix[3]!.replace(/\s+/g, ' ') };
      } else if (dos) {
        const dir = dos[2]!.toUpperCase() === '<DIR>';
        e = { name: dos[3]!, type: dir ? 'dir' : 'file', ...(dir ? {} : { size: Number(dos[2]) }), modified: dos[1]!.replace(/\s+/g, ' ') };
      } else e = { name: line.trim(), type: 'other' };
    }
    if (e.name !== '.' && e.name !== '..') out.push(e);
  }
  return out;
}

interface FtpReply {
  code: number;
  /** The lines of the reply without the code. */
  lines: string[];
  text: string;
}

/** A reply that refuses what was asked. */
class Refused extends Error {
  constructor(
    readonly what: string,
    readonly reply: FtpReply,
  ) {
    super(reply.text);
  }
}

/** A socket that is read on demand: reply by reply (the control connection) or to its end (a data connection). */
class Conn {
  private buf: Buffer = Buffer.alloc(0);
  private chunks: Buffer[] = [];
  private size = 0;
  private ended = false;
  private closed = false;
  private wake?: () => void;
  error?: Error;

  constructor(
    public socket: Socket,
    private readonly name: string,
  ) {
    this.attach();
  }

  private woken(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  private attach(): void {
    this.socket.on('data', (d: Buffer) => {
      this.chunks.push(d);
      this.size += d.length;
      this.woken();
    });
    this.socket.on('end', () => {
      this.ended = true;
      this.woken();
    });
    this.socket.on('close', () => {
      this.ended = this.closed = true;
      this.woken();
    });
    this.socket.on('error', (e: NodeJS.ErrnoException) => {
      const cert = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i.test(`${e.code ?? ''} ${e.message}`);
      this.error ??= new ApsError('NetworkError', `${this.name}: ${e.message}${cert ? ' (the certificate was not accepted; insecure: true skips the check, for development only)' : ''}`);
      this.woken();
    });
  }

  /** End everything that waits on this connection with `e` (the time limit, a cancel). */
  fail(e: Error): void {
    this.error ??= e;
    this.socket.destroy();
    this.woken();
  }

  private more(): Promise<void> {
    return new Promise<void>((ok) => (this.wake = ok));
  }

  private gather(): Buffer {
    if (this.chunks.length) {
      this.buf = Buffer.concat([this.buf, ...this.chunks]);
      this.chunks = [];
    }
    return this.buf;
  }

  private async until(event: string, start?: () => void): Promise<void> {
    let done = false;
    this.socket.once(event, () => {
      done = true;
      this.woken();
    });
    start?.();
    while (!done) {
      if (this.error) throw this.error;
      if (this.closed) throw new ApsError('NetworkError', `${this.name} closed the connection`);
      await this.more();
    }
  }

  /** Wait for `connect` or `secureConnect`. */
  ready(event: 'connect' | 'secureConnect'): Promise<void> {
    return this.until(event);
  }

  /**
   * TLS over this connection from here on. `host`: the host of the url, which the certificate is checked against (a
   * connection handed to node:tls has no name of its own: the check would be against "localhost"). `session`: the
   * control connection's, which servers want reused for data.
   */
  async secure(host: string, tls: ConnectionOptions, session?: Buffer): Promise<void> {
    // bytes that came in the clear after the server's yes are not the server's: they must not be read as if TLS covered them
    if (this.gather().length) throw new ApsError('ProtocolError', `${this.name} sent more after agreeing to TLS, before TLS began: the connection is not trusted`);
    const plain = this.socket;
    for (const e of ['data', 'end', 'close', 'error']) plain.removeAllListeners(e);
    plain.on('error', () => undefined); // (the TLS socket reports it)
    this.socket = tlsConnect({ socket: plain, host, servername: tlsServerName(host), ...tls, ...(session ? { session } : {}) });
    this.attach();
    await this.ready('secureConnect');
  }

  private async line(): Promise<string> {
    for (;;) {
      const buf = this.gather();
      const at = buf.indexOf(0x0a);
      if (at >= 0) {
        this.buf = buf.subarray(at + 1);
        return buf.subarray(0, at).toString('utf8').replace(/\r$/, '');
      }
      if (this.error) throw this.error;
      if (this.ended) throw new ApsError('NetworkError', `${this.name} closed the connection before it answered`);
      if (buf.length > 64 * 1024) throw new ApsError('NetworkError', `${this.name} did not answer as an FTP server (a line of more than 64 KB)`);
      await this.more();
    }
  }

  /**
   * One reply (RFC 959, 4.2). A reply of several lines opens with `123-` and ends at the line that starts with the
   * same code and a space; the lines between may start with anything, a number too.
   */
  async reply(): Promise<FtpReply> {
    const first = await this.line();
    const m = /^(\d{3})(?:([ -])(.*))?$/.exec(first);
    if (!m) throw new ApsError('NetworkError', `${this.name} did not answer as an FTP server`);
    const lines = [m[3] ?? ''];
    if (m[2] === '-') {
      for (;;) {
        const l = await this.line();
        if (l === m[1] || l.startsWith(`${m[1]} `)) {
          lines.push(l.slice(4));
          break;
        }
        lines.push(l.startsWith(`${m[1]}-`) ? l.slice(4) : l);
        if (lines.length > 2000) throw new ApsError('NetworkError', `${this.name} sent a reply of more than 2000 lines`);
      }
    }
    return { code: Number(m[1]), lines, text: lines.join('\n').trim() };
  }

  /** Everything to the end of the connection, at most `limit` bytes (`over`: there was more). */
  async all(limit: number): Promise<{ data: Buffer; over: boolean }> {
    for (;;) {
      if (this.size > limit) return { data: this.gather().subarray(0, limit), over: true };
      if (this.error) throw this.error;
      if (this.ended) return { data: this.gather(), over: false };
      await this.more();
    }
  }

  /** Send `data` and close our side: the end of the file. */
  sendAll(data: Buffer): Promise<void> {
    return this.until('finish', () => this.socket.end(data));
  }
}

function pathOf(v: unknown, what: string, where: string, allowEmpty = false): string {
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string' || (!allowEmpty && !v.trim())) throw new ApsError('ConfigurationError', `${what} ${where}`);
  return v;
}

const operationOf = (test: FtpTest): Operation | undefined => OPERATIONS.find((k) => test[k] !== undefined);

/** What to do about a reply, where there is something to say. */
const hintFor = (code: number): string =>
  code === 530 || code === 430
    ? ' Check the user and the password.'
    : code === 550 || code === 553
      ? ' Check the path, and what the user may do there.'
      : code === 421
        ? ' The server is not taking connections now: try again later.'
        : code === 452 || code === 552
          ? ' The server has no room for the file.'
          : '';

export const ftpSampler: Sampler = {
  type: 'ftp',
  aliases: ['ftps'],
  summary: 'ftp (list, get, put, delete, mkdir, rename or size on an FTP server)',
  read(raw, where) {
    const url = raw.url ?? raw.address ?? raw.server;
    if (typeof url !== 'string' || !url.trim()) throw new ApsError('ConfigurationError', `An ftp step needs url: ftp://host:21 (or ftps://host for TLS) ${where}`);
    if (!hasVars(url) && !parseFtpUrl(url)) throw new ApsError('ConfigurationError', `url: is ftp://host:port/folder or ftps://…, not "${withoutUser(url)}" ${where}`);
    if (raw.saveTo !== undefined) throw new ApsError('ConfigurationError', `saveTo: is not supported: the file a get reads is in the body ($.text, or $.base64 for bytes) ${where}`);
    // (list: with nothing after it is the folder the session starts in)
    const given = OPERATIONS.filter((k) => raw[k] !== undefined && (raw[k] !== null || k === 'list'));
    if (!given.length) throw new ApsError('ConfigurationError', `An ftp step needs one of ${OPERATIONS.join(', ')} (like get: report.csv) ${where}`);
    if (given.length > 1) throw new ApsError('ConfigurationError', `An ftp step does one thing: ${given.join(' or ')}, not both ${where}`);
    const name = given[0]!;
    let op: unknown;
    if (name === 'list') op = raw.list === null || raw.list === true ? '' : pathOf(raw.list, 'list: is the folder to list (or empty for the folder the session starts in)', where, true);
    else if (name === 'put') {
      const p = raw.put;
      if (!isMap(p)) throw new ApsError('ConfigurationError', `put: is { path, content } (or contentBase64: for bytes) ${where}`);
      const unknown = Object.keys(p).filter((k) => !['path', 'content', 'contentBase64'].includes(k));
      if (unknown.length) throw new ApsError('ConfigurationError', `put: has path, content and contentBase64, not ${unknown.join(', ')} ${where}`);
      const has = (k: string) => p[k] !== undefined && p[k] !== null;
      if (has('content') === has('contentBase64')) throw new ApsError('ConfigurationError', `put: needs content: (text) or contentBase64: (bytes), one of them ${where}`);
      if (has('contentBase64') && (typeof p.contentBase64 !== 'string' || (!hasVars(p.contentBase64) && !/^[A-Za-z0-9+/_-]*={0,2}$/.test(p.contentBase64.replace(/\s+/g, '')))))
        throw new ApsError('ConfigurationError', `put.contentBase64 is the file's bytes as base64 ${where}`);
      op = {
        path: pathOf(p.path, 'put.path is where the file goes on the server', where),
        ...(has('content') ? { content: typeof p.content === 'string' ? p.content : JSON.stringify(p.content) } : { contentBase64: String(p.contentBase64) }),
      };
    } else if (name === 'rename') {
      const r = raw.rename;
      if (!isMap(r)) throw new ApsError('ConfigurationError', `rename: is { from, to } ${where}`);
      op = { from: pathOf(r.from, 'rename.from is the path as it is now', where), to: pathOf(r.to, 'rename.to is the new path', where) };
    } else op = pathOf(raw[name], `${name}: is the path on the server`, where);
    const maxBytes = raw.maxBytes === undefined || raw.maxBytes === null ? undefined : Number(raw.maxBytes);
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES))
      throw new ApsError('ConfigurationError', `maxBytes: is the most bytes kept of a file or listing (1 to ${MAX_BYTES}; the default is ${DEFAULT_BYTES}) ${where}`);
    const user = raw.user ?? raw.username;
    return {
      url: url.trim(),
      ...(user !== undefined && user !== null ? { user: String(user) } : {}),
      ...(raw.password !== undefined && raw.password !== null ? { password: String(raw.password) } : {}),
      ...(raw.tls === true || raw.tls === 'true' ? { tls: true } : {}),
      ...(raw.implicit === true || raw.implicit === 'true' ? { implicit: true } : {}),
      ...readStepTls(raw, where),
      [name]: op,
      ...(maxBytes ? { maxBytes } : {}),
    };
  },
  async run(test0, scope, svc, span, signal) {
    const test = test0 as unknown as FtpTest;
    const address = scope.resolve(test.url);
    const at = parseFtpUrl(address);
    if (!at) throw new ApsError('ConfigurationError', `The url of "${test.name}" is not ftp://host:port or ftps://host:port`);
    const kind = operationOf(test);
    if (!kind) throw new ApsError('ConfigurationError', `The ftp step "${test.name}" needs one of ${OPERATIONS.join(', ')}`);
    // implicit TLS: asked for, or ftps:// on the port that is for it. Without a port in the url it is that port, not 21
    const implicit = !!test.implicit || (at.tls && at.port === 990);
    if (test.implicit && !/^ftps?:\/\/(?:.*@)?(?:\[[^\]]*\]|[^/:]*):\d/i.test(address.trim())) at.port = 990;
    const secure = at.tls || !!test.tls || implicit;
    // a line break in a value would be read by the server as a second command
    const oneLine = (v: string, what: string, allowEmpty = false): string => {
      if (/[\r\n\0]/.test(v)) throw new ApsError('ValidationError', `${what} of "${test.name}" has a line break in it, which an FTP server would read as a second command`);
      if (!allowEmpty && !v) throw new ApsError('ValidationError', `${what} of "${test.name}" is empty: set the variable it comes from`);
      return v;
    };
    const user = oneLine(test.user !== undefined ? scope.resolve(test.user) : (at.user ?? 'anonymous'), 'The user');
    const password = oneLine(test.password !== undefined ? scope.resolve(test.password) : (at.password ?? (user === 'anonymous' ? 'anonymous@' : '')), 'The password', true);
    svc.redactor.addSecret(password === 'anonymous@' ? undefined : password);
    // (a short password is not one the redactor keeps: it is taken out here as well)
    const short = password && password.length < 4 ? password : undefined;
    const folder = at.folder ? oneLine(at.folder, 'The folder in the url') : undefined;
    const path =
      kind === 'put'
        ? oneLine(scope.resolve(test.put!.path), 'put.path')
        : kind === 'rename'
          ? oneLine(scope.resolve(test.rename!.from), 'rename.from')
          : oneLine(scope.resolve(test[kind as 'get']!), `${kind}:`, kind === 'list');
    const to = kind === 'rename' ? oneLine(scope.resolve(test.rename!.to), 'rename.to') : undefined;
    const upload =
      kind !== 'put' ? undefined : test.put!.contentBase64 !== undefined ? Buffer.from(scope.resolve(test.put!.contentBase64), 'base64') : Buffer.from(scope.resolve(test.put!.content ?? ''), 'utf8');
    const limit = Math.min(test.maxBytes ?? DEFAULT_BYTES, MAX_BYTES);
    const hostPort = `${at.host.includes(':') ? `[${at.host}]` : at.host}:${at.port}`;
    const name = `${secure ? 'ftps' : 'ftp'}://${hostPort}`;
    const redact = (s: string) => svc.redactor.redactString(s);
    /** The words of the server: they may repeat the password. */
    const said = (s: string) => redact(short ? s.split(short).join('***') : s);
    await assertUrlAllowed(new URL(`http://${hostPort}`));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    if (signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const s = span.child(`${name} ${kind}`, 'internal', { attributes: { server: name, operation: kind, ...(path ? { path } : {}) } });
    const from = currentSourceAddress(); // under load: this user's own address
    const t0 = performance.now();
    const ctl = new Conn(netConnect({ host: at.host, port: at.port, lookup: policyLookup as never, ...(from ? { localAddress: from } : {}) }), name);
    const conns = [ctl];
    let stage = 'connect';
    const failAll = (e: Error) => conns.forEach((c) => c.fail(e));
    const timer = setTimeout(() => failAll(new ApsError('TimeoutError', `${name} did not ${stage} within ${timeoutMs} ms`)), timeoutMs);
    const onAbort = () => failAll(new ApsError('CancelledError', 'Cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    let signedOn = false;
    let last: FtpReply = { code: 0, lines: [], text: '' };
    /** Send a command and read its reply. `shown`: the command for messages (PASS without the password). */
    const cmd = async (line: string, shown = line.split(' ')[0]!): Promise<FtpReply> => {
      stage = `answer ${shown}`;
      ctl.socket.write(`${line}\r\n`);
      last = await ctl.reply();
      return last;
    };
    const good = (r: FtpReply) => r.code >= 200 && r.code < 300;
    const meta: Record<string, unknown> = {};
    /** The port of a passive data connection. The address a PASV reply names is not used: the data goes where the control connection goes. */
    const passive = async (): Promise<number> => {
      const e = await cmd('EPSV');
      const isPort = (n: number) => n >= 1 && n <= 65535;
      const em = e.code === 229 ? /\((.)\1\1(\d{1,5})\1\)/.exec(e.text) : null;
      if (em) {
        // (a port that is none is the server's mistake: a failed result with its words, like any refusal)
        if (!isPort(Number(em[2]))) throw new Refused('Passive mode (EPSV names a port that is not one)', e);
        meta.passive = 'EPSV';
        return Number(em[2]);
      }
      const p = await cmd('PASV');
      const pm = /(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/.exec(p.text);
      if (p.code !== 227 || !pm) throw new Refused('Passive mode (EPSV, PASV)', p);
      const port = Number(pm[5]) * 256 + Number(pm[6]);
      if (Number(pm[5]) > 255 || Number(pm[6]) > 255 || !isPort(port)) throw new Refused('Passive mode (PASV names a port that is not one)', p);
      meta.passive = 'PASV';
      return port;
    };
    /** One transfer on a data connection of its own: a listing or a file down, or `send` up. */
    const transfer = async (line: string, what: string, send?: Buffer): Promise<{ data: Buffer; over: boolean }> => {
      const port = await passive();
      stage = 'open the data connection';
      const data = new Conn(netConnect({ host: ctl.socket.remoteAddress ?? at.host, port, lookup: policyLookup as never, ...(from ? { localAddress: from } : {}) }), `${name} (data)`);
      conns.push(data);
      try {
        await data.ready('connect');
        let r = await cmd(line);
        // 1xx: the transfer starts; anything else is the answer already
        if (r.code >= 300) throw new Refused(what, r);
        const started = r.code < 200;
        if (secure) {
          stage = 'finish the TLS handshake of the data connection';
          await data.secure(at.host, tlsWith, (ctl.socket as TLSSocket).getSession?.());
        }
        stage = send ? 'take the file' : 'send the data';
        let got: { data: Buffer; over: boolean } = { data: Buffer.alloc(0), over: false };
        if (send) await data.sendAll(send);
        else got = await data.all(limit);
        // (more than is kept: the connection is closed and the server's last word is not waited for)
        if (got.over) return got;
        if (started) {
          stage = 'confirm the transfer';
          r = last = await ctl.reply();
        }
        if (!good(r)) throw new Refused(what, r);
        return got;
      } finally {
        data.socket.destroy();
      }
    };
    try {
      let body: Record<string, unknown> = {};
      let text = '';
      const checks: CheckResult[] = [];
      let status = 200;
      let connectMs: number | undefined;
      let quit = true;
      try {
        await ctl.ready('connect');
        connectMs = performance.now() - t0;
        if (implicit) {
          stage = 'finish the TLS handshake (implicit TLS)';
          await ctl.secure(at.host, tlsWith);
        }
        stage = 'greet';
        let hello = await ctl.reply();
        while (hello.code < 200) hello = await ctl.reply();
        last = hello;
        if (hello.code !== 220) throw new Refused('The connection', hello);
        signedOn = true;
        if (secure) {
          if (!implicit) {
            const auth = await cmd('AUTH TLS');
            if (auth.code !== 234) throw new Refused('TLS (AUTH TLS)', auth);
            stage = 'finish the TLS handshake';
            await ctl.secure(at.host, tlsWith);
          }
          for (const c of ['PBSZ 0', 'PROT P']) {
            const r = await cmd(c, c);
            if (!good(r)) throw new Refused(`TLS for the data connection (${c})`, r);
          }
        }
        let r = await cmd(`USER ${user}`);
        if (r.code === 331) r = await cmd(`PASS ${password}`);
        if (!good(r)) throw new Refused(`Signing in as ${user}`, r);
        r = await cmd('TYPE I', 'TYPE I');
        if (!good(r)) throw new Refused('Binary transfer (TYPE I)', r);
        if (folder) {
          r = await cmd(`CWD ${folder}`);
          if (!good(r)) throw new Refused(`The folder ${folder} of the url`, r);
        }
        if (kind === 'list') {
          const feat = await cmd('FEAT');
          // (MLST among the features says MLSD is there too: RFC 3659)
          const mlsd = feat.code === 211 && feat.lines.some((l) => /^\s*ML(SD|ST)\b/i.test(l));
          meta.listing = mlsd ? 'MLSD' : 'LIST';
          const got = await transfer(`${mlsd ? 'MLSD' : 'LIST'}${path ? ` ${path}` : ''}`, `The listing of ${path || 'the folder'}`);
          const raw = redact(got.data.toString('utf8'));
          const entries = parseFtpListing(raw, mlsd);
          body = { entries, raw, ...(got.over ? { truncated: true } : {}) };
          text = raw;
          meta.entries = entries.length;
          if (got.over) {
            quit = false;
            checks.push({
              type: 'ftp',
              name: 'ftp listing',
              passed: false,
              source: 'deterministic',
              message: `The listing is longer than ${limit} bytes: the first ${entries.length} entries are in the body. Raise maxBytes (at most ${MAX_BYTES}) or list a smaller folder.`,
            });
          }
        } else if (kind === 'get') {
          const got = await transfer(`RETR ${path}`, `Getting ${path}`);
          let decoded: string | undefined;
          try {
            decoded = new TextDecoder('utf-8', { fatal: true }).decode(got.data);
          } catch {
            // (cut in the middle of a character, or not text at all)
          }
          body = { ...(decoded !== undefined ? { text: decoded } : { base64: got.data.toString('base64') }), bytes: got.data.length, ...(got.over ? { truncated: true } : {}) };
          text = decoded ?? '';
          meta.bytes = got.data.length;
          if (got.over) {
            quit = false;
            checks.push({
              type: 'ftp',
              name: 'ftp file',
              passed: false,
              source: 'deterministic',
              message: `${path} is longer than ${limit} bytes: the first ${limit} are in the body. Raise maxBytes (at most ${MAX_BYTES}).`,
            });
          }
        } else if (kind === 'put') {
          await transfer(`STOR ${path}`, `Putting ${path}`, upload);
          body = { path, bytes: upload!.length };
          meta.bytes = upload!.length;
        } else if (kind === 'delete') {
          r = await cmd(`DELE ${path}`);
          if (!good(r)) throw new Refused(`Deleting ${path}`, r);
          body = { path };
        } else if (kind === 'mkdir') {
          r = await cmd(`MKD ${path}`);
          if (!good(r)) throw new Refused(`Making the folder ${path}`, r);
          // 257 "/the/path" created (a quote in the name is written twice)
          const made = /^"((?:[^"]|"")*)"/.exec(r.text);
          body = { path: made ? made[1]!.replace(/""/g, '"') : path };
        } else if (kind === 'rename') {
          r = await cmd(`RNFR ${path}`);
          if (r.code !== 350) throw new Refused(`Renaming ${path}`, r);
          r = await cmd(`RNTO ${to}`);
          if (!good(r)) throw new Refused(`Renaming ${path} to ${to}`, r);
          body = { from: path, to };
        } else {
          r = await cmd(`SIZE ${path}`);
          const n = /^\s*(\d+)\s*$/.exec(r.text);
          if (r.code !== 213 || !n) throw new Refused(`The size of ${path}`, r);
          body = { path, size: Number(n[1]) };
        }
        if (!text && kind !== 'get') text = said(last.text);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        // the server said no: a failed result with its code and its words
        const message = said(e.reply.text);
        status = e.reply.code;
        body = { code: e.reply.code, message };
        text = message;
        checks.push({
          type: 'ftp',
          name: 'ftp reply',
          passed: false,
          source: 'deterministic',
          message: `${e.what} was refused by ${name}: ${e.reply.code}${message ? ` ${message.replace(/\s*\n\s*/g, ' ')}` : ''}.${hintFor(e.reply.code)}`,
          actual: e.reply.code,
        });
      }
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      clearTimeout(timer);
      // sign off; a server that does not answer it is not waited for long
      if (quit && signedOn && !ctl.error && !ctl.socket.destroyed) {
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        ctl.socket.write('QUIT\r\n');
        await Promise.race([ctl.reply().catch(() => undefined), new Promise((ok) => (giveUp = setTimeout(ok, 1000)))]);
        clearTimeout(giveUp);
      }
      const shownOp = kind === 'rename' ? `rename ${path} → ${to}` : `${kind}${path ? ` ${path}` : ''}`;
      s.setAttributes({ status, durationMs: ms, ...(meta.bytes !== undefined ? { bytes: meta.bytes } : {}) });
      s.end({ status: checks.length ? 'error' : 'ok', output: redact(text.slice(0, 16_000)) });
      return {
        ctx: { status, body, text, latencyMs: ms },
        input: redact(`${name} · ${user} · ${shownOp}`),
        output: redact((kind === 'get' && status === 200 ? text : JSON.stringify(body)).slice(0, 20_000)),
        metadata: {
          server: name,
          operation: kind,
          ...(path ? { path } : {}),
          ...(to ? { to } : {}),
          user,
          code: last.code,
          tls: secure,
          ...meta,
          ...(connectMs !== undefined ? { connectMs: Math.round(connectMs * 100) / 100 } : {}),
        },
        ...(checks.length ? { checks } : {}),
      };
    } catch (e) {
      s.fail(e);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      for (const c of conns) {
        c.socket.on('error', () => undefined);
        c.socket.destroy();
      }
    }
  },
  production(test0) {
    const test = test0 as unknown as FtpTest;
    const kind = operationOf(test) ?? 'list';
    return { action: `FTP ${kind} "${test.name}"`, changesData: WRITES.includes(kind) };
  },
  targets(test0, resolve) {
    const a = parseFtpUrl(resolve((test0 as unknown as FtpTest).url));
    return a ? [`http://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`] : [];
  },
};
