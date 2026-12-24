/**
 * The AMQP step: publish to, read from, declare or purge on a RabbitMQ broker (AMQP 0-9-1), over a connection of its
 * own that is closed cleanly when the step ends.
 *
 *   - name: Order placed
 *     type: amqp
 *     url: "amqp://{{mqUser}}:{{mqPassword}}@localhost:5672/shop"     # or amqps://; the path is the virtual host
 *     declare:                                                        # optional, before the operation
 *       queue: { name: orders, durable: true }
 *       exchange: { name: shop, type: topic, durable: true }
 *       bind: { queue: orders, exchange: shop, routingKey: "order.*" }
 *     publish:
 *       exchange: shop
 *       routingKey: order.placed
 *       body: { id: 7 }                                               # a map is sent as JSON
 *       properties: { correlationId: "{{$uuid}}", persistent: true, headers: { source: test } }
 *       confirm: true                                                 # wait for the broker's Basic.Ack
 *       mandatory: true                                               # a message no queue takes fails the step
 *
 *   - name: The order arrives
 *     type: amqp
 *     url: "{{AMQP_URL}}"
 *     get: { queue: orders, messages: 1, forMs: 2000 }                # ack: false leaves the messages in the queue
 *     assertions: [{ type: equals, path: "$.messages[0].json.id", expected: 7 }]
 *
 *   - { name: Empty the queue, type: amqp, url: "{{AMQP_URL}}", purge: orders }
 *
 * A step has one of publish, get and purge, or declare alone. The body the checks see:
 * `{ published?, confirmed?, returned?: { code, text }, messages?: [{ body, json?, bytes, exchange, routingKey,
 * redelivered, properties }], purged?, queue?: { name, messageCount, consumerCount } }`.
 *
 * `get` without `forMs` waits for its messages until the step's time limit (then it fails); with `forMs` it takes what
 * came in that time (`forMs` is shorter than the step's time limit). When the broker closes the channel or the connection (404 no such queue, 403 access refused …)
 * the step fails with the broker's code and text: the status is the code, the body `{ error: { code, text } }`.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';
import { tlsServerName } from './tcp.js';
import {
  AmqpReader,
  FRAME_BODY,
  FRAME_HEADER,
  FRAME_HEARTBEAT,
  FRAME_METHOD,
  M,
  PROTOCOL_HEADER,
  bodyFrames,
  contentHeaderFrame,
  heartbeatFrame,
  methodFrame,
  readContentHeader,
  tableToJson,
  takeFrame,
  type AmqpProperties,
  type AmqpTable,
  type AmqpWriter,
} from './amqp-codec.js';

export interface AmqpQueueDeclare {
  /** Empty: the broker names the queue (the name is in the body, and `bind` and `get` use it). */
  name?: string;
  durable?: boolean;
  autoDelete?: boolean;
  exclusive?: boolean;
  /** Only ask for the queue: it is not made, and a queue that is not there is a 404. */
  passive?: boolean;
  /** x-message-ttl, x-queue-type … */
  arguments?: Record<string, unknown>;
}

export interface AmqpPublish {
  exchange?: string;
  routingKey?: string;
  /** Text, or a map or list that is sent as JSON. */
  body?: unknown;
  properties?: {
    contentType?: string;
    contentEncoding?: string;
    correlationId?: string;
    replyTo?: string;
    messageId?: string;
    type?: string;
    /** Milliseconds the message lives. */
    expiration?: string | number;
    persistent?: boolean;
    priority?: number;
    appId?: string;
    userId?: string;
    /** Seconds since 1970. */
    timestamp?: number;
    headers?: Record<string, unknown>;
  };
  /** Wait for the broker to say it took the message. */
  confirm?: boolean;
  /** The broker gives the message back when no queue takes it: that fails the step. */
  mandatory?: boolean;
}

export interface AmqpGet {
  /** Without it: the queue `declare` made. */
  queue?: string;
  /** How many messages to wait for (default 1). */
  messages?: number;
  /** Take them off the queue (default). `false`: they stay in the queue. */
  ack?: boolean;
  /** Stop after this long and take what came. */
  forMs?: number;
}

// (TestType does not know `amqp` until the step type is wired in: the step is TestBase with its own `type`)
export interface AmqpTest extends Omit<TestBase, 'type'> {
  type: 'amqp';
  /** amqp://user:password@host:5672/vhost or amqps://… (use {{variables}} for the password). */
  url: string;
  /** Instead of the user and password of the URL (a password with @ or / in it need not be encoded here). */
  username?: string;
  password?: string;
  /** Instead of the path of the URL. */
  vhost?: string;
  /** amqps: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  declare?: {
    queue?: AmqpQueueDeclare;
    exchange?: { name: string; type?: string; durable?: boolean; autoDelete?: boolean; passive?: boolean };
    bind?: { queue?: string; exchange: string; routingKey?: string };
  };
  publish?: AmqpPublish;
  get?: AmqpGet;
  /** The queue to empty. */
  purge?: string;
}

/** A sampler whose step type TestType does not list yet. */
type SamplerFor<T> = Pick<Sampler, 'type' | 'aliases' | 'summary' | 'read'> & {
  run(test: T, ...rest: Parameters<Sampler['run']> extends [unknown, ...infer R] ? R : never): ReturnType<Sampler['run']>;
  production(test: T): { action: string; changesData: boolean };
  targets(test: T, resolve: (text: string) => string): string[];
};

/** The frame size asked of the broker, and so the largest frame taken from it (it may not send more than the size agreed). */
const MAX_FRAME = 131072;
/** The largest message taken from the broker. */
const MAX_BODY = 64 * 1024 * 1024;
const MAX_MESSAGES = 1000;
/** The most text of one message kept in the body. */
const MAX_BODY_TEXT = 1024 * 1024;

/** The broker closed the channel or the connection: a result of the step, not a crash. */
class BrokerClosed extends Error {
  constructor(
    readonly scope: 'channel' | 'connection',
    readonly code: number,
    readonly text: string,
    readonly classId: number,
    readonly methodId: number,
  ) {
    super(`${code} ${text}`);
  }
}

interface Incoming {
  kind: 'deliver' | 'return';
  deliveryTag?: number | bigint;
  redelivered?: boolean;
  exchange: string;
  routingKey: string;
  replyCode?: number;
  replyText?: string;
  properties: AmqpProperties;
  body: Buffer;
}

/** One connection with one channel (number 1). */
class AmqpClient {
  private buf: Buffer = Buffer.alloc(0);
  private rejecters = new Set<(e: Error) => void>();
  private expects: Array<{ id: number; ok: (r: AmqpReader) => void }> = [];
  private content?: { msg: Incoming; size: number; chunks: Buffer[]; got: number; header: boolean };
  private beat?: ReturnType<typeof setInterval>;
  private onCloseOk?: () => void;
  failed?: Error;
  /** What the step waits for now (for the messages of a timeout or a lost connection). */
  stage = 'the connection';
  frameMax = MAX_FRAME;
  socketClosed = false;
  onDeliver?: (m: Incoming) => void;
  onReturn?: (m: Incoming) => void;
  onConfirm?: (ok: boolean) => void;

  constructor(
    private socket: Socket,
    private name: string,
  ) {
    socket.on('data', (d: Buffer) => this.data(d));
    socket.on('error', (e) => this.fail(new ApsError('NetworkError', `${name}: ${e.message}`)));
    socket.on('close', () => {
      this.socketClosed = true;
      this.onCloseOk?.();
      this.fail(new ApsError('NetworkError', `${name} closed the connection while the step waited for ${this.stage}${this.stage === 'Connection.Tune' ? ' (a wrong user or password?)' : ''}`));
    });
  }

  /** Everything that waits is given the error; what is asked later gets it at once. */
  fail(e: Error): void {
    if (this.failed) return;
    this.failed = e;
    this.expects = [];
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

  write(b: Buffer): void {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(b);
  }

  /** Wait for a method of the broker. */
  expect(id: number, what: string): Promise<AmqpReader> {
    this.stage = what;
    return this.until((ok) => this.expects.push({ id, ok }));
  }

  /** Send a method and wait for its answer. */
  rpc(channel: number, id: number, okId: number, what: string, build?: (w: AmqpWriter) => void): Promise<AmqpReader> {
    this.stage = what;
    return this.until((ok) => {
      this.expects.push({ id: okId, ok });
      this.write(methodFrame(channel, id, build));
    });
  }

  private data(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    try {
      // a broker that speaks another version answers the protocol header with its own and closes
      if (this.buf[0] === 0x41) {
        if (this.buf.length < 8) return;
        throw new ApsError(
          'NetworkError',
          `${this.name} does not speak AMQP 0-9-1 (it offers ${this.buf.subarray(0, 4).toString('latin1')} ${[...this.buf.subarray(4, 8)].join('.')}): an amqp step needs RabbitMQ or another 0-9-1 broker`,
        );
      }
      for (;;) {
        const f = takeFrame(this.buf, MAX_FRAME);
        if (!f) break;
        this.buf = this.buf.subarray(f.length);
        this.frame(f.type, f.channel, f.payload);
      }
    } catch (e) {
      this.fail(e instanceof ApsError ? e : new ApsError('NetworkError', `${this.name} sent a frame that cannot be read: ${(e as Error).message}`));
      this.socket.destroy();
    }
  }

  private frame(type: number, channel: number, payload: Buffer): void {
    if (type === FRAME_HEARTBEAT) return this.write(heartbeatFrame());
    if (type === FRAME_HEADER) {
      if (!this.content) return;
      const h = readContentHeader(payload);
      // (the size is the broker's word: a message is not kept in memory beyond this)
      if (!(h.bodySize <= MAX_BODY)) throw new ApsError('NetworkError', `${this.name} sent a message of ${h.bodySize} bytes, more than the ${MAX_BODY} this step takes`);
      this.content.msg.properties = h.properties;
      this.content.size = h.bodySize;
      this.content.header = true;
      if (h.bodySize === 0) this.complete();
      return;
    }
    if (type === FRAME_BODY) {
      if (!this.content?.header) return;
      this.content.chunks.push(payload);
      this.content.got += payload.length;
      if (this.content.got > this.content.size) throw new ApsError('NetworkError', `${this.name} sent more of a message than its header said (${this.content.got} of ${this.content.size} bytes)`);
      if (this.content.got >= this.content.size) this.complete();
      return;
    }
    if (type !== FRAME_METHOD) return;
    const r = new AmqpReader(payload);
    const id = (r.short() << 16) | r.short();
    switch (id) {
      case M.connectionClose:
      case M.channelClose: {
        const code = r.short();
        const text = r.shortstr();
        const closed = new BrokerClosed(id === M.channelClose ? 'channel' : 'connection', code, text, r.short(), r.short());
        this.write(methodFrame(channel, id === M.channelClose ? M.channelCloseOk : M.connectionCloseOk));
        this.fail(closed);
        return;
      }
      case M.connectionCloseOk:
        return this.onCloseOk?.();
      case M.basicDeliver: {
        r.shortstr(); // the consumer tag
        const deliveryTag = r.longlong();
        const [redelivered] = r.bits(1);
        this.content = {
          msg: { kind: 'deliver', deliveryTag, redelivered: !!redelivered, exchange: r.shortstr(), routingKey: r.shortstr(), properties: {}, body: Buffer.alloc(0) },
          size: 0,
          chunks: [],
          got: 0,
          header: false,
        };
        return;
      }
      case M.basicReturn: {
        const replyCode = r.short();
        const replyText = r.shortstr();
        this.content = {
          msg: { kind: 'return', replyCode, replyText, exchange: r.shortstr(), routingKey: r.shortstr(), properties: {}, body: Buffer.alloc(0) },
          size: 0,
          chunks: [],
          got: 0,
          header: false,
        };
        return;
      }
      case M.basicAck:
        return this.onConfirm?.(true);
      case M.basicNack:
        return this.onConfirm?.(false);
      case M.basicCancel:
        // the broker ends the consumer when its queue is deleted
        return this.fail(new ApsError('ValidationError', 'The broker ended the reading: the queue was deleted while the step read from it'));
      default: {
        const at = this.expects.findIndex((x) => x.id === id);
        if (at >= 0) this.expects.splice(at, 1)[0]!.ok(r);
      }
    }
  }

  private complete(): void {
    const c = this.content!;
    this.content = undefined;
    c.msg.body = Buffer.concat(c.chunks);
    if (c.msg.kind === 'deliver') this.onDeliver?.(c.msg);
    else this.onReturn?.(c.msg);
  }

  /** Send a heartbeat twice in every interval the broker asked for, so it does not give the connection up. */
  heartbeats(seconds: number): void {
    if (!seconds) return;
    this.beat = setInterval(() => this.write(heartbeatFrame()), seconds * 500);
    (this.beat as { unref?: () => void }).unref?.();
  }

  /** Close the connection the way the protocol asks (Close, Close-Ok), waiting at most two seconds for the answer. */
  async close(): Promise<void> {
    if (!this.socketClosed && !this.socket.destroyed) {
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, 2000);
        this.onCloseOk = () => {
          clearTimeout(t);
          ok();
        };
        this.write(methodFrame(0, M.connectionClose, (w) => w.short(200).shortstr('bye').short(0).short(0)));
      });
      this.onCloseOk = undefined;
    }
    this.destroy();
  }

  /** Send what is still to be sent, then end the connection (for a broker that closed it itself). */
  finish(): void {
    clearInterval(this.beat);
    this.socket.end();
    const t = setTimeout(() => this.socket.destroy(), 1000);
    (t as { unref?: () => void }).unref?.();
  }

  destroy(): void {
    clearInterval(this.beat);
    this.socket.destroy();
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasVars = (v: unknown) => typeof v === 'string' && /\{\{/.test(v);
/** A url for a message: without everything up to its last @ (a password may hold / or @ itself). */
const withoutCredentials = (url: string) => url.replace(/\/\/.*@/, '//');

/** The keys of a map of the step, or a ConfigurationError that names the ones it does not have. */
function mapOf(v: unknown, key: string, allowed: string[], example: string, where: string): Record<string, unknown> {
  if (!isMap(v)) throw new ApsError('ConfigurationError', `${key}: is a map, e.g. ${example} ${where}`);
  const unknown = Object.keys(v).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `${key}: has ${allowed.join(', ')}, not ${unknown.join(', ')} ${where}`);
  return v;
}

const flag = (m: Record<string, unknown>, k: string) => (m[k] === true || m[k] === 'true' ? { [k]: true } : m[k] === false || m[k] === 'false' ? { [k]: false } : {});
const text = (m: Record<string, unknown>, k: string) => (m[k] !== undefined && m[k] !== null ? { [k]: String(m[k]) } : {});

/** Where the step connects and as whom, with its variables filled in. */
function connectionOf(
  test: AmqpTest,
  resolve: (text: string) => string,
): { host: string; port: number; tls: boolean; vhost: string; username: string; password: string; passwordGiven: boolean; shown: string } {
  const raw = resolve(test.url).trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApsError('ConfigurationError', `The url of "${test.name}" is not amqp://user:password@host:5672/vhost: ${withoutCredentials(raw).slice(0, 80)}`);
  }
  if (u.protocol !== 'amqp:' && u.protocol !== 'amqps:') throw new ApsError('ConfigurationError', `The url of "${test.name}" must begin with amqp:// or amqps://, not ${u.protocol}//`);
  const secure = u.protocol === 'amqps:';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new ApsError('ConfigurationError', `The url of "${test.name}" has no host: amqp://user:password@host:5672/vhost`);
  const port = u.port ? Number(u.port) : secure ? 5671 : 5672;
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const path = u.pathname.replace(/^\//, '');
  const vhost = test.vhost !== undefined ? resolve(test.vhost) : path ? decode(path) : '/';
  const username = test.username !== undefined ? resolve(test.username) : u.username ? decode(u.username) : 'guest';
  const password = test.password !== undefined ? resolve(test.password) : u.username || u.password ? decode(u.password) : 'guest';
  return {
    host,
    port,
    tls: secure,
    vhost,
    username,
    password,
    // (the password nobody wrote, guest, is no secret)
    passwordGiven: test.password !== undefined || !!(u.username || u.password),
    shown: `${secure ? 'amqps' : 'amqp'}://${host.includes(':') ? `[${host}]` : host}:${port}/${vhost === '/' ? '' : encodeURIComponent(vhost)}`,
  };
}

/** A message as the checks see it. */
function shown(m: Incoming): Record<string, unknown> {
  const body = m.body.toString('utf8');
  let json: unknown;
  if (/^\s*[[{"\d\-tfn]/.test(body) && body.length <= MAX_BODY_TEXT) {
    try {
      json = JSON.parse(body);
    } catch {
      /* not JSON: the text is the body */
    }
  }
  const p = m.properties;
  const { deliveryMode, headers, ...rest } = p;
  return {
    body: body.length > MAX_BODY_TEXT ? body.slice(0, MAX_BODY_TEXT) : body,
    ...(json !== undefined ? { json } : {}),
    bytes: m.body.length,
    exchange: m.exchange,
    routingKey: m.routingKey,
    redelivered: !!m.redelivered,
    properties: { ...rest, ...(deliveryMode !== undefined ? { persistent: deliveryMode === 2 } : {}), ...(headers ? { headers: tableToJson(headers) } : {}) },
  };
}

const HINTS: Record<number, string> = {
  403: 'Check what the user may do on this virtual host (configure, write, read).',
  404: 'Check the name, or make the queue or exchange first with declare:.',
  405: 'The queue is locked: another connection holds it exclusively.',
  406: 'It is there with other settings (durable, autoDelete, exclusive, type): declare it the same way, or leave declare: out.',
  530: 'Check the virtual host (the path of the url) and that the user may enter it.',
};

export const amqpSampler: SamplerFor<AmqpTest> = {
  type: 'amqp',
  aliases: ['rabbitmq'],
  summary: 'amqp (publish to, read from, declare or purge on RabbitMQ)',
  read(raw, where) {
    const url = raw.url ?? raw.address ?? raw.connection;
    if (typeof url !== 'string' || !url.trim()) throw new ApsError('ConfigurationError', `An amqp step needs url: amqp://user:password@host:5672/vhost (or amqps://) ${where}`);
    if (!hasVars(url) && !/^amqps?:\/\/[^/]/i.test(url.trim()))
      throw new ApsError('ConfigurationError', `url: is amqp://user:password@host:5672/vhost or amqps://…, not "${withoutCredentials(url).slice(0, 80)}" ${where}`);
    const ops = ['publish', 'get', 'consume', 'purge'].filter((k) => raw[k] !== undefined && raw[k] !== null);
    if (ops.length > 1) throw new ApsError('ConfigurationError', `An amqp step does one thing: publish, get or purge, not ${ops.join(' and ')} ${where}`);
    if (!ops.length && (raw.declare === undefined || raw.declare === null)) throw new ApsError('ConfigurationError', `An amqp step needs publish:, get:, purge: or declare: ${where}`);

    let declare: AmqpTest['declare'];
    if (raw.declare !== undefined && raw.declare !== null) {
      const d = mapOf(raw.declare, 'declare', ['queue', 'exchange', 'bind'], '{ queue: { name: orders, durable: true } }', where);
      declare = {};
      if (d.queue !== undefined && d.queue !== null) {
        const q =
          typeof d.queue === 'string'
            ? { name: d.queue }
            : mapOf(d.queue, 'declare.queue', ['name', 'durable', 'autoDelete', 'exclusive', 'passive', 'arguments'], '{ name: orders, durable: true }', where);
        if (q.arguments !== undefined && !isMap(q.arguments)) throw new ApsError('ConfigurationError', `declare.queue.arguments is a map, e.g. { x-message-ttl: 60000 } ${where}`);
        declare.queue = {
          ...text(q, 'name'),
          ...flag(q, 'durable'),
          ...flag(q, 'autoDelete'),
          ...flag(q, 'exclusive'),
          ...flag(q, 'passive'),
          ...(isMap(q.arguments) ? { arguments: q.arguments } : {}),
        };
      }
      if (d.exchange !== undefined && d.exchange !== null) {
        const e =
          typeof d.exchange === 'string'
            ? { name: d.exchange }
            : mapOf(d.exchange, 'declare.exchange', ['name', 'type', 'durable', 'autoDelete', 'passive'], '{ name: shop, type: topic, durable: true }', where);
        if (typeof e.name !== 'string' || !e.name) throw new ApsError('ConfigurationError', `declare.exchange needs name: ${where}`);
        if (e.type !== undefined && !hasVars(e.type) && !['direct', 'fanout', 'topic', 'headers'].includes(String(e.type)) && !/^x-/.test(String(e.type)))
          throw new ApsError('ConfigurationError', `declare.exchange.type is direct, fanout, topic or headers (or an x-… type of a plug-in), not "${String(e.type)}" ${where}`);
        declare.exchange = { name: e.name, ...text(e, 'type'), ...flag(e, 'durable'), ...flag(e, 'autoDelete'), ...flag(e, 'passive') };
      }
      if (d.bind !== undefined && d.bind !== null) {
        const b = mapOf(d.bind, 'declare.bind', ['queue', 'exchange', 'routingKey'], '{ queue: orders, exchange: shop, routingKey: "order.*" }', where);
        if (typeof b.exchange !== 'string' || !b.exchange) throw new ApsError('ConfigurationError', `declare.bind needs exchange: the exchange the queue is bound to ${where}`);
        if ((b.queue === undefined || b.queue === null || b.queue === '') && !declare.queue)
          throw new ApsError('ConfigurationError', `declare.bind needs queue: (or declare.queue beside it) ${where}`);
        declare.bind = { exchange: b.exchange, ...text(b, 'queue'), ...text(b, 'routingKey') };
      }
      if (!declare.queue && !declare.exchange && !declare.bind) throw new ApsError('ConfigurationError', `declare: has queue, exchange or bind ${where}`);
    }

    let publish: AmqpPublish | undefined;
    if (raw.publish !== undefined && raw.publish !== null) {
      const p = mapOf(raw.publish, 'publish', ['exchange', 'routingKey', 'body', 'properties', 'confirm', 'mandatory'], '{ routingKey: orders, body: hello }', where);
      let properties: AmqpPublish['properties'];
      if (p.properties !== undefined && p.properties !== null) {
        const allowed = ['contentType', 'contentEncoding', 'correlationId', 'replyTo', 'messageId', 'type', 'expiration', 'persistent', 'priority', 'appId', 'userId', 'timestamp', 'headers'];
        const pr = mapOf(p.properties, 'publish.properties', allowed, '{ contentType: application/json, persistent: true }', where);
        if (pr.headers !== undefined && pr.headers !== null && !isMap(pr.headers)) throw new ApsError('ConfigurationError', `publish.properties.headers is a map of names and values ${where}`);
        for (const k of ['priority', 'timestamp'])
          if (pr[k] !== undefined && !hasVars(pr[k]) && (!Number.isInteger(Number(pr[k])) || Number(pr[k]) < 0))
            throw new ApsError('ConfigurationError', `publish.properties.${k} is a whole number ${where}`);
        properties = pr as AmqpPublish['properties'];
      }
      publish = {
        ...text(p, 'exchange'),
        ...text(p, 'routingKey'),
        ...(p.body !== undefined && p.body !== null ? { body: p.body } : {}),
        ...(properties ? { properties } : {}),
        ...flag(p, 'confirm'),
        ...flag(p, 'mandatory'),
      };
    }

    let get: AmqpGet | undefined;
    const rawGet = raw.get ?? raw.consume;
    if (rawGet !== undefined && rawGet !== null) {
      const g = typeof rawGet === 'string' ? { queue: rawGet } : mapOf(rawGet, 'get', ['queue', 'messages', 'ack', 'forMs'], '{ queue: orders, messages: 1, forMs: 2000 }', where);
      if ((g.queue === undefined || g.queue === null || g.queue === '') && !declare?.queue) throw new ApsError('ConfigurationError', `get: needs queue: the queue to read from ${where}`);
      const messages = g.messages === undefined || g.messages === null ? undefined : Number(g.messages);
      if (messages !== undefined && (!Number.isInteger(messages) || messages < 1 || messages > MAX_MESSAGES))
        throw new ApsError('ConfigurationError', `get.messages is how many messages to wait for (1 to ${MAX_MESSAGES}) ${where}`);
      const forMs = g.forMs === undefined || g.forMs === null ? undefined : Number(g.forMs);
      if (forMs !== undefined && (!Number.isFinite(forMs) || forMs < 0 || forMs > 3_600_000))
        throw new ApsError('ConfigurationError', `get.forMs is how long to wait for the messages, in milliseconds ${where}`);
      get = { ...text(g, 'queue'), ...(messages ? { messages } : {}), ...flag(g, 'ack'), ...(forMs !== undefined ? { forMs } : {}) };
    }

    if (raw.purge !== undefined && raw.purge !== null && (typeof raw.purge !== 'string' || !raw.purge)) throw new ApsError('ConfigurationError', `purge: is the name of the queue to empty ${where}`);
    return {
      url: url.trim(),
      ...text(raw, 'username'),
      ...(raw.username === undefined && raw.user !== undefined && raw.user !== null ? { username: String(raw.user) } : {}),
      ...text(raw, 'password'),
      ...text(raw, 'vhost'),
      ...readStepTls(raw, where),
      ...(declare ? { declare } : {}),
      ...(publish ? { publish } : {}),
      ...(get ? { get } : {}),
      ...(typeof raw.purge === 'string' ? { purge: raw.purge } : {}),
    };
  },

  async run(test, scope, svc, span, signal) {
    const to = connectionOf(test, (t) => scope.resolve(t));
    // the password is masked wherever the broker or an error repeats it
    if (to.passwordGiven) svc.redactor.addSecret(to.password);
    await assertUrlAllowed(new URL(`http://${to.host.includes(':') ? `[${to.host}]` : to.host}:${to.port}`));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    const declare = test.declare ? scope.resolveDeep(test.declare) : undefined;
    const publish = test.publish ? scope.resolveDeep(test.publish) : undefined;
    const get = test.get ? scope.resolveDeep(test.get) : undefined;
    const purge = test.purge !== undefined ? scope.resolve(test.purge) : undefined;
    const operation = publish ? 'publish' : get ? 'get' : purge !== undefined ? 'purge' : 'declare';
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    if (get?.forMs !== undefined && Number(get.forMs) >= timeoutMs)
      throw new ApsError('ConfigurationError', `get.forMs of "${test.name}" is ${get.forMs} ms, but the step may take ${timeoutMs} ms at most: raise timeoutMs above forMs`);
    const s = span.child(`amqp ${operation}`, 'internal', { attributes: { broker: to.shown } });
    const t0 = performance.now();
    const from = currentSourceAddress(); // under load: this user's own address
    const socket: Socket = to.tls
      ? tlsConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}), servername: tlsServerName(to.host), ...tlsWith })
      : netConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}) });
    socket.setNoDelay(true);
    const client = new AmqpClient(socket, to.shown);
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
    let connectMs: number | undefined;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    try {
      // the handshake: protocol header, Start / Start-Ok (PLAIN), Tune / Tune-Ok, Open / Open-Ok, then a channel
      await client.until<void>((ok) => socket.once(to.tls ? 'secureConnect' : 'connect', () => ok()));
      connectMs = performance.now() - t0;
      const started = client.expect(M.connectionStart, 'Connection.Start');
      client.write(PROTOCOL_HEADER);
      const start = await started;
      start.octet();
      start.octet();
      const serverProps = start.table();
      const mechanisms = start.longstr().split(' ');
      if (typeof serverProps.product === 'string') server = `${serverProps.product}${typeof serverProps.version === 'string' ? ` ${serverProps.version}` : ''}`;
      if (!mechanisms.includes('PLAIN')) throw new ApsError('ConfigurationError', `${to.shown} does not take a user and password (PLAIN); it offers ${mechanisms.join(', ') || 'nothing'}`);
      const tuned = client.expect(M.connectionTune, 'Connection.Tune');
      const clientProps: AmqpTable = {
        product: 'TestPion',
        platform: 'Node.js',
        capabilities: { publisher_confirms: true, consumer_cancel_notify: true, 'basic.nack': true, authentication_failure_close: true },
      };
      client.write(methodFrame(0, M.connectionStartOk, (w) => w.table(clientProps).shortstr('PLAIN').longstr(`\0${to.username}\0${to.password}`).shortstr('en_US')));
      const tune = await tuned;
      const channelMax = tune.short();
      const serverFrameMax = tune.long();
      const heartbeat = tune.short();
      client.frameMax = serverFrameMax ? Math.min(serverFrameMax, MAX_FRAME) : MAX_FRAME;
      client.write(methodFrame(0, M.connectionTuneOk, (w) => w.short(channelMax).long(client.frameMax).short(heartbeat)));
      client.heartbeats(heartbeat);
      await client.rpc(0, M.connectionOpen, M.connectionOpenOk, 'Connection.Open-Ok', (w) => w.shortstr(to.vhost).shortstr('').bits(false));
      await client.rpc(1, M.channelOpen, M.channelOpenOk, 'Channel.Open-Ok', (w) => w.shortstr(''));

      let declaredQueue: string | undefined;
      if (declare?.exchange) {
        const e = declare.exchange;
        await client.rpc(1, M.exchangeDeclare, M.exchangeDeclareOk, 'Exchange.Declare-Ok', (w) =>
          w
            .short(0)
            .shortstr(e.name)
            .shortstr(e.type ?? 'direct')
            .bits(!!e.passive, !!e.durable, !!e.autoDelete, false, false)
            .table({}),
        );
      }
      if (declare?.queue) {
        const q = declare.queue;
        const r = await client.rpc(1, M.queueDeclare, M.queueDeclareOk, 'Queue.Declare-Ok', (w) =>
          w
            .short(0)
            .shortstr(q.name ?? '')
            .bits(!!q.passive, !!q.durable, !!q.exclusive, !!q.autoDelete, false)
            .table((q.arguments ?? {}) as AmqpTable),
        );
        declaredQueue = r.shortstr();
        body.queue = { name: declaredQueue, messageCount: r.long(), consumerCount: r.long() };
      }
      if (declare?.bind) {
        const b = declare.bind;
        await client.rpc(1, M.queueBind, M.queueBindOk, 'Queue.Bind-Ok', (w) =>
          w
            .short(0)
            .shortstr(b.queue || declaredQueue || '')
            .shortstr(b.exchange)
            .shortstr(b.routingKey ?? '')
            .bits(false)
            .table({}),
        );
      }

      if (publish) {
        const exchange = publish.exchange ?? '';
        const routingKey = publish.routingKey ?? '';
        const isText = typeof publish.body === 'string';
        const payload = Buffer.from(publish.body === undefined || publish.body === null ? '' : isText ? (publish.body as string) : JSON.stringify(publish.body), 'utf8');
        const p = publish.properties ?? {};
        const props: AmqpProperties = {
          contentType: p.contentType ?? (isText || publish.body === undefined ? undefined : 'application/json'),
          contentEncoding: p.contentEncoding,
          headers: p.headers as AmqpTable | undefined,
          deliveryMode: p.persistent === true ? 2 : p.persistent === false ? 1 : undefined,
          priority: p.priority === undefined ? undefined : Number(p.priority),
          correlationId: p.correlationId,
          replyTo: p.replyTo,
          expiration: p.expiration === undefined ? undefined : String(p.expiration),
          messageId: p.messageId,
          timestamp: p.timestamp === undefined ? undefined : Number(p.timestamp),
          type: p.type,
          userId: p.userId,
          appId: p.appId,
        };
        input = `${to.shown} · publish to ${exchange ? `exchange ${exchange}` : 'the default exchange'}${routingKey ? ` with ${routingKey}` : ''} · ${payload.length} bytes`;
        let returned: Incoming | undefined;
        client.onReturn = (m) => void (returned = m);
        if (publish.confirm) await client.rpc(1, M.confirmSelect, M.confirmSelectOk, 'Confirm.Select-Ok', (w) => w.bits(false));
        const send = () =>
          client.write(
            Buffer.concat([
              methodFrame(1, M.basicPublish, (w) => w.short(0).shortstr(exchange).shortstr(routingKey).bits(!!publish.mandatory, false)),
              contentHeaderFrame(1, payload.length, props),
              // the body in frames no longer than the size agreed with the broker
              ...bodyFrames(1, payload, client.frameMax),
            ]),
          );
        if (publish.confirm) {
          client.stage = "the broker's Basic.Ack";
          const acked = await client.until<boolean>((ok) => {
            client.onConfirm = ok;
            send();
          });
          body.confirmed = acked;
          if (!acked)
            checks.push({ type: 'amqp', name: 'message confirmed', passed: false, source: 'deterministic', message: 'The broker refused the message (Basic.Nack): it was not taken by its queues.' });
        } else send();
        body.published = true;
        // closing the channel is answered after everything before it: a message that was given back has come by then
        await client.rpc(1, M.channelClose, M.channelCloseOk, 'Channel.Close-Ok', (w) => w.short(200).shortstr('bye').short(0).short(0));
        const back = returned as Incoming | undefined;
        if (back) {
          body.returned = { code: back.replyCode, text: back.replyText };
          checks.push({
            type: 'amqp',
            name: 'message routed',
            passed: false,
            source: 'deterministic',
            message: `The broker gave the message back: ${back.replyCode} ${back.replyText}. No queue is bound to ${exchange ? `the exchange ${exchange}` : 'the default exchange'} for the routing key "${routingKey}".`,
          });
        }
      } else if (get) {
        const queue = get.queue || declaredQueue || '';
        const want = get.messages ?? 1;
        const ack = get.ack !== false;
        input = `${to.shown} · get ${want} message${want === 1 ? '' : 's'} from ${queue}${ack ? '' : ' (left in the queue)'}`;
        const messages: Incoming[] = [];
        let notify: (() => void) | undefined;
        client.onDeliver = (m) => {
          if (messages.length < want) messages.push(m);
          notify?.();
        };
        // the broker hands out no more than is asked for: the rest stays in the queue untouched
        await client.rpc(1, M.basicQos, M.basicQosOk, 'Basic.Qos-Ok', (w) => w.long(0).short(want).bits(false));
        const consumed = await client.rpc(1, M.basicConsume, M.basicConsumeOk, 'Basic.Consume-Ok', (w) => w.short(0).shortstr(queue).shortstr('').bits(false, false, false, false).table({}));
        const tag = consumed.shortstr();
        client.stage = `${want === 1 ? 'a message' : `${want} messages`} on ${queue}`;
        await client.until<void>((ok) => {
          notify = () => {
            if (messages.length >= want) ok();
          };
          notify();
          if (get.forMs !== undefined) waiting = setTimeout(() => ok(), get.forMs);
        });
        clearTimeout(waiting);
        notify = undefined;
        // the consumer ends first: an acknowledgement before it would let the broker send the next messages, which then
        // went back to the queue marked as delivered once
        await client.rpc(1, M.basicCancel, M.basicCancelOk, 'Basic.Cancel-Ok', (w) => w.shortstr(tag).bits(false));
        if (ack && messages.length) client.write(methodFrame(1, M.basicAck, (w) => w.longlong(messages[messages.length - 1]!.deliveryTag ?? 0).bits(true)));
        // (messages that were not acknowledged go back to the queue when the channel closes)
        await client.rpc(1, M.channelClose, M.channelCloseOk, 'Channel.Close-Ok', (w) => w.short(200).shortstr('bye').short(0).short(0));
        body.messages = messages.map(shown);
      } else {
        if (purge !== undefined) {
          input = `${to.shown} · purge ${purge}`;
          const r = await client.rpc(1, M.queuePurge, M.queuePurgeOk, 'Queue.Purge-Ok', (w) => w.short(0).shortstr(purge).bits(false));
          body.purged = r.long();
        } else
          input = `${to.shown} · declare ${[declare?.exchange ? `exchange ${declare.exchange.name}` : '', declare?.queue ? `queue ${declaredQueue}` : '', declare?.bind ? 'binding' : ''].filter(Boolean).join(', ')}`;
        await client.rpc(1, M.channelClose, M.channelCloseOk, 'Channel.Close-Ok', (w) => w.short(200).shortstr('bye').short(0).short(0));
      }
      await client.close();
    } catch (e) {
      clearTimeout(waiting);
      if (!(e instanceof BrokerClosed)) {
        client.destroy();
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        // (an error text of the system or the broker may repeat what was sent)
        const err =
          e instanceof ApsError
            ? new ApsError(e.kind, svc.redactor.redactString(e.message), { why: e.why, suggestions: e.suggestions })
            : new ApsError('NetworkError', svc.redactor.redactString(`${to.shown}: ${(e as Error).message}`));
        s.fail(err);
        throw err;
      }
      // the broker said no: the connection is closed the proper way, and the step fails with the broker's words
      if (e.scope === 'channel') await client.close();
      else client.finish();
      const said = svc.redactor.redactString(e.text);
      for (const k of Object.keys(body)) delete body[k];
      body.error = { code: e.code, text: said, scope: e.scope, classId: e.classId, methodId: e.methodId };
      checks.length = 0;
      checks.push({
        type: 'amqp',
        name: 'broker answer',
        passed: false,
        source: 'deterministic',
        message: `The broker closed the ${e.scope}: ${e.code} ${said}${HINTS[e.code] ? ` ${HINTS[e.code]}` : ''}`,
      });
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const out = JSON.stringify(body);
      s.setAttributes({ replyCode: e.code, durationMs: ms });
      s.end({ status: 'error', output: out });
      return {
        ctx: { status: e.code, body, text: out, latencyMs: ms },
        input,
        output: out,
        metadata: { broker: to.shown, vhost: to.vhost, operation, replyCode: e.code, ...(server ? { server } : {}) },
        checks,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const out = JSON.stringify(body);
    const count = Array.isArray(body.messages) ? body.messages.length : undefined;
    s.setAttributes({ durationMs: ms, ...(count !== undefined ? { messages: count } : {}) });
    s.end({ status: checks.length ? 'error' : 'ok', output: svc.redactor.redactString(out.slice(0, 16_000)) });
    return {
      ctx: { status: 200, body, text: out, latencyMs: ms },
      input,
      output: svc.redactor.redactString(out.slice(0, 20_000)),
      metadata: {
        broker: to.shown,
        vhost: to.vhost,
        operation,
        frameMax: client.frameMax,
        ...(server ? { server } : {}),
        ...(count !== undefined ? { messages: count } : {}),
        ...(connectMs !== undefined ? { connectMs: Math.round(connectMs * 100) / 100 } : {}),
      },
      ...(checks.length ? { checks } : {}),
    };
  },

  production: (test) => ({
    action: `AMQP ${test.publish ? 'message published' : test.get ? `messages read${test.get.ack === false ? '' : ' and taken off the queue'}` : test.purge !== undefined ? 'queue emptied' : 'declaration'} by "${test.name}"`,
    // (a declaration makes a queue, an exchange or a binding, unless it only asks: passive)
    changesData:
      !!test.publish ||
      test.purge !== undefined ||
      (!!test.get && test.get.ack !== false) ||
      (!!test.declare && ((!!test.declare.queue && !test.declare.queue.passive) || (!!test.declare.exchange && !test.declare.exchange.passive) || !!test.declare.bind)),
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
