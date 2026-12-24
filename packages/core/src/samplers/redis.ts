/**
 * The Redis step: one command, a pipeline of commands, a publish or a subscription on a Redis server (or one that speaks
 * its protocol: Valkey, KeyDB, Dragonfly). The client is written here over a socket: no driver is needed.
 *
 *   - name: Remember the order
 *     type: redis
 *     url: "redis://default:{{REDIS_PASSWORD}}@{{cacheHost}}:6379/0"   # rediss:// for TLS; or address: host:port with username, password, db
 *     command: [SET, "order:{{orderId}}", "{{payload}}"]              # or a text: command: "GET order:1" (quotes keep a value together)
 *     assertions: [{ type: equals, path: $.reply, expected: OK }]
 *
 *   - name: Read three keys
 *     type: redis
 *     address: "{{cacheHost}}:6379"
 *     commands: [[GET, a], [GET, b], "TTL a"]        # sent together (a pipeline); $.replies[0], $.replies[1] …
 *
 *   - { name: Tell the workers, type: redis, url: "{{REDIS_URL}}", publish: { channel: jobs, message: { id: 7 } } }
 *   - { name: Hear the answer, type: redis, url: "{{REDIS_URL}}", subscribe: { channels: [done], messages: 1 } }
 *
 * The body the checks see: `{ reply }` (the answer of the command, or of the last one), with `replies` for a pipeline
 * and `messages` (`[{ channel, message, pattern? }]`) for a subscription. A text is text, a number a number, a list a
 * list, nothing is null; bytes that are not text are `{ base64, binary: true }`; an error the server answered is
 * `{ error }`, with status 500 and a failed check of the step. A subscription ends when its `messages` came (default
 * 1), or after `forMs` with what came by then (`forMs` is shorter than the step's time limit). Every step opens a
 * connection of its own.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler, SamplerResult } from '../runner/samplers.js';
import type { ExecServices } from '../runner/execute.js';
import type { SpanHandle } from '../trace/tracer.js';
import type { VariableScope } from '../vars/variables.js';
import { parseTcpAddress, tlsServerName } from './tcp.js';

export type RedisTest = Omit<TestBase, 'type'> & {
  type: 'redis';
  /** redis://[user:password@]host:port[/db], rediss://… (TLS) or host:port. */
  address: string;
  username?: string;
  password?: string;
  db?: number | string;
  tls?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  /** One command: its name and arguments. */
  command?: string[];
  /** Several commands, sent together. */
  commands?: string[][];
  publish?: { channel: string; message: string };
  subscribe?: { channels?: string[]; patterns?: string[]; messages?: number; forMs?: number };
};

/** An error the server answered (-ERR …). */
export class RespError {
  constructor(readonly message: string) {}
}

const MAX_REPLY = 32 * 1024 * 1024;
const MAX_MESSAGES = 1000;
const MAX_DEPTH = 64;
/** The longest line of an answer (a simple text, an error, a length): bulk texts are not lines. */
const MAX_LINE = 64 * 1024;

/** A list, a map or an attribute of an answer whose parts are still coming. */
interface RespOpen {
  kind: 'list' | 'map' | 'attribute';
  /** How many parts are still to come. */
  left: number;
  items: unknown[];
}

/** The parts of a map (key, value, key, value …) as a map. */
function respMap(items: unknown[]): Record<string, unknown> {
  // (no prototype while it is filled: a key named __proto__ is a key like any other)
  const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i + 1 < items.length; i += 2) {
    const key = plain(items[i]);
    map[typeof key === 'string' ? key : JSON.stringify(key)] = items[i + 1];
  }
  return { ...map };
}

/** A part is whole: it goes into the list or map that is open (which may be whole with it), or it is an answer. */
function respGive(open: RespOpen[], value: unknown, done: (v: unknown) => void): void {
  let v = value;
  for (;;) {
    const top = open[open.length - 1];
    if (!top) return done(v);
    if (top.kind !== 'attribute') top.items.push(v);
    if (--top.left > 0) return;
    open.pop();
    // an attribute says something about the reply after it: that reply is the answer
    if (top.kind === 'attribute') return;
    v = top.kind === 'map' ? respMap(top.items) : top.items;
  }
}

/**
 * Read one part at `at`: a simple value (given to the list that is open, or as an answer), or the head of a list or map
 * (which is opened: its parts are read by the next calls). Answers where the next part starts; a negative number when
 * the part is not all there yet: so many bytes from `at` are needed at least.
 */
function respStep(buf: Buffer, at: number, open: RespOpen[], done: (v: unknown) => void): number {
  if (at >= buf.length) return -1;
  if (open.length > MAX_DEPTH) throw new ApsError('ValidationError', 'The Redis answer is nested too deep to read');
  const eol = buf.indexOf('\r\n', at);
  if (eol < 0 || eol - at > MAX_LINE) {
    if (eol >= 0 || buf.length - at > MAX_LINE) throw new ApsError('ValidationError', 'The server did not answer in the Redis protocol (a line that never ends)');
    return -(buf.length - at + 1);
  }
  const kind = String.fromCharCode(buf[at]!);
  const line = buf.toString('utf8', at + 1, eol);
  const after = eol + 2;
  const count = () => {
    const n = Number(line);
    if (!Number.isInteger(n)) throw new ApsError('ValidationError', `The Redis answer has a length that is not a number: ${kind}${line.slice(0, 40)}`);
    return n;
  };
  const give = (v: unknown) => {
    respGive(open, v, done);
    return after;
  };
  switch (kind) {
    case '+':
      return give(line);
    case '-':
      return give(new RespError(line));
    case ':':
    case '(': {
      const n = Number(line);
      return give(Number.isSafeInteger(n) ? n : line);
    }
    case '_':
      return give(null);
    case '#':
      return give(line === 't');
    case ',':
      return give(line === 'inf' ? Infinity : line === '-inf' ? -Infinity : Number(line));
    case '$':
    case '!':
    case '=': {
      const n = count();
      if (n < 0) return give(null);
      if (n > MAX_REPLY) throw new ApsError('ValidationError', `The Redis answer has a text of ${n} bytes, more than the ${MAX_REPLY} this step takes: ask for less (a range)`);
      if (buf.length < after + n + 2) return -(after + n + 2 - at);
      const data = buf.subarray(after, after + n);
      // (a verbatim text opens with its format and a colon: "txt:")
      respGive(open, kind === '!' ? new RespError(data.toString('utf8')) : kind === '=' ? data.subarray(Math.min(4, data.length)) : data, done);
      return after + n + 2;
    }
    case '*':
    case '~':
    case '>': {
      const n = count();
      if (n < 0) return give(null);
      if (n === 0) return give([]);
      open.push({ kind: 'list', left: n, items: [] });
      return after;
    }
    case '%': {
      const n = count();
      if (n <= 0) return give({});
      open.push({ kind: 'map', left: n * 2, items: [] });
      return after;
    }
    case '|': {
      const n = count();
      if (n > 0) open.push({ kind: 'attribute', left: n * 2, items: [] });
      return after;
    }
    default:
      throw new ApsError('ValidationError', `The server did not answer in the Redis protocol (the answer starts with ${JSON.stringify(buf.toString('latin1', at, Math.min(buf.length, at + 20)))})`);
  }
}

/**
 * One reply at `at`, and where the next one starts; `undefined` when it is not all there yet. RESP2 whole (simple
 * text, error, integer, bulk, array, the nulls) and the RESP3 kinds (null, boolean, double, big number, blob error,
 * verbatim text, map, set, push; an attribute is skipped). A bulk text is a Buffer here.
 */
export function parseResp(buf: Buffer, at = 0): { value: unknown; next: number } | undefined {
  const open: RespOpen[] = [];
  const out: unknown[] = [];
  for (let p = at; ; ) {
    const next = respStep(buf, p, open, (v) => void out.push(v));
    if (next < 0) return undefined;
    p = next;
    if (out.length) return { value: out[0], next: p };
  }
}

/**
 * The replies of a connection, as its bytes come in pieces. What was read stays read: a list of a million entries that
 * comes in a thousand pieces is read once, not a thousand times from its start (and a long text is put together once,
 * when all of it is there).
 */
export class RespReader {
  private chunks: Buffer[] = [];
  private size = 0;
  /** How many bytes must be there before reading on is worth it. */
  private need = 1;
  private open: RespOpen[] = [];
  /** The bytes of the reply that is not whole yet: those already read into its lists, and those that wait. */
  held = 0;

  /** More bytes of the server: the replies that are whole with them. */
  push(d: Buffer): unknown[] {
    this.chunks.push(d);
    this.size += d.length;
    this.held += d.length;
    const out: unknown[] = [];
    if (this.size < this.need) return out;
    const buf = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.size);
    let at = 0;
    for (;;) {
      const before = out.length;
      const next = respStep(buf, at, this.open, (v) => void out.push(v));
      if (next < 0) {
        this.need = -next;
        break;
      }
      at = next;
      if (out.length > before) this.held = buf.length - at;
    }
    const rest = buf.subarray(at);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return out;
  }
}

/** Bytes as text when they are text, else `{ base64, binary: true }`. */
function textOf(b: Buffer): unknown {
  const text = b.toString('utf8');
  return Buffer.from(text, 'utf8').equals(b) ? text : { base64: b.toString('base64'), binary: true };
}

/** A reply as JSON: bulk texts as text, an error as `{ error }`. */
function plain(v: unknown): unknown {
  if (Buffer.isBuffer(v)) return textOf(v);
  if (v instanceof RespError) return { error: v.message };
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  return v;
}

/** The first error in a reply (an EXEC answers a list that may hold some). */
function errorIn(v: unknown): RespError | undefined {
  if (v instanceof RespError) return v;
  if (Array.isArray(v)) for (const x of v) if (errorIn(x)) return errorIn(x);
  return undefined;
}

/** Commands as the bytes Redis reads: each a list of bulk texts. */
export function encodeCommands(commands: string[][]): Buffer {
  let out = '';
  for (const c of commands) {
    out += `*${c.length}\r\n`;
    for (const a of c) out += `$${Buffer.byteLength(a, 'utf8')}\r\n${a}\r\n`;
  }
  return Buffer.from(out, 'utf8');
}

/**
 * A command written as one text, in words: `SET greeting "hello world"`. Quotes keep a value together ("" has \n \r \t
 * \" \\, '' is taken as written) and a {{variable}} is one word whatever it holds. `undefined`: a quote never closes.
 */
export function splitCommand(text: string): string[] | undefined {
  const out: string[] = [];
  let word = '';
  let open = false; // a word has begun (an empty "" is a word too)
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < text.length) {
        const n = text[++i]!;
        word += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n;
      } else if (c === quote) quote = undefined;
      else word += c;
    } else if (c === '{' && text[i + 1] === '{' && text.indexOf('}}', i) > 0) {
      const end = text.indexOf('}}', i) + 2;
      word += text.slice(i, end);
      open = true;
      i = end - 1;
    } else if (c === '"' || c === "'") {
      quote = c;
      open = true;
    } else if (/\s/.test(c)) {
      if (open || word) out.push(word);
      word = '';
      open = false;
    } else word += c;
  }
  if (quote) return undefined;
  if (open || word) out.push(word);
  return out;
}

/** `redis://[user:password@]host[:port][/db]`, `rediss://…`, or `host:port`. */
export function parseRedisAddress(text: string): { host: string; port: number; tls: boolean; username?: string; password?: string; db?: number } | undefined {
  const t = text.trim();
  const scheme = /^(rediss?|valkeys?):\/\//i.exec(t);
  if (!scheme) {
    return parseTcpAddress(t);
  }
  try {
    const u = new URL(t);
    const host = decodeURIComponent(u.hostname.replace(/^\[|\]$/g, ''));
    if (/[{}\s/@%]/.test(host)) return undefined;
    const path = u.pathname.replace(/^\/+/, '');
    if (!host || (path && !/^\d{1,4}$/.test(path)) || u.search || u.hash) return undefined;
    const username = decodeURIComponent(u.username);
    const password = decodeURIComponent(u.password);
    return {
      host,
      port: u.port ? Number(u.port) : 6379,
      tls: /^(rediss|valkeys)$/i.test(scheme[1]!),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(path ? { db: Number(path) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Commands that only read: a step made of these changes nothing. */
const READ_ONLY_NAMES =
  'GET MGET GETRANGE SUBSTR STRLEN EXISTS TTL PTTL EXPIRETIME PEXPIRETIME TYPE KEYS SCAN RANDOMKEY DBSIZE DUMP ' +
  'HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD ' +
  'LRANGE LINDEX LLEN LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SSCAN SRANDMEMBER SINTER SUNION SDIFF SINTERCARD ' +
  'ZRANGE ZREVRANGE ZRANGEBYSCORE ZREVRANGEBYSCORE ZRANGEBYLEX ZREVRANGEBYLEX ZSCORE ZMSCORE ZRANK ZREVRANK ZCARD ZCOUNT ZLEXCOUNT ZSCAN ZRANDMEMBER ' +
  'XRANGE XREVRANGE XLEN XREAD XINFO XPENDING BITCOUNT BITPOS GETBIT GEOPOS GEODIST GEOHASH GEOSEARCH ' +
  'PING ECHO INFO TIME COMMAND PUBSUB OBJECT LASTSAVE LOLWUT HELLO AUTH SELECT QUIT';
const READ_ONLY = new Set(READ_ONLY_NAMES.split(' ')); // bounded: a fixed list of command names
/** Commands that read with these second words only. */
const READ_ONLY_WITH: Record<string, string[]> = {
  CONFIG: ['GET'],
  CLIENT: ['ID', 'INFO', 'LIST', 'GETNAME'],
  MEMORY: ['USAGE', 'STATS', 'DOCTOR'],
  SLOWLOG: ['GET', 'LEN'],
  ACL: ['WHOAMI', 'LIST', 'USERS', 'CAT', 'GETUSER'],
};
/** Commands whose answers never end: the step has `subscribe:` for them. */
const STREAMS = ['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR', 'SYNC', 'PSYNC'];

/** Whether a command (its words, variables filled in) only reads. */
export function isReadOnlyRedis(command: string[]): boolean {
  const name = (command[0] ?? '').toUpperCase();
  return READ_ONLY.has(name) || !!READ_ONLY_WITH[name]?.includes((command[1] ?? '').toUpperCase());
}

/** Answers in the order they came, for a reader that waits for the next one; a failure ends every wait. */
class Inbox<T> {
  private items: T[] = [];
  private waiters: Array<{ ok: (v: T) => void; fail: (e: Error) => void }> = [];
  private dead?: Error;
  push(v: T): void {
    const w = this.waiters.shift();
    if (w) w.ok(v);
    else this.items.push(v);
  }
  fail(e: Error): void {
    this.dead ??= e;
    for (const w of this.waiters.splice(0)) w.fail(this.dead);
  }
  next(): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift() as T);
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((ok, fail) => this.waiters.push({ ok, fail }));
  }
}

const CONNECTED = Symbol('connected');
const TIME_UP = Symbol('forMs is over');

const has = (v: unknown) => v !== undefined && v !== null;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

/** One word of a command as written: a text, a number, true / false, or a map or list (sent as JSON). */
function word(v: unknown, what: string, where: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v && typeof v === 'object') return JSON.stringify(v);
  throw new ApsError('ConfigurationError', `${what} has a word that is empty (null): write "" for an empty text ${where}`);
}

function commandOf(v: unknown, what: string, where: string): string[] {
  let words: string[] | undefined;
  if (typeof v === 'string') {
    words = splitCommand(v);
    if (!words) throw new ApsError('ConfigurationError', `${what} has a quote that never closes: ${v.slice(0, 80)} ${where}`);
  } else if (Array.isArray(v)) words = v.map((x) => word(x, what, where));
  if (!words || !words.length || !words[0]!.trim()) throw new ApsError('ConfigurationError', `${what} is a Redis command, as a list ([SET, key, value]) or a text ("GET key") ${where}`);
  return words;
}

/** What the results show of a command: its words, without what signs in. */
const shown = (c: string[]) => (/^(AUTH|HELLO)$/i.test(c[0] ?? '') ? `${c[0]} ***` : c.join(' '));

function connectionOf(test: RedisTest, resolve: (text: string) => string) {
  const text = resolve(test.address);
  const a = parseRedisAddress(text);
  // (the text may hold a password: the message names the step, not the text)
  if (!a) throw new ApsError('ConfigurationError', `The address of "${test.name}" is not redis://host:port (or rediss://, or host:port) once its variables are filled in`);
  const username = test.username !== undefined ? resolve(test.username) : a.username;
  const password = test.password !== undefined ? resolve(test.password) : a.password;
  const dbText = test.db !== undefined ? resolve(String(test.db)).trim() : a.db !== undefined ? String(a.db) : '';
  if (dbText && !/^\d{1,4}$/.test(dbText)) throw new ApsError('ConfigurationError', `db: of "${test.name}" is the number of a database (0, 1 …), not "${dbText.slice(0, 40)}"`);
  if (username && !password) throw new ApsError('ConfigurationError', `"${test.name}" has a username without a password: Redis signs in with password: (and username: for an ACL user)`);
  return { host: a.host, port: a.port, tls: a.tls || !!test.tls, username: username || undefined, password: password || undefined, db: dbText ? Number(dbText) : 0 };
}

const hostUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

async function run(test: RedisTest, scope: VariableScope, svc: ExecServices, span: SpanHandle, signal: AbortSignal): Promise<SamplerResult> {
  const to = connectionOf(test, (t) => scope.resolve(t));
  svc.redactor.addSecret(to.password);
  const safe = (text: string) => svc.redactor.redactString(text);
  await assertUrlAllowed(new URL(hostUrl(to.host, to.port)));
  const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
  const name = `${to.tls ? 'rediss' : 'redis'}://${to.host.includes(':') ? `[${to.host}]` : to.host}:${to.port}${to.db ? `/${to.db}` : ''}`;
  const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;

  // what is sent, with the variables filled in (each word on its own: a value with spaces stays one word)
  const sub = test.subscribe;
  const commands: string[][] = sub
    ? []
    : test.publish
      ? [['PUBLISH', scope.resolve(test.publish.channel), scope.resolve(test.publish.message)]]
      : (test.commands ?? [test.command ?? []]).map((c) => c.map((w) => scope.resolve(w)));
  for (const c of commands) {
    if (!c[0]?.trim()) throw new ApsError('ConfigurationError', `A command of "${test.name}" has no name once its variables are filled in`);
    if (STREAMS.includes(c[0].toUpperCase()))
      throw new ApsError('ConfigurationError', `"${test.name}" sends ${c[0].toUpperCase()}, whose answers never end: use subscribe: { channels: [...] } to wait for messages`);
  }
  const channels = (sub?.channels ?? []).map((c) => scope.resolve(c));
  const patterns = (sub?.patterns ?? []).map((c) => scope.resolve(c));
  const want = sub ? (sub.messages ?? (sub.forMs ? MAX_MESSAGES : 1)) : 0;
  if (sub?.forMs !== undefined && sub.forMs >= timeoutMs)
    throw new ApsError('ConfigurationError', `subscribe.forMs of "${test.name}" is ${sub.forMs} ms, but the step may take ${timeoutMs} ms at most: raise timeoutMs above forMs`);
  const what = sub ? `subscribe ${[...channels, ...patterns].join(' ')}` : commands.length > 1 ? `pipeline of ${commands.length}` : (commands[0]![0] ?? '').toUpperCase();

  const s = span.child(`redis ${what}`.slice(0, 120), 'internal', { attributes: { address: name } });
  if (signal.aborted) {
    const e = new ApsError('CancelledError', 'Cancelled');
    s.fail(e);
    throw e;
  }
  const t0 = performance.now();
  const inbox = new Inbox<unknown>();
  let waitingFor = 'connect';
  let connectMs: number | undefined;
  const reader = new RespReader();
  let unreadable = false;
  const from = currentSourceAddress(); // under load: this user's own address
  const socket: Socket = to.tls
    ? tlsConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}), servername: tlsServerName(to.host), ...tlsWith })
    : netConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}) });
  socket.setNoDelay(true);
  socket.once(to.tls ? 'secureConnect' : 'connect', () => inbox.push(CONNECTED));
  socket.on('data', (d: Buffer) => {
    // (after bytes that are not the protocol nothing that follows can be read)
    if (unreadable) return;
    try {
      for (const v of reader.push(d)) inbox.push(v);
    } catch (e) {
      unreadable = true;
      inbox.fail(e as Error);
    }
    if (reader.held > MAX_REPLY) inbox.fail(new ApsError('ValidationError', `${name} answered more than ${MAX_REPLY} bytes in one reply: ask for less (a range, a SCAN with COUNT)`));
  });
  socket.on('error', (e) => inbox.fail(new ApsError('NetworkError', `${name}: ${safe(e.message)}`)));
  socket.once('close', () => inbox.fail(new ApsError('NetworkError', `${name} closed the connection before it could ${waitingFor}`)));
  const timer = setTimeout(() => inbox.fail(new ApsError('TimeoutError', `${name} did not ${waitingFor} within ${timeoutMs} ms`)), timeoutMs);
  const onAbort = () => inbox.fail(new ApsError('CancelledError', 'Cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  let forTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    await inbox.next();
    connectMs = performance.now() - t0;
    const ask = (c: string[]) => {
      waitingFor = `answer ${c[0]}`;
      socket.write(encodeCommands([c]));
      return inbox.next();
    };
    // sign in and choose the database first, one at a time: nothing is sent to a database that was not chosen
    if (to.password !== undefined) {
      const r = await ask(to.username ? ['AUTH', to.username, to.password] : ['AUTH', to.password]);
      if (r instanceof RespError) throw new ApsError('AuthenticationError', `${name} refused the sign-in${to.username ? ` of ${safe(to.username)}` : ''}: ${safe(r.message)}`);
    }
    if (to.db) {
      const r = await ask(['SELECT', String(to.db)]);
      if (r instanceof RespError) throw new ApsError('ValidationError', `${name} did not open database ${to.db}: ${safe(r.message)}`);
    }

    const checks: CheckResult[] = [];
    const failed = (message: string) => checks.push({ type: 'redis', name: 'redis reply', passed: false, source: 'deterministic', message });
    let body: Record<string, unknown>;
    let status = 200;
    if (sub) {
      const messages: Array<Record<string, unknown>> = [];
      let refused: RespError | undefined;
      waitingFor = `send ${want === 1 ? 'a message' : `${want} messages`} on ${[...channels, ...patterns].join(', ')}`;
      socket.write(encodeCommands([...(channels.length ? [['SUBSCRIBE', ...channels]] : []), ...(patterns.length ? [['PSUBSCRIBE', ...patterns]] : [])]));
      if (sub.forMs) forTimer = setTimeout(() => inbox.push(TIME_UP), sub.forMs);
      while (messages.length < want) {
        const v = await inbox.next();
        if (v === TIME_UP) break;
        if (v instanceof RespError) {
          refused = v;
          break;
        }
        if (!Array.isArray(v)) continue;
        const kind = Buffer.isBuffer(v[0]) ? v[0].toString('utf8') : String(v[0]);
        if (kind === 'message' && v.length >= 3) messages.push({ channel: plain(v[1]), message: plain(v[2]) });
        else if (kind === 'pmessage' && v.length >= 4) messages.push({ pattern: plain(v[1]), channel: plain(v[2]), message: plain(v[3]) });
      }
      body = { reply: refused ? plain(refused) : messages.length, messages };
      if (refused) {
        status = 500;
        failed(`Redis refused the subscription: ${safe(refused.message)}`);
      } else if (sub.messages !== undefined && messages.length < sub.messages) failed(`${messages.length} of ${sub.messages} messages came within ${sub.forMs} ms`);
    } else {
      const replies: unknown[] = [];
      socket.write(encodeCommands(commands));
      for (const c of commands) {
        waitingFor = `answer ${c[0]}`;
        replies.push(await inbox.next());
      }
      body = { reply: plain(replies[replies.length - 1]), ...(test.commands ? { replies: replies.map(plain) } : {}) };
      replies.forEach((r, i) => {
        const e = errorIn(r);
        if (!e) return;
        status = 500;
        failed(`Redis answered an error to ${commands.length > 1 ? `command ${i + 1} (${commands[i]![0]})` : commands[i]![0]}: ${safe(e.message)}`);
      });
    }
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const text = JSON.stringify(body);
    s.setAttributes({ durationMs: ms, ...(sub ? { messages: (body.messages as unknown[]).length } : { commands: commands.length }) });
    s.end({ status: checks.length ? 'error' : 'ok', output: safe(text.slice(0, 16_000)) });
    return {
      ctx: { status, body, text, latencyMs: ms },
      input: safe(`${name} · ${sub ? what : commands.map(shown).join(' ; ')}`.slice(0, 400)),
      output: safe(text.slice(0, 20_000)),
      metadata: {
        address: name,
        ...(sub ? { messages: (body.messages as unknown[]).length } : { commands: commands.length }),
        connectMs: Math.round(connectMs * 100) / 100,
        ...(to.tls ? { tls: true } : {}),
      },
      ...(checks.length ? { checks } : {}),
    };
  } catch (e) {
    s.fail(e);
    throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(forTimer);
    signal.removeEventListener('abort', onAbort);
    socket.destroy();
  }
}

interface RedisSampler extends Omit<Sampler, 'run' | 'production' | 'targets'> {
  run(test: RedisTest, scope: VariableScope, svc: ExecServices, span: SpanHandle, signal: AbortSignal): Promise<SamplerResult>;
  production(test: RedisTest, scope: VariableScope): { action: string; changesData: boolean };
  targets(test: RedisTest, resolve: (text: string) => string): string[];
}

const sampler: RedisSampler = {
  type: 'redis',
  aliases: ['valkey'],
  summary: 'redis (a command, a pipeline, publish or subscribe on Redis)',
  read(raw, where) {
    const address = raw.url ?? raw.address ?? raw.connection;
    if (typeof address !== 'string' || !address.trim()) throw new ApsError('ConfigurationError', `A redis step needs url: redis://host:6379 (rediss:// for TLS) or address: host:port ${where}`);
    // (the address may hold a password: the message does not repeat it)
    if (!/\{\{/.test(address) && !parseRedisAddress(address))
      throw new ApsError('ConfigurationError', `url: of a redis step is redis://[user:password@]host:port[/db], rediss://… or host:port ${where}`);
    const given = ['command', 'commands', 'publish', 'subscribe'].filter((k) => has(raw[k]));
    if (given.length !== 1)
      throw new ApsError('ConfigurationError', `A redis step does one thing: command, commands, publish or subscribe${given.length ? `, not ${given.join(' and ')}` : ''} ${where}`);
    const out: Record<string, unknown> = { address: address.trim() };
    for (const k of ['username', 'password'] as const) {
      const v = k === 'username' ? (raw.username ?? raw.user) : raw.password;
      if (has(v)) out[k] = String(v);
    }
    if (has(raw.db ?? raw.database)) {
      const db = String(raw.db ?? raw.database);
      if (!/\{\{/.test(db) && !/^\d{1,4}$/.test(db.trim())) throw new ApsError('ConfigurationError', `db: is the number of a database (0, 1 …) ${where}`);
      out.db = /^\d+$/.test(db.trim()) ? Number(db) : db;
    }
    if (raw.tls === true || raw.tls === 'true') out.tls = true;
    Object.assign(out, readStepTls(raw, where));
    if (has(raw.command)) out.command = commandOf(raw.command, 'command:', where);
    if (has(raw.commands)) {
      if (!Array.isArray(raw.commands) || !raw.commands.length) throw new ApsError('ConfigurationError', `commands: is a list of commands, each a list ([GET, key]) or a text ("GET key") ${where}`);
      if (raw.commands.length > 10_000) throw new ApsError('ConfigurationError', `commands: has more than 10000 commands ${where}`);
      out.commands = raw.commands.map((c, i) => commandOf(c, `commands[${i}]`, where));
    }
    if (has(raw.publish)) {
      const p = raw.publish as Record<string, unknown>;
      if (typeof p !== 'object' || Array.isArray(p)) throw new ApsError('ConfigurationError', `publish: is { channel, message } ${where}`);
      if (typeof p.channel !== 'string' || !p.channel) throw new ApsError('ConfigurationError', `publish: needs channel: the channel the message goes to ${where}`);
      if (!has(p.message)) throw new ApsError('ConfigurationError', `publish: needs message: the text (or a map, sent as JSON) ${where}`);
      out.publish = { channel: p.channel, message: word(p.message, 'publish.message', where) };
    }
    if (has(raw.subscribe)) {
      const r = raw.subscribe as Record<string, unknown>;
      if (typeof r !== 'object' || Array.isArray(r)) throw new ApsError('ConfigurationError', `subscribe: is { channels: [...] } or { patterns: [...] }, with messages: and forMs: ${where}`);
      const unknown = Object.keys(r).filter((k) => !['channels', 'channel', 'patterns', 'pattern', 'messages', 'forMs'].includes(k));
      if (unknown.length) throw new ApsError('ConfigurationError', `subscribe: has channels, patterns, messages and forMs, not ${unknown.join(', ')} ${where}`);
      const names = (v: unknown) => (has(v) ? list(v).map((x) => String(x)) : []);
      const channels = names(r.channels ?? r.channel);
      const patterns = names(r.patterns ?? r.pattern);
      if ((!channels.length && !patterns.length) || [...channels, ...patterns].some((c) => !c))
        throw new ApsError('ConfigurationError', `subscribe: needs channels: [name …] or patterns: ["news.*" …] ${where}`);
      const messages = has(r.messages) ? Number(r.messages) : undefined;
      if (messages !== undefined && (!Number.isInteger(messages) || messages < 1 || messages > MAX_MESSAGES))
        throw new ApsError('ConfigurationError', `subscribe.messages is how many messages to wait for (1 to ${MAX_MESSAGES}) ${where}`);
      const forMs = has(r.forMs) ? Number(r.forMs) : undefined;
      if (forMs !== undefined && (!Number.isFinite(forMs) || forMs < 1 || forMs > 3_600_000))
        throw new ApsError('ConfigurationError', `subscribe.forMs is how long to listen, in milliseconds (1 to 3600000) ${where}`);
      out.subscribe = { ...(channels.length ? { channels } : {}), ...(patterns.length ? { patterns } : {}), ...(messages ? { messages } : {}), ...(forMs ? { forMs } : {}) };
    }
    return out;
  },
  run,
  production(test, scope) {
    if (test.subscribe) return { action: `Redis subscription "${test.name}"`, changesData: false };
    if (test.publish) return { action: `Redis message published by "${test.name}"`, changesData: true };
    const commands = (test.commands ?? [test.command ?? []]).map((c) => c.slice(0, 2).map((w) => scope.resolve(w)));
    return { action: `Redis ${commands.length > 1 ? 'commands' : 'command'} of "${test.name}"`, changesData: !commands.every(isReadOnlyRedis) };
  },
  targets(test, resolve) {
    const a = parseRedisAddress(resolve(test.address));
    return a ? [hostUrl(a.host, a.port)] : [];
  },
};

/** (`redis` is not one of the step types of model/types.ts yet: the sampler is typed on its own step and handed over as a Sampler.) */
export const redisSampler = sampler as unknown as Sampler;
