/**
 * The STOMP step: send to, read from, or ask and wait for the answer on a message broker that has a STOMP listener
 * (ActiveMQ, Artemis, RabbitMQ with its STOMP plug-in). This is how a JMS broker is reached without Java: `type: jms`
 * is the same step.
 *
 *   - name: Order placed
 *     type: stomp                                   # or jms
 *     url: "stomp://{{mqUser}}:{{mqPassword}}@localhost:61613"      # or stomps://
 *     host: /                                       # the virtual host header (default: the host of the url)
 *     send:
 *       destination: /queue/orders                  # or /topic/…
 *       body: { id: 7 }                             # a map is sent as JSON
 *       headers: { persistent: "true", priority: "4" }
 *
 *   - name: The order arrives
 *     type: stomp
 *     url: "{{STOMP_URL}}"
 *     subscribe: { destination: /queue/orders, messages: 1, forMs: 2000, ack: client, selector: "type = 'order'" }
 *     assertions: [{ type: equals, path: "$.messages[0].json.id", expected: 7 }]
 *
 *   - name: Price of an article
 *     type: stomp
 *     url: "{{STOMP_URL}}"
 *     request: { destination: /queue/prices, body: { article: 12 } }     # replyTo: a temporary queue of its own
 *     assertions: [{ type: equals, path: $.reply.json.price, expected: 9.5 }]
 *
 * A step has one of send, subscribe and request. The body the checks see:
 * `{ sent?, receipt?, messages?: [{ destination, body, json?, headers }], reply?: { destination, body, json?, headers } }`.
 *
 * `subscribe` without `forMs` waits for its messages until the step's time limit (then it fails); with `forMs` it takes
 * what came in that time (`forMs` is shorter than the step's time limit). Only the messages the step gives are taken
 * off a queue: what the broker sent along beyond `messages` stays there. An ERROR frame of the broker fails the step with the broker's message: the status is 500, the
 * body `{ error: { message, body } }`. The step speaks STOMP 1.2 (and 1.1 with a broker that only has that), without
 * heart-beats: a step is short.
 */
import { randomBytes } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';
import { tlsServerName } from './tcp.js';

export interface StompSend {
  /** /queue/name or /topic/name (what the broker's STOMP listener takes). */
  destination: string;
  /** Text, or a map or list that is sent as JSON. */
  body?: unknown;
  /** More headers of the SEND frame (persistent, priority, correlation-id, JMSType …). */
  headers?: Record<string, unknown>;
  contentType?: string;
  /** Wait for the broker's RECEIPT (default). */
  receipt?: boolean;
  /** `false`: no content-length header. ActiveMQ and Artemis make a JMS TextMessage of such a frame, a BytesMessage otherwise. */
  contentLength?: boolean;
}

export interface StompSubscribe {
  destination: string;
  /** How many messages to wait for (default 1). */
  messages?: number;
  /** Stop after this long and take what came. */
  forMs?: number;
  /**
   * auto (default): the messages the step gives are taken, as with client (on a queue the step acknowledges them one by
   * one, so that a message the broker sent along beyond `messages` stays in the queue; on a /topic/ the broker's own
   * auto is used). client, client-individual: the step acknowledges each message it gives in that mode.
   */
  ack?: 'auto' | 'client' | 'client-individual';
  /** A JMS selector (ActiveMQ, Artemis): only messages it holds for. */
  selector?: string;
  headers?: Record<string, unknown>;
}

export interface StompRequest {
  destination: string;
  body?: unknown;
  /** Where the answer is waited for (default: a temporary queue, /temp-queue/testpion-<id>). */
  replyTo?: string;
  headers?: Record<string, unknown>;
  contentType?: string;
  contentLength?: boolean;
}

// (TestType does not know `stomp` until the step type is wired in: the step is TestBase with its own `type`)
export interface StompTest extends Omit<TestBase, 'type'> {
  type: 'stomp';
  /** stomp://user:password@host:61613 or stomps://… (use {{variables}} for the password). */
  url: string;
  /** Instead of the user and password of the URL (a password with @ or / in it need not be encoded here). */
  username?: string;
  password?: string;
  /** The host header of CONNECT: the broker's virtual host. */
  host?: string;
  /** stomps: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  send?: StompSend;
  subscribe?: StompSubscribe;
  request?: StompRequest;
}

/** A sampler whose step type TestType does not list yet. */
type SamplerFor<T> = Pick<Sampler, 'type' | 'aliases' | 'summary' | 'read'> & {
  run(test: T, ...rest: Parameters<Sampler['run']> extends [unknown, ...infer R] ? R : never): ReturnType<Sampler['run']>;
  production(test: T): { action: string; changesData: boolean };
  targets(test: T, resolve: (text: string) => string): string[];
};

export interface StompFrame {
  command: string;
  headers: Record<string, string>;
  body: Buffer;
}

const MAX_MESSAGES = 1000;
/** The most bytes of one frame taken from the broker. */
const MAX_INCOMING = 16 * 1024 * 1024;
const MAX_BODY_TEXT = 1024 * 1024;

/** A header name or value as it goes on the wire: \ as \\, a line end as \n, a carriage return as \r, a colon as \c. */
export const escapeStompHeader = (s: string): string => s.replace(/[\\\n\r:]/g, (c) => (c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : '\\c'));

function unescapeStompHeader(s: string): string {
  return s.replace(/\\(.?)/g, (_m, c: string) => {
    if (c === 'n') return '\n';
    if (c === 'r') return '\r';
    if (c === 'c') return ':';
    if (c === '\\') return '\\';
    throw new ApsError('NetworkError', `The broker sent a header with the escape \\${c}, which STOMP does not have`);
  });
}

/**
 * A frame as bytes: the command, a line for every header, an empty line, the body and a NUL. CONNECT is the one frame
 * whose headers are not escaped (a 1.0 broker would not read them).
 */
export function stompFrame(command: string, headers: Array<[string, string]>, body?: Buffer): Buffer {
  const plain = command === 'CONNECT';
  for (const [k, v] of headers) {
    // a NUL ends the frame, and what follows it would be read as a frame of its own; CONNECT is written as it is, so a
    // line break there would be a header of its own (the value is not repeated: it may be the password)
    if (k.includes('\0') || v.includes('\0')) throw new ApsError('ConfigurationError', `The ${k.replace(/\0/g, '').slice(0, 40)} header of the ${command} frame has a NUL byte in it once its variables are filled in`);
    if (plain && /[\r\n]/.test(k + v)) throw new ApsError('ConfigurationError', `The ${k.replace(/[\r\n]/g, ' ').slice(0, 40)} of the connection has a line break in it once its variables are filled in`);
  }
  const head = `${command}\n${headers.map(([k, v]) => (plain ? `${k}:${v}` : `${escapeStompHeader(k)}:${escapeStompHeader(v)}`)).join('\n')}${headers.length ? '\n' : ''}\n`;
  return Buffer.concat([Buffer.from(head, 'utf8'), body ?? Buffer.alloc(0), Buffer.from([0])]);
}

/**
 * The first whole frame of `buf` and how many bytes it took (the line ends before it, which are the broker's
 * heart-beats, count in); `length` alone when there were only heart-beats; undefined while a part is still to come.
 */
export function takeStompFrame(buf: Buffer): { frame?: StompFrame; length: number } | undefined {
  let at = 0;
  while (at < buf.length && (buf[at] === 0x0a || buf[at] === 0x0d)) at++;
  if (at >= buf.length) return at ? { length: at } : undefined;
  const lines: string[] = [];
  let pos = at;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) {
      if (buf.length - at > MAX_INCOMING) throw new ApsError('NetworkError', 'The broker sent headers without an end (is this a STOMP port?)');
      return undefined;
    }
    const line = buf.subarray(pos, nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl).toString('utf8');
    pos = nl + 1;
    if (!line && lines.length) break;
    lines.push(line);
  }
  const command = lines[0]!;
  if (!/^[A-Z]+$/.test(command)) throw new ApsError('NetworkError', `The broker sent "${command.slice(0, 40)}" where a STOMP frame begins (is this a STOMP port?)`);
  // (no prototype while it is filled: a header named constructor or __proto__ is a header like any other)
  const own: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const plain = command === 'CONNECTED';
    const k = plain ? line.slice(0, colon) : unescapeStompHeader(line.slice(0, colon));
    // (a header that comes twice: the first one counts)
    if (!(k in own)) own[k] = plain ? line.slice(colon + 1) : unescapeStompHeader(line.slice(colon + 1));
  }
  const headers: Record<string, string> = { ...own };
  let end: number;
  const length = own['content-length'] !== undefined ? Number(own['content-length']) : undefined;
  if (length !== undefined && Number.isInteger(length) && length >= 0) {
    if (length > MAX_INCOMING) throw new ApsError('NetworkError', `The broker sent a message of ${length} bytes, more than the ${MAX_INCOMING} this step takes`);
    end = pos + length;
    if (buf.length < end + 1) return undefined;
    if (buf[end] !== 0) throw new ApsError('NetworkError', 'The broker sent a frame whose body does not end where its content-length says');
  } else {
    end = buf.indexOf(0, pos);
    if (end < 0) {
      if (buf.length - at > MAX_INCOMING) throw new ApsError('NetworkError', `The broker sent a frame of more than ${MAX_INCOMING} bytes`);
      return undefined;
    }
  }
  return { frame: { command, headers, body: Buffer.from(buf.subarray(pos, end)) }, length: end + 1 };
}

/** The broker sent an ERROR frame: a result of the step, not a crash. */
class BrokerError extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

class StompClient {
  private buf: Buffer = Buffer.alloc(0);
  private rejecters = new Set<(e: Error) => void>();
  private receipts = new Map<string, () => void>();
  private onConnected?: (f: StompFrame) => void;
  failed?: Error;
  /** What the step waits for now (for the messages of a timeout or a lost connection). */
  stage = 'the connection';
  socketClosed = false;
  onMessage?: (f: StompFrame) => void;
  onClose?: () => void;

  constructor(
    private socket: Socket,
    private name: string,
  ) {
    socket.on('data', (d: Buffer) => this.data(d));
    socket.on('error', (e) => this.fail(new ApsError('NetworkError', `${name}: ${e.message}`)));
    socket.on('close', () => {
      this.socketClosed = true;
      this.onClose?.();
      this.fail(
        new ApsError('NetworkError', `${name} closed the connection while the step waited for ${this.stage}${this.stage === 'CONNECTED' ? ' (a wrong user or password, or not a STOMP port?)' : ''}`),
      );
    });
  }

  fail(e: Error): void {
    if (this.failed) return;
    this.failed = e;
    this.receipts.clear();
    for (const r of [...this.rejecters]) r(e);
    this.rejecters.clear();
  }

  /** A promise that `setup` fulfils, or that fails when the connection does. */
  until<T>(setup: (ok: (v: T) => void) => void): Promise<T> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise<T>((ok, fail) => {
      this.rejecters.add(fail);
      setup((v) => {
        this.rejecters.delete(fail);
        ok(v);
      });
    });
  }

  write(command: string, headers: Array<[string, string]>, body?: Buffer): void {
    this.raw(stompFrame(command, headers, body));
  }

  /** A frame that is made already. */
  raw(frame: Buffer): void {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(frame);
  }

  connected(what: string): Promise<StompFrame> {
    this.stage = what;
    return this.until((ok) => (this.onConnected = ok));
  }

  /** Send a frame with a receipt header and wait for its RECEIPT. */
  withReceipt(id: string, command: string, headers: Array<[string, string]>, body?: Buffer): Promise<void> {
    this.stage = `the RECEIPT of ${command}`;
    return this.until<void>((ok) => {
      this.receipts.set(id, () => ok());
      this.write(command, [...headers, ['receipt', id]], body);
    });
  }

  private data(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    try {
      for (;;) {
        const got = takeStompFrame(this.buf);
        if (!got) break;
        this.buf = this.buf.subarray(got.length);
        // (line ends between frames are the broker's heart-beats: nothing to do with them)
        if (got.frame) this.frame(got.frame);
      }
    } catch (e) {
      this.fail(e instanceof ApsError ? e : new ApsError('NetworkError', `${this.name} sent a frame that cannot be read: ${(e as Error).message}`));
      this.socket.destroy();
    }
  }

  private frame(f: StompFrame): void {
    if (f.command === 'CONNECTED') this.onConnected?.(f);
    else if (f.command === 'MESSAGE') this.onMessage?.(f);
    else if (f.command === 'RECEIPT') {
      const id = f.headers['receipt-id'] ?? '';
      const ok = this.receipts.get(id);
      this.receipts.delete(id);
      ok?.();
    } else if (f.command === 'ERROR') this.fail(new BrokerError(f.headers.message ?? 'The broker sent an ERROR frame', f.body.toString('utf8')));
  }

  /** DISCONNECT with a receipt, then the end of the connection; the answer is waited for at most two seconds. */
  async disconnect(): Promise<void> {
    if (!this.socketClosed && !this.socket.destroyed) {
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, 2000);
        const done = () => {
          clearTimeout(t);
          ok();
        };
        this.onClose = done;
        this.receipts.set('bye', done);
        this.write('DISCONNECT', [['receipt', 'bye']]);
      });
      this.onClose = undefined;
    }
    this.socket.destroy();
  }

  destroy(): void {
    this.socket.destroy();
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasVars = (v: unknown) => typeof v === 'string' && /\{\{/.test(v);
/** A url for a message: without everything up to its last @ (a password may hold / or @ itself). */
const withoutCredentials = (url: string) => url.replace(/\/\/.*@/, '//');

function mapOf(v: unknown, key: string, allowed: string[], example: string, where: string): Record<string, unknown> {
  if (!isMap(v)) throw new ApsError('ConfigurationError', `${key}: is a map, e.g. ${example} ${where}`);
  const unknown = Object.keys(v).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `${key}: has ${allowed.join(', ')}, not ${unknown.join(', ')} ${where}`);
  return v;
}

const flag = (m: Record<string, unknown>, k: string) => (m[k] === true || m[k] === 'true' ? { [k]: true } : m[k] === false || m[k] === 'false' ? { [k]: false } : {});
const text = (m: Record<string, unknown>, k: string) => (m[k] !== undefined && m[k] !== null ? { [k]: String(m[k]) } : {});

function destinationOf(m: Record<string, unknown>, key: string, where: string): string {
  if (typeof m.destination !== 'string' || !m.destination.trim()) throw new ApsError('ConfigurationError', `${key}: needs destination: /queue/name or /topic/name ${where}`);
  return m.destination.trim();
}

function headersOf(m: Record<string, unknown>, key: string, where: string): { headers?: Record<string, unknown> } {
  if (m.headers === undefined || m.headers === null) return {};
  if (!isMap(m.headers)) throw new ApsError('ConfigurationError', `${key}.headers is a map of names and values ${where}`);
  return { headers: m.headers };
}

/** Where the step connects and as whom, with its variables filled in. */
function connectionOf(test: StompTest, resolve: (text: string) => string): { host: string; port: number; tls: boolean; vhost: string; username?: string; password?: string; shown: string } {
  const raw = resolve(test.url).trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApsError('ConfigurationError', `The url of "${test.name}" is not stomp://user:password@host:61613: ${withoutCredentials(raw).slice(0, 80)}`);
  }
  if (u.protocol !== 'stomp:' && u.protocol !== 'stomps:' && u.protocol !== 'stomp+ssl:')
    throw new ApsError('ConfigurationError', `The url of "${test.name}" must begin with stomp:// or stomps://, not ${u.protocol}//`);
  const secure = u.protocol !== 'stomp:';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new ApsError('ConfigurationError', `The url of "${test.name}" has no host: stomp://user:password@host:61613`);
  const port = u.port ? Number(u.port) : secure ? 61614 : 61613;
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const username = test.username !== undefined ? resolve(test.username) : u.username ? decode(u.username) : undefined;
  const password = test.password !== undefined ? resolve(test.password) : u.username || u.password ? decode(u.password) : undefined;
  return {
    host,
    port,
    tls: secure,
    vhost: test.host !== undefined ? resolve(test.host) : host,
    username,
    password,
    shown: `${secure ? 'stomps' : 'stomp'}://${host.includes(':') ? `[${host}]` : host}:${port}`,
  };
}

/** The body of a SEND and the headers that describe it. */
function outgoing(o: { body?: unknown; headers?: Record<string, unknown>; contentType?: string; contentLength?: boolean }, name: string): { body: Buffer; headers: Array<[string, string]> } {
  const isText = typeof o.body === 'string';
  const body = Buffer.from(o.body === undefined || o.body === null ? '' : isText ? (o.body as string) : JSON.stringify(o.body), 'utf8');
  const headers = new Map<string, string>();
  headers.set('content-type', o.contentType ?? (isText || o.body === undefined || o.body === null ? 'text/plain' : 'application/json'));
  for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined && v !== null) headers.set(k, typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
  // what the step itself says is not a header to set
  for (const k of ['destination', 'content-length', 'receipt']) headers.delete(k);
  if (o.contentLength === false) {
    if (body.includes(0)) throw new ApsError('ConfigurationError', `The body of "${name}" has a NUL byte in it: it needs its content-length (leave contentLength: false out)`);
  } else headers.set('content-length', String(body.length));
  return { body, headers: [...headers] };
}

/** A message as the checks see it. */
function shown(f: StompFrame): Record<string, unknown> {
  const body = f.body.toString('utf8');
  let json: unknown;
  if (/^\s*[[{"\d\-tfn]/.test(body) && body.length <= MAX_BODY_TEXT) {
    try {
      json = JSON.parse(body);
    } catch {
      /* not JSON: the text is the body */
    }
  }
  return { destination: f.headers.destination ?? '', body: body.length > MAX_BODY_TEXT ? body.slice(0, MAX_BODY_TEXT) : body, ...(json !== undefined ? { json } : {}), headers: f.headers };
}

export const stompSampler: SamplerFor<StompTest> = {
  type: 'stomp',
  aliases: ['jms'],
  summary: 'stomp (send to, read from, or ask on a message broker: ActiveMQ, Artemis, RabbitMQ; jms is the same)',
  read(raw, where) {
    const url = raw.url ?? raw.address ?? raw.connection;
    if (typeof url !== 'string' || !url.trim()) throw new ApsError('ConfigurationError', `A stomp step needs url: stomp://user:password@host:61613 (or stomps://) ${where}`);
    if (!hasVars(url) && !/^stomp(s|\+ssl)?:\/\/[^/]/i.test(url.trim()))
      throw new ApsError('ConfigurationError', `url: is stomp://user:password@host:61613 or stomps://…, not "${withoutCredentials(url).slice(0, 80)}" ${where}`);
    const ops = ['send', 'subscribe', 'request'].filter((k) => raw[k] !== undefined && raw[k] !== null);
    if (ops.length !== 1)
      throw new ApsError(
        'ConfigurationError',
        ops.length ? `A stomp step does one thing: send, subscribe or request, not ${ops.join(' and ')} ${where}` : `A stomp step needs send:, subscribe: or request: ${where}`,
      );

    let send: StompSend | undefined;
    if (ops[0] === 'send') {
      const m = mapOf(raw.send, 'send', ['destination', 'body', 'headers', 'contentType', 'receipt', 'contentLength'], '{ destination: /queue/orders, body: hello }', where);
      send = {
        destination: destinationOf(m, 'send', where),
        ...(m.body !== undefined && m.body !== null ? { body: m.body } : {}),
        ...headersOf(m, 'send', where),
        ...text(m, 'contentType'),
        ...flag(m, 'receipt'),
        ...flag(m, 'contentLength'),
      };
    }
    let subscribe: StompSubscribe | undefined;
    if (ops[0] === 'subscribe') {
      const m =
        typeof raw.subscribe === 'string'
          ? { destination: raw.subscribe }
          : mapOf(raw.subscribe, 'subscribe', ['destination', 'messages', 'forMs', 'ack', 'selector', 'headers'], '{ destination: /queue/orders, messages: 1, forMs: 2000 }', where);
      const messages = m.messages === undefined || m.messages === null ? undefined : Number(m.messages);
      if (messages !== undefined && (!Number.isInteger(messages) || messages < 1 || messages > MAX_MESSAGES))
        throw new ApsError('ConfigurationError', `subscribe.messages is how many messages to wait for (1 to ${MAX_MESSAGES}) ${where}`);
      const forMs = m.forMs === undefined || m.forMs === null ? undefined : Number(m.forMs);
      if (forMs !== undefined && (!Number.isFinite(forMs) || forMs < 0 || forMs > 3_600_000))
        throw new ApsError('ConfigurationError', `subscribe.forMs is how long to wait for the messages, in milliseconds ${where}`);
      if (m.ack !== undefined && m.ack !== null && !['auto', 'client', 'client-individual'].includes(String(m.ack)))
        throw new ApsError('ConfigurationError', `subscribe.ack is auto or client, not "${String(m.ack)}" ${where}`);
      subscribe = {
        destination: destinationOf(m, 'subscribe', where),
        ...(messages ? { messages } : {}),
        ...(forMs !== undefined ? { forMs } : {}),
        ...(m.ack ? { ack: String(m.ack) as StompSubscribe['ack'] } : {}),
        ...text(m, 'selector'),
        ...headersOf(m, 'subscribe', where),
      };
    }
    let request: StompRequest | undefined;
    if (ops[0] === 'request') {
      const m = mapOf(raw.request, 'request', ['destination', 'body', 'replyTo', 'headers', 'contentType', 'contentLength'], '{ destination: /queue/prices, body: { article: 12 } }', where);
      request = {
        destination: destinationOf(m, 'request', where),
        ...(m.body !== undefined && m.body !== null ? { body: m.body } : {}),
        ...text(m, 'replyTo'),
        ...headersOf(m, 'request', where),
        ...text(m, 'contentType'),
        ...flag(m, 'contentLength'),
      };
    }
    return {
      url: url.trim(),
      ...text(raw, 'username'),
      ...(raw.username === undefined && raw.user !== undefined && raw.user !== null ? { username: String(raw.user) } : {}),
      ...(raw.username === undefined && raw.user === undefined && raw.login !== undefined && raw.login !== null ? { username: String(raw.login) } : {}),
      ...text(raw, 'password'),
      ...(raw.password === undefined && raw.passcode !== undefined && raw.passcode !== null ? { password: String(raw.passcode) } : {}),
      ...text(raw, 'host'),
      ...(raw.host === undefined && raw.vhost !== undefined && raw.vhost !== null ? { host: String(raw.vhost) } : {}),
      ...readStepTls(raw, where),
      ...(send ? { send } : {}),
      ...(subscribe ? { subscribe } : {}),
      ...(request ? { request } : {}),
    };
  },

  async run(test, scope, svc, span, signal) {
    const to = connectionOf(test, (t) => scope.resolve(t));
    // the password is masked wherever the broker or an error repeats it
    svc.redactor.addSecret(to.password);
    await assertUrlAllowed(new URL(`http://${to.host.includes(':') ? `[${to.host}]` : to.host}:${to.port}`));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    const send = test.send ? scope.resolveDeep(test.send) : undefined;
    const subscribe = test.subscribe ? scope.resolveDeep(test.subscribe) : undefined;
    const request = test.request ? scope.resolveDeep(test.request) : undefined;
    const operation = send ? 'send' : subscribe ? 'subscribe' : 'request';
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    if (subscribe?.forMs !== undefined && Number(subscribe.forMs) >= timeoutMs)
      throw new ApsError('ConfigurationError', `subscribe.forMs of "${test.name}" is ${subscribe.forMs} ms, but the step may take ${timeoutMs} ms at most: raise timeoutMs above forMs`);
    const s = span.child(`stomp ${operation}`, 'internal', { attributes: { broker: to.shown } });
    const t0 = performance.now();
    const from = currentSourceAddress(); // under load: this user's own address
    const socket: Socket = to.tls
      ? tlsConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}), servername: tlsServerName(to.host), ...tlsWith })
      : netConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}) });
    socket.setNoDelay(true);
    const client = new StompClient(socket, to.shown);
    const timer = setTimeout(() => {
      client.fail(new ApsError('TimeoutError', `${to.shown} did not send ${client.stage} within ${timeoutMs} ms`));
      client.destroy();
    }, timeoutMs);
    const onAbort = () => {
      client.fail(new ApsError('CancelledError', 'Cancelled'));
      client.destroy();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    const body: Record<string, unknown> = {};
    const checks: CheckResult[] = [];
    let input = `${to.shown} · ${operation}`;
    let server: string | undefined;
    let version = '1.0';
    let connectMs: number | undefined;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    try {
      await client.until<void>((ok) => socket.once(to.tls ? 'secureConnect' : 'connect', () => ok()));
      connectMs = performance.now() - t0;
      // (the frame is made before anything waits for its answer: a line break in it is refused here)
      const connect = stompFrame('CONNECT', [
        ['accept-version', '1.1,1.2'],
        ['host', to.vhost],
        ...(to.username !== undefined ? ([['login', to.username]] as Array<[string, string]>) : []),
        ...(to.password !== undefined ? ([['passcode', to.password]] as Array<[string, string]>) : []),
        ['heart-beat', '0,0'],
      ]);
      const greeted = client.connected('CONNECTED');
      client.raw(connect);
      const hello = await greeted;
      version = hello.headers.version ?? '1.0';
      server = hello.headers.server;

      // the messages that come, from the first frame on (a broker may send one in the same packet as a RECEIPT)
      const messages: StompFrame[] = [];
      let notify: (() => void) | undefined;
      client.onMessage = (f) => {
        messages.push(f);
        notify?.();
      };
      const collect = async (want: number, forMs: number | undefined, what: string) => {
        client.stage = what;
        await client.until<void>((ok) => {
          notify = () => {
            if (messages.length >= want) ok();
          };
          notify();
          if (forMs !== undefined) waiting = setTimeout(() => ok(), forMs);
        });
        clearTimeout(waiting);
        notify = undefined;
        return messages.slice(0, want);
      };

      if (send) {
        const out = outgoing(send, test.name);
        input = `${to.shown} · send to ${send.destination} · ${out.body.length} bytes`;
        const headers: Array<[string, string]> = [['destination', send.destination], ...out.headers];
        if (send.receipt !== false) {
          await client.withReceipt('send-1', 'SEND', headers, out.body);
          body.receipt = true;
        } else client.write('SEND', headers, out.body);
        body.sent = true;
      } else if (subscribe) {
        const want = subscribe.messages ?? 1;
        const asked = subscribe.ack ?? 'auto';
        // a broker sends what it has, not only what is asked for: with its own auto every message it sent would be gone
        // from a queue, also those the step does not give. So on a queue the step acknowledges the ones it gives, one by
        // one (1.0 has no client-individual: there client, which takes all up to the last one given), and the rest stays.
        const ack = asked === 'auto' && !/^\/topic\//.test(subscribe.destination) ? (version === '1.0' ? 'client' : 'client-individual') : asked;
        input = `${to.shown} · subscribe to ${subscribe.destination} for ${want} message${want === 1 ? '' : 's'}`;
        const extra = Object.entries(subscribe.headers ?? {})
          .filter(([k, v]) => v !== undefined && v !== null && !['id', 'destination', 'ack'].includes(k))
          .map(([k, v]): [string, string] => [k, String(v)]);
        // no more than the step takes is held for it: the rest stays with the broker for others (each broker has a header of its
        // own for this and passes over the others); a header the step sets itself wins
        const said = new Set(extra.map(([k]) => k.toLowerCase()));
        if (ack !== 'auto') for (const k of ['prefetch-count', 'activemq.prefetchSize']) if (!said.has(k.toLowerCase())) extra.push([k, String(want)]);
        client.write('SUBSCRIBE', [
          ['id', 'sub-0'],
          ['destination', subscribe.destination],
          ['ack', ack],
          ...(subscribe.selector ? ([['selector', subscribe.selector]] as Array<[string, string]>) : []),
          ...extra,
        ]);
        const got = await collect(want, subscribe.forMs, `${want === 1 ? 'a message' : `${want} messages`} on ${subscribe.destination}`);
        if (ack !== 'auto') {
          // 1.2 names the message by its ack header; 1.1 and 1.0 by its message-id (1.1 with the subscription)
          for (const m of got)
            client.write(
              'ACK',
              version === '1.2'
                ? [['id', m.headers.ack ?? m.headers['message-id'] ?? '']]
                : [
                    ['subscription', 'sub-0'],
                    ['message-id', m.headers['message-id'] ?? ''],
                  ],
            );
        }
        client.write('UNSUBSCRIBE', [['id', 'sub-0']]);
        body.messages = got.map(shown);
      } else if (request) {
        const replyTo = request.replyTo || `/temp-queue/testpion-${randomBytes(6).toString('hex')}`;
        const out = outgoing({ ...request, headers: { ...request.headers, 'reply-to': replyTo } }, test.name);
        input = `${to.shown} · request to ${request.destination} · ${out.body.length} bytes · answer on ${replyTo}`;
        // RabbitMQ makes the temporary queue of a reply-to header itself and sends its messages without a SUBSCRIBE (it
        // refuses one to /temp-queue/); the other brokers want the subscription first
        const own = /^RabbitMQ\b/i.test(server ?? '') && replyTo.startsWith('/temp-queue/');
        if (!own)
          await client.withReceipt('sub-0', 'SUBSCRIBE', [
            ['id', 'sub-0'],
            ['destination', replyTo],
            ['ack', 'auto'],
          ]);
        await client.withReceipt('send-1', 'SEND', [['destination', request.destination], ...out.headers], out.body);
        body.sent = true;
        body.receipt = true;
        const [reply] = await collect(1, undefined, `the answer on ${replyTo}`);
        if (!own) client.write('UNSUBSCRIBE', [['id', 'sub-0']]);
        body.reply = shown(reply!);
      }
      await client.disconnect();
      // without a receipt the broker's no to a SEND is only heard while the connection ends: it is still a no
      if (send && send.receipt === false && client.failed instanceof BrokerError) throw client.failed;
    } catch (e) {
      clearTimeout(waiting);
      client.destroy();
      if (!(e instanceof BrokerError)) {
        // (an error text of the system or the broker may repeat what was sent)
        const err =
          e instanceof ApsError
            ? new ApsError(e.kind, svc.redactor.redactString(e.message), { why: e.why, suggestions: e.suggestions })
            : new ApsError('NetworkError', svc.redactor.redactString(`${to.shown}: ${(e as Error).message}`));
        s.fail(err);
        throw err;
      }
      // the broker said no: the step fails with the broker's words
      const message = svc.redactor.redactString(e.message);
      const detail = svc.redactor.redactString(e.detail.slice(0, 4000));
      for (const k of Object.keys(body)) delete body[k];
      body.error = { message, ...(detail ? { body: detail } : {}) };
      checks.push({
        type: 'stomp',
        name: 'broker answer',
        passed: false,
        source: 'deterministic',
        message: `The broker answered with an ERROR frame: ${message}${detail && detail !== message ? ` (${detail.replace(/\s+/g, ' ').slice(0, 300)})` : ''}`,
      });
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const out = JSON.stringify(body);
      s.setAttributes({ durationMs: ms });
      s.end({ status: 'error', output: out });
      return { ctx: { status: 500, body, text: out, latencyMs: ms }, input, output: out, metadata: { broker: to.shown, operation, version, ...(server ? { server } : {}) }, checks };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const out = JSON.stringify(body);
    const count = Array.isArray(body.messages) ? body.messages.length : undefined;
    s.setAttributes({ durationMs: ms, ...(count !== undefined ? { messages: count } : {}) });
    s.end({ status: 'ok', output: svc.redactor.redactString(out.slice(0, 16_000)) });
    return {
      ctx: { status: 200, body, text: out, latencyMs: ms },
      input,
      output: svc.redactor.redactString(out.slice(0, 20_000)),
      metadata: {
        broker: to.shown,
        operation,
        version,
        ...(server ? { server } : {}),
        ...(count !== undefined ? { messages: count } : {}),
        ...(connectMs !== undefined ? { connectMs: Math.round(connectMs * 100) / 100 } : {}),
      },
    };
  },

  production: (test) => ({
    action: `STOMP ${test.send ? 'message sent' : test.request ? 'request sent' : 'messages read'} by "${test.name}"`,
    // (a subscription takes its messages off a queue; on a topic it only listens)
    changesData: !test.subscribe || !/^\/topic\//.test(test.subscribe.destination),
  }),

  targets(test, resolve) {
    try {
      const to = connectionOf(test, resolve);
      return [`http://${to.host.includes(':') ? `[${to.host}]` : to.host}:${to.port}`];
    } catch {
      return [];
    }
  },
};
