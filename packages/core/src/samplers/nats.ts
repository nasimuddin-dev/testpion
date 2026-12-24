/**
 * The NATS step: publish a message, ask a service and wait for its one reply, or listen on a subject. The client is
 * written here over a socket (core NATS; JetStream in nats-jetstream.ts): no driver is needed.
 *
 *   - name: Ask for the price
 *     type: nats
 *     url: "nats://{{NATS_USER}}:{{NATS_PASSWORD}}@{{natsHost}}:4222"   # tls://… for TLS; nats://token@host; or username, password, token
 *     request: { subject: prices.get, data: { sku: "{{sku}}" }, headers: { Trace-Id: "{{traceId}}" } }
 *     assertions: [{ type: equals, path: $.reply.json.currency, expected: EUR }]
 *
 *   - { name: Say it shipped, type: nats, url: "{{NATS_URL}}", publish: { subject: orders.shipped, data: "{{orderId}}" } }
 *   - { name: Hear two events, type: nats, url: "{{NATS_URL}}", subscribe: { subject: "orders.>", queue: testers, messages: 2 } }
 *
 * The body the checks see: `{ published: true }` after a publish; `{ reply: { subject, data, json?, headers? } }` after
 * a request; `{ messages: [{ subject, data, json?, headers?, replyTo? }] }` after a subscription. `data` is the text of
 * the message (bytes that are not text: base64, with `binary: true`) and `json` is the data read as JSON when it is
 * JSON. `data:` in the step is a text, or a map or list that is sent as JSON. A request nobody answers ("no
 * responders") is status 503 and a failed check. A subscription ends when its `messages` came (default 1), or after
 * `forMs` with what came by then (`forMs` is shorter than the step's time limit). Every step opens a connection of its
 * own.
 */
import { randomBytes } from 'node:crypto';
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
import { tlsServerName } from './tcp.js';
import { consumeStream, jsMetadata, JsRefused, readConsume, readPubAck, type NatsConsume } from './nats-jetstream.js';

interface NatsOut {
  subject: string;
  /** A text, or a map or list (sent as JSON). */
  data?: unknown;
  headers?: Record<string, string>;
}

export type NatsTest = Omit<TestBase, 'type'> & {
  type: 'nats';
  /** nats://[user:password@ | token@]host:4222, tls://… or host:port. */
  url: string;
  username?: string;
  password?: string;
  token?: string;
  tls?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  /** `jetstream`: a stream must store the message and say so. */
  publish?: NatsOut & { jetstream?: boolean };
  request?: NatsOut;
  subscribe?: { subject: string; queue?: string; messages?: number; forMs?: number };
  /** Messages of a JetStream stream. */
  consume?: NatsConsume;
};

/** What a NATS server sends. */
export type NatsEvent =
  | { op: 'info'; info: Record<string, unknown> }
  | { op: 'msg'; subject: string; sid: string; replyTo?: string; data: Buffer; headers?: Record<string, string>; status?: number; description?: string }
  | { op: 'ping' }
  | { op: 'pong' }
  | { op: 'ok' }
  | { op: 'err'; text: string };

const MAX_LINE = 64 * 1024;
const MAX_MESSAGE = 64 * 1024 * 1024;
const MAX_MESSAGES = 1000;

/** The header block of a message: `NATS/1.0[ status[ description]]`, then `Name: value` lines. A name sent twice has its values joined with ", ". */
export function parseNatsHeaders(block: Buffer): { headers: Record<string, string>; status?: number; description?: string } {
  const lines = block.toString('utf8').split('\r\n');
  const first = /^NATS\/\d+\.\d+(?:\s+(\d{3}))?(?:\s+(.*))?$/.exec(lines[0] ?? '');
  // (no prototype while it is filled: a header named constructor or __proto__ is a header like any other)
  const own: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    own[key] = key in own ? `${own[key]}, ${value}` : value;
  }
  const headers: Record<string, string> = { ...own };
  return { headers, ...(first?.[1] ? { status: Number(first[1]) } : {}), ...(first?.[2]?.trim() ? { description: first[2].trim() } : {}) };
}

/** One thing the server sent, from the start of `buf`, and where the next starts; `undefined` when it is not all there yet. */
export function parseNats(buf: Buffer): { event: NatsEvent; next: number } | undefined {
  const eol = buf.indexOf('\r\n');
  if (eol < 0) {
    if (buf.length > MAX_LINE) throw new ApsError('ValidationError', 'The server did not answer in the NATS protocol (a line that never ends)');
    return undefined;
  }
  const line = buf.toString('utf8', 0, eol);
  const op = (/^\S+/.exec(line)?.[0] ?? '').toUpperCase();
  const rest = line.slice(op.length).trim();
  const after = eol + 2;
  const not = () => new ApsError('ValidationError', `The server did not answer in the NATS protocol (it sent ${JSON.stringify(line.slice(0, 60))})`);
  switch (op) {
    case 'INFO':
      try {
        return { event: { op: 'info', info: JSON.parse(rest) as Record<string, unknown> }, next: after };
      } catch {
        throw not();
      }
    case 'PING':
      return { event: { op: 'ping' }, next: after };
    case 'PONG':
      return { event: { op: 'pong' }, next: after };
    case '+OK':
      return { event: { op: 'ok' }, next: after };
    case '-ERR':
      return { event: { op: 'err', text: rest.replace(/^'(.*)'$/, '$1') }, next: after };
    case 'MSG':
    case 'HMSG': {
      // MSG subject sid [reply-to] bytes · HMSG subject sid [reply-to] header-bytes total-bytes
      const p = rest.split(/\s+/);
      const sizes = op === 'MSG' ? 1 : 2;
      if (p.length !== 2 + sizes && p.length !== 3 + sizes) throw not();
      const total = Number(p[p.length - 1]);
      const head = op === 'MSG' ? 0 : Number(p[p.length - 2]);
      if (!Number.isInteger(total) || !Number.isInteger(head) || total < 0 || head < 0 || head > total || total > MAX_MESSAGE) throw not();
      if (buf.length < after + total + 2) return undefined;
      const replyTo = p.length === 3 + sizes ? p[2] : undefined;
      const h = head ? parseNatsHeaders(buf.subarray(after, after + head)) : undefined;
      return { event: { op: 'msg', subject: p[0]!, sid: p[1]!, ...(replyTo ? { replyTo } : {}), data: buf.subarray(after + head, after + total), ...(h ?? {}) }, next: after + total + 2 };
    }
    default:
      throw not();
  }
}

/** `nats://[user:password@ | token@]host[:port]`, `tls://…`, or `host[:port]`. */
export function parseNatsUrl(text: string): { host: string; port: number; tls: boolean; username?: string; password?: string; token?: string } | undefined {
  const t = text.trim();
  if (!t || /\s/.test(t)) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(t);
  if (scheme && !/^(nats|tls|nats\+tls)$/i.test(scheme[1]!)) return undefined;
  try {
    const u = new URL(scheme ? t : `nats://${t}`);
    const host = decodeURIComponent(u.hostname.replace(/^\[|\]$/g, ''));
    if (/[{}\s/@%]/.test(host)) return undefined;
    if (!host || (u.pathname && u.pathname !== '/') || u.search || u.hash) return undefined;
    const username = decodeURIComponent(u.username);
    const password = decodeURIComponent(u.password);
    // (a name without a password before the @ is a token)
    return { host, port: u.port ? Number(u.port) : 4222, tls: !!scheme && !/^nats$/i.test(scheme[1]!), ...(username && password ? { username, password } : username ? { token: username } : {}) };
  } catch {
    return undefined;
  }
}

/** A subject (or a queue name) the protocol can carry: no spaces, no empty part. */
const subjectOk = (s: string) => !!s && !/[\s\0]/.test(s) && !s.startsWith('.') && !s.endsWith('.') && !s.includes('..');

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

type Got = NatsEvent | { op: 'secure' } | { op: 'time-up' };

const has = (v: unknown) => v !== undefined && v !== null;
const hostUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

/** A message as the body shows it. */
function shownMessage(m: Extract<NatsEvent, { op: 'msg' }>): Record<string, unknown> {
  const text = m.data.toString('utf8');
  const isText = Buffer.from(text, 'utf8').equals(m.data);
  let json: unknown;
  if (isText && /^\s*[[{"\-0-9tfn]/.test(text)) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return {
    subject: m.subject,
    data: isText ? text : m.data.toString('base64'),
    ...(isText ? {} : { binary: true }),
    ...(json !== undefined ? { json } : {}),
    ...(m.headers && Object.keys(m.headers).length ? { headers: m.headers } : {}),
    ...(m.status ? { status: m.status } : {}),
    ...(m.description ? { description: m.description } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
  };
}

function connectionOf(test: NatsTest, resolve: (text: string) => string) {
  const a = parseNatsUrl(resolve(test.url));
  // (the text may hold a password: the message names the step, not the text)
  if (!a) throw new ApsError('ConfigurationError', `The url of "${test.name}" is not nats://host:4222 (or tls://, or host:port) once its variables are filled in`);
  const token = test.token !== undefined ? resolve(test.token) : a.token;
  const username = test.username !== undefined ? resolve(test.username) : a.username;
  const password = test.password !== undefined ? resolve(test.password) : a.password;
  return { host: a.host, port: a.port, tls: a.tls || !!test.tls, username: username || undefined, password: password || undefined, token: username ? undefined : token || undefined };
}

async function run(test: NatsTest, scope: VariableScope, svc: ExecServices, span: SpanHandle, signal: AbortSignal): Promise<SamplerResult> {
  const to = connectionOf(test, (t) => scope.resolve(t));
  svc.redactor.addSecret(to.password);
  svc.redactor.addSecret(to.token);
  const safe = (text: string) => svc.redactor.redactString(text);
  await assertUrlAllowed(new URL(hostUrl(to.host, to.port)));
  const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
  const name = `${to.tls ? 'tls' : 'nats'}://${to.host.includes(':') ? `[${to.host}]` : to.host}:${to.port}`;
  const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;

  // what is sent, with the variables filled in
  const out = test.publish ?? test.request;
  const sub = test.subscribe;
  const consume = test.consume ? (scope.resolveDeep(test.consume) as NatsConsume) : undefined;
  const kind = test.publish ? 'publish' : test.request ? 'request' : consume ? 'consume' : 'subscribe';
  const subject = consume ? (consume.subject ?? consume.stream!) : scope.resolve((out ?? sub)!.subject);
  if (!subjectOk(subject))
    throw new ApsError(
      'ConfigurationError',
      `The subject of "${test.name}" is not a NATS subject once its variables are filled in (no spaces, no empty part): ${JSON.stringify(subject.slice(0, 80))}`,
    );
  const queue = sub?.queue !== undefined ? scope.resolve(sub.queue) : undefined;
  if (queue !== undefined && !subjectOk(queue)) throw new ApsError('ConfigurationError', `The queue of "${test.name}" is not a name NATS takes once its variables are filled in (no spaces)`);
  const data = out
    ? typeof out.data === 'string'
      ? Buffer.from(scope.resolve(out.data), 'utf8')
      : has(out.data)
        ? Buffer.from(JSON.stringify(scope.resolveDeep(out.data)), 'utf8')
        : Buffer.alloc(0)
    : Buffer.alloc(0);
  let headerBlock: Buffer | undefined;
  if (out?.headers && Object.keys(out.headers).length) {
    let block = 'NATS/1.0\r\n';
    for (const [k, v] of Object.entries(out.headers)) {
      const key = scope.resolve(k);
      const value = scope.resolve(v);
      // (a line break would start a header, or a command, of its own)
      if (!key.trim() || /[\r\n:]/.test(key) || /[\r\n]/.test(value))
        throw new ApsError('ConfigurationError', `The header "${k}" of "${test.name}" has a line break (or a colon in its name) once its variables are filled in`);
      block += `${key}: ${value}\r\n`;
    }
    headerBlock = Buffer.from(`${block}\r\n`, 'utf8');
  }
  const want = sub ? (sub.messages ?? (sub.forMs ? MAX_MESSAGES : 1)) : 0;
  const forMs = (sub ?? consume)?.forMs;
  if (forMs !== undefined && forMs >= timeoutMs)
    throw new ApsError('ConfigurationError', `${kind}.forMs of "${test.name}" is ${forMs} ms, but the step may take ${timeoutMs} ms at most: raise timeoutMs above forMs`);

  const s = span.child(`nats ${kind} ${subject}`.slice(0, 120), 'internal', { attributes: { address: name, subject } });
  if (signal.aborted) {
    const e = new ApsError('CancelledError', 'Cancelled');
    s.fail(e);
    throw e;
  }
  const t0 = performance.now();
  const inbox = new Inbox<Got>();
  let waitingFor = 'connect and say who it is (INFO)';
  let pending: Buffer = Buffer.alloc(0);
  const from = currentSourceAddress(); // under load: this user's own address
  let socket: Socket = netConnect({ host: to.host, port: to.port, lookup: policyLookup, ...(from ? { localAddress: from } : {}) });
  socket.setNoDelay(true);
  const onData = (d: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, d]) : d;
    try {
      for (;;) {
        const r = parseNats(pending);
        if (!r) break;
        pending = pending.subarray(r.next);
        const e = r.event;
        if (e.op === 'ping') socket.write('PONG\r\n');
        else if (e.op === 'err') inbox.fail(new ApsError('NetworkError', `${name} answered an error: ${safe(e.text)}`));
        else if (e.op !== 'ok') inbox.push(e);
      }
    } catch (e) {
      inbox.fail(e as Error);
    }
  };
  const listen = (sock: Socket) => {
    sock.on('data', onData);
    sock.on('error', (e) => inbox.fail(new ApsError('NetworkError', `${name}: ${safe(e.message)}`)));
    sock.once('close', () => inbox.fail(new ApsError('NetworkError', `${name} closed the connection before it could ${waitingFor}`)));
  };
  listen(socket);
  const timer = setTimeout(() => inbox.fail(new ApsError('TimeoutError', `${name} did not ${waitingFor} within ${timeoutMs} ms`)), timeoutMs);
  const onAbort = () => inbox.fail(new ApsError('CancelledError', 'Cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  let forTimer: ReturnType<typeof setTimeout> | undefined;
  /** The next thing of this kind (a message that came early is not lost: only one kind is waited for at a time). */
  const next = async <K extends Got['op']>(op: K): Promise<Extract<Got, { op: K }>> => {
    for (;;) {
      const e = await inbox.next();
      if (e.op === op) return e as Extract<Got, { op: K }>;
    }
  };

  try {
    const { info } = await next('info');
    const connectMs = performance.now() - t0;
    const secure = to.tls || info.tls_required === true;
    if (secure) {
      // the server speaks first in the clear; TLS starts after its INFO, on the same connection
      waitingFor = 'finish the TLS handshake';
      const plainSocket = socket;
      plainSocket.removeAllListeners('data');
      plainSocket.removeAllListeners('close');
      pending = Buffer.alloc(0);
      // (host: what the certificate is checked against; a connection handed to node:tls has no name of its own, and the check would be against "localhost")
      socket = tlsConnect({ socket: plainSocket, host: to.host, servername: tlsServerName(to.host), ...tlsWith });
      socket.once('secureConnect', () => inbox.push({ op: 'secure' }));
      listen(socket);
      await next('secure');
    }
    const serverHeaders = info.headers === true;
    if (headerBlock && !serverHeaders)
      throw new ApsError('ConfigurationError', `${name} does not take message headers (its INFO says so): take headers: out of "${test.name}", or turn headers on at the server`);
    const maxPayload = typeof info.max_payload === 'number' ? info.max_payload : undefined;
    if (maxPayload !== undefined && data.length + (headerBlock?.length ?? 0) > maxPayload)
      throw new ApsError('ConfigurationError', `The message of "${test.name}" is ${data.length + (headerBlock?.length ?? 0)} bytes; ${name} takes ${maxPayload} at most`);

    waitingFor = 'answer the sign-in (CONNECT)';
    const hello = {
      verbose: false,
      pedantic: false,
      tls_required: secure,
      name: 'testpion',
      lang: 'node',
      version: '1.0.0',
      protocol: 1,
      headers: serverHeaders,
      no_responders: serverHeaders,
      ...(to.username ? { user: to.username, pass: to.password ?? '' } : to.token ? { auth_token: to.token } : {}),
    };
    socket.write(`CONNECT ${JSON.stringify(hello)}\r\nPING\r\n`);
    await next('pong');

    const pub = (replyTo?: string) =>
      Buffer.concat([
        Buffer.from(
          headerBlock
            ? `HPUB ${subject}${replyTo ? ` ${replyTo}` : ''} ${headerBlock.length} ${headerBlock.length + data.length}\r\n`
            : `PUB ${subject}${replyTo ? ` ${replyTo}` : ''} ${data.length}\r\n`,
          'utf8',
        ),
        headerBlock ?? Buffer.alloc(0),
        data,
        Buffer.from('\r\n'),
      ]);
    const checks: CheckResult[] = [];
    let body: Record<string, unknown>;
    let status = 200;
    // a request whose reply decides: an inbox of this step alone, for as many replies as come
    const inboxOf = () => {
      const name = `_INBOX.${randomBytes(12).toString('hex')}`;
      socket.write(`SUB ${name}.* 1\r\n`);
      return name;
    };
    /** JetStream's refusal is a failed check with its words, not a broken step. */
    const refused = (e: unknown) => {
      if (!(e instanceof JsRefused)) throw e;
      status = e.status;
      checks.push({ type: 'nats', name: 'nats jetstream', passed: false, source: 'deterministic', message: safe(e.message) });
      return { status: e.status, error: safe(e.message) };
    };
    if (kind === 'publish' && test.publish!.jetstream) {
      const inboxName = inboxOf();
      waitingFor = `confirm that a stream stored the message on ${subject}`;
      socket.write(pub(`${inboxName}.1`));
      const m = await next('msg');
      try {
        body = { published: true, ...readPubAck(m, subject) };
      } catch (e) {
        body = refused(e);
      }
    } else if (consume) {
      const inboxName = inboxOf();
      if (consume.forMs) forTimer = setTimeout(() => inbox.push({ op: 'time-up' }), consume.forMs);
      try {
        const r = await consumeStream(
          {
            inbox: inboxName,
            waiting: (what) => (waitingFor = what),
            send: (to, payload, replyTo) => socket.write(Buffer.concat([Buffer.from(`PUB ${to}${replyTo ? ` ${replyTo}` : ''} ${payload.length}\r\n`), payload, Buffer.from('\r\n')])),
            next: async () => {
              for (;;) {
                const e = await inbox.next();
                if (e.op === 'time-up') return undefined;
                if (e.op === 'msg') return e;
              }
            },
          },
          consume,
          t0 + (consume.forMs ?? timeoutMs),
        );
        const messages = r.messages.map((m) => ({ ...shownMessage({ op: 'msg', sid: '1', ...m, replyTo: undefined }), ...jsMetadata(m.replyTo) }));
        body = { stream: r.stream, ...(r.consumer ? { consumer: r.consumer } : {}), messages };
        if (consume.messages !== undefined && messages.length < consume.messages)
          checks.push({ type: 'nats', name: 'nats messages', passed: false, source: 'deterministic', message: `${messages.length} of ${consume.messages} messages came from the stream ${r.stream} within ${consume.forMs} ms` });
      } catch (e) {
        body = refused(e);
      }
      // (what was acknowledged and the consumer that was removed are read by the server before the connection ends)
      clearTimeout(forTimer);
      waitingFor = 'take the acknowledgements';
      socket.write('PING\r\n');
      await next('pong');
    } else if (kind === 'publish') {
      // the PING after it is answered once the server has read the message: an error it has comes before the PONG
      waitingFor = 'take the message';
      socket.write(Buffer.concat([pub(), Buffer.from('PING\r\n')]));
      await next('pong');
      body = { published: true };
    } else if (kind === 'request') {
      // an inbox of this request alone, closed by the server after its one message
      const inboxSubject = `_INBOX.${randomBytes(12).toString('hex')}`;
      waitingFor = `send a reply to the request on ${subject}`;
      socket.write(Buffer.concat([Buffer.from(`SUB ${inboxSubject} 1\r\nUNSUB 1 1\r\n`), pub(inboxSubject)]));
      const m = await next('msg');
      if (m.status === 503 && !m.data.length) {
        status = 503;
        body = { status: 503, error: 'no responders' };
        checks.push({
          type: 'nats',
          name: 'nats reply',
          passed: false,
          source: 'deterministic',
          message: `Nobody answers on "${subject}" (the server said 503, no responders): start the service that subscribes to it, or check the subject`,
        });
      } else body = { reply: shownMessage({ ...m, replyTo: undefined }) };
    } else {
      const messages: Array<Record<string, unknown>> = [];
      waitingFor = 'take the subscription';
      socket.write(`SUB ${subject}${queue ? ` ${queue}` : ''} 1\r\nPING\r\n`);
      if (sub!.forMs) forTimer = setTimeout(() => inbox.push({ op: 'time-up' }), sub!.forMs);
      waitingFor = `send ${want === 1 ? 'a message' : `${want} messages`} on ${subject}`;
      while (messages.length < want) {
        const e = await inbox.next();
        if (e.op === 'time-up') break;
        if (e.op === 'msg') messages.push(shownMessage(e));
      }
      body = { messages };
      if (sub!.messages !== undefined && messages.length < sub!.messages)
        checks.push({
          type: 'nats',
          name: 'nats messages',
          passed: false,
          source: 'deterministic',
          message: `${messages.length} of ${sub!.messages} messages came on "${subject}" within ${sub!.forMs} ms`,
        });
    }
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const text = JSON.stringify(body);
    const count = kind === 'subscribe' || kind === 'consume' ? { messages: ((body.messages as unknown[] | undefined) ?? []).length } : { bytesSent: data.length };
    s.setAttributes({ durationMs: ms, ...count });
    s.end({ status: checks.length ? 'error' : 'ok', output: safe(text.slice(0, 16_000)) });
    return {
      ctx: { status, body, text, latencyMs: ms },
      input: safe(`${name} · ${kind} ${subject}${queue ? ` (queue ${queue})` : ''}${out ? ` · ${data.length} bytes` : ''}`.slice(0, 400)),
      output: safe(text.slice(0, 20_000)),
      metadata: {
        address: name,
        subject,
        operation: kind,
        ...count,
        connectMs: Math.round(connectMs * 100) / 100,
        ...(secure ? { tls: true } : {}),
        ...(typeof info.server_name === 'string' ? { server: safe(info.server_name).slice(0, 100) } : {}),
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

interface NatsSampler extends Omit<Sampler, 'run' | 'production' | 'targets'> {
  run(test: NatsTest, scope: VariableScope, svc: ExecServices, span: SpanHandle, signal: AbortSignal): Promise<SamplerResult>;
  production(test: NatsTest, scope: VariableScope): { action: string; changesData: boolean };
  targets(test: NatsTest, resolve: (text: string) => string): string[];
}

const sampler: NatsSampler = {
  type: 'nats',
  summary: 'nats (publish, request or subscribe on a NATS server; JetStream: a confirmed publish, consume)',
  read(raw, where) {
    const url = raw.url ?? raw.address ?? raw.server;
    if (typeof url !== 'string' || !url.trim()) throw new ApsError('ConfigurationError', `A nats step needs url: nats://host:4222 (tls:// for TLS) ${where}`);
    // (the url may hold a password: the message does not repeat it)
    if (!/\{\{/.test(url) && !parseNatsUrl(url))
      throw new ApsError('ConfigurationError', `url: of a nats step is nats://[user:password@]host:4222, nats://token@host:4222, tls://… or host:port ${where}`);
    const given = ['publish', 'request', 'subscribe', 'consume'].filter((k) => has(raw[k]));
    if (given.length !== 1) throw new ApsError('ConfigurationError', `A nats step does one thing: publish, request, subscribe or consume${given.length ? `, not ${given.join(' and ')}` : ''} ${where}`);
    const result: Record<string, unknown> = { url: url.trim() };
    const username = raw.username ?? raw.user;
    if (has(username)) result.username = String(username);
    if (has(raw.password)) result.password = String(raw.password);
    if (has(raw.token)) result.token = String(raw.token);
    if (has(username) && has(raw.token)) throw new ApsError('ConfigurationError', `A nats step signs in with username and password, or with token, not both ${where}`);
    if (raw.tls === true || raw.tls === 'true') result.tls = true;
    Object.assign(result, readStepTls(raw, where));
    const subjectOf = (o: Record<string, unknown>, key: string) => {
      if (typeof o.subject !== 'string' || !o.subject.trim()) throw new ApsError('ConfigurationError', `${key}: needs subject: the subject of the message ${where}`);
      if (!/\{\{/.test(o.subject) && !subjectOk(o.subject))
        throw new ApsError('ConfigurationError', `${key}.subject is a NATS subject (orders.new; no spaces, no empty part), not "${o.subject.slice(0, 60)}" ${where}`);
      return o.subject;
    };
    for (const key of ['publish', 'request'] as const) {
      if (!has(raw[key])) continue;
      const o = raw[key] as Record<string, unknown>;
      if (typeof o !== 'object' || Array.isArray(o)) throw new ApsError('ConfigurationError', `${key}: is { subject, data, headers } ${where}`);
      const unknown = Object.keys(o).filter((k) => !['subject', 'data', 'payload', 'headers', ...(key === 'publish' ? ['jetstream'] : [])].includes(k));
      if (unknown.length) throw new ApsError('ConfigurationError', `${key}: has subject, data${key === 'publish' ? ', headers and jetstream' : ' and headers'}, not ${unknown.join(', ')} ${where}`);
      const subject = subjectOf(o, key);
      if (key === 'publish' && /[*>]/.test(subject)) throw new ApsError('ConfigurationError', `publish.subject names one subject: * and > are for subscribe ${where}`);
      const data = o.data ?? o.payload;
      let headers: Record<string, string> | undefined;
      if (has(o.headers)) {
        if (typeof o.headers !== 'object' || Array.isArray(o.headers)) throw new ApsError('ConfigurationError', `${key}.headers is a map of names and values ${where}`);
        headers = {};
        for (const [k, v] of Object.entries(o.headers as Record<string, unknown>)) {
          if (!k.trim() || /[\r\n:]/.test(k) || !has(v) || /[\r\n]/.test(String(v)))
            throw new ApsError('ConfigurationError', `${key}.headers: the header "${k.slice(0, 40)}" needs a name without a colon and a value on one line ${where}`);
          headers[k] = String(v);
        }
      }
      result[key] = { subject, ...(has(data) ? { data: typeof data === 'object' ? data : String(data) } : {}), ...(headers && Object.keys(headers).length ? { headers } : {}), ...(key === 'publish' && (o.jetstream === true || o.jetstream === 'true') ? { jetstream: true } : {}) };
    }
    if (has(raw.consume)) result.consume = readConsume(raw.consume, where, { messages: MAX_MESSAGES });
    if (has(raw.subscribe)) {
      // (a text alone is the subject)
      const o = (typeof raw.subscribe === 'string' ? { subject: raw.subscribe } : raw.subscribe) as Record<string, unknown>;
      if (typeof o !== 'object' || Array.isArray(o)) throw new ApsError('ConfigurationError', `subscribe: is { subject, queue, messages, forMs } ${where}`);
      const unknown = Object.keys(o).filter((k) => !['subject', 'queue', 'messages', 'forMs'].includes(k));
      if (unknown.length) throw new ApsError('ConfigurationError', `subscribe: has subject, queue, messages and forMs, not ${unknown.join(', ')} ${where}`);
      const subject = subjectOf(o, 'subscribe');
      if (has(o.queue) && !/\{\{/.test(String(o.queue)) && !subjectOk(String(o.queue))) throw new ApsError('ConfigurationError', `subscribe.queue is the name of a queue group (no spaces) ${where}`);
      const messages = has(o.messages) ? Number(o.messages) : undefined;
      if (messages !== undefined && (!Number.isInteger(messages) || messages < 1 || messages > MAX_MESSAGES))
        throw new ApsError('ConfigurationError', `subscribe.messages is how many messages to wait for (1 to ${MAX_MESSAGES}) ${where}`);
      const forMs = has(o.forMs) ? Number(o.forMs) : undefined;
      if (forMs !== undefined && (!Number.isFinite(forMs) || forMs < 1 || forMs > 3_600_000))
        throw new ApsError('ConfigurationError', `subscribe.forMs is how long to listen, in milliseconds (1 to 3600000) ${where}`);
      result.subscribe = { subject, ...(has(o.queue) ? { queue: String(o.queue) } : {}), ...(messages ? { messages } : {}), ...(forMs ? { forMs } : {}) };
    }
    return result;
  },
  run,
  production: (test) =>
    test.consume
      ? // (a consumer of theirs moves on when its messages are acknowledged; the step's own takes nothing from anyone)
        { action: `NATS messages read by "${test.name}"${test.consume.consumer ? ` as the consumer ${test.consume.consumer}` : ''}`, changesData: !!test.consume.consumer }
      : test.subscribe
      ? // (in a queue group a message goes to one member: the step takes it from the others)
        { action: `NATS subscription "${test.name}"${test.subscribe.queue ? ` in the queue group ${test.subscribe.queue}` : ''}`, changesData: !!test.subscribe.queue }
      : { action: `NATS message ${test.request ? 'requested' : 'published'} by "${test.name}"`, changesData: true },
  targets(test, resolve) {
    const a = parseNatsUrl(resolve(test.url));
    return a ? [hostUrl(a.host, a.port)] : [];
  },
};

/** (`nats` is not one of the step types of model/types.ts yet: the sampler is typed on its own step and handed over as a Sampler.) */
export const natsSampler = sampler as unknown as Sampler;
