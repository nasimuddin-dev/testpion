import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices, waitFor } from '../helpers.js';
import { setDnsResolverForTests } from '../../packages/core/src/net/policy.js';
import { Tracer } from '../../packages/core/src/index.js';
import { natsSampler, parseNats, parseNatsHeaders, parseNatsUrl } from '../../packages/core/src/samplers/nats.js';

/*
 * A small NATS server: it sends INFO, reads what a client sends as NATS reads it (a line, then the payload by its byte
 * count), keeps every operation of every connection, and routes messages to subscriptions (with * and >, queue groups
 * and UNSUB's limit), so a test sees the client's bytes were right.
 */
const PASSWORD = 'correct-horse-battery';
const TOKEN = 'token-s3cr3t-value';
type Op = { conn: number; op: string; args: string[]; connect?: Record<string, unknown>; headers?: string; payload?: Buffer };
let server: Server;
let port: number;
const sockets = new Set<Socket>();
let received: Op[] = [];
let rawOf = new Map<number, Buffer>();
interface Sub {
  socket: Socket;
  conn: number;
  subject: string;
  queue?: string;
  sid: string;
  left?: number;
}
const subs: Sub[] = [];
let auth: 'none' | 'password' | 'token' = 'none';
let info: Record<string, unknown> = {};
/** PONGs the server got after a PING of its own. */
let pongs = 0;

const matches = (pattern: string, subject: string) => {
  const p = pattern.split('.');
  const s = subject.split('.');
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '>') return i < s.length;
    if (i >= s.length || (p[i] !== '*' && p[i] !== s[i])) return false;
  }
  return p.length === s.length;
};

/** Send a message to the subscriptions of its subject: every plain one, one of each queue group. Returns how many got it. */
function route(subject: string, replyTo: string | undefined, headers: Buffer | undefined, payload: Buffer): number {
  const to = subs.filter((x) => matches(x.subject, subject));
  const groups = new Set<string>();
  let n = 0;
  for (const x of to) {
    if (x.queue) {
      if (groups.has(x.queue)) continue;
      groups.add(x.queue);
    }
    const line = headers
      ? `HMSG ${subject} ${x.sid}${replyTo ? ` ${replyTo}` : ''} ${headers.length} ${headers.length + payload.length}\r\n`
      : `MSG ${subject} ${x.sid}${replyTo ? ` ${replyTo}` : ''} ${payload.length}\r\n`;
    x.socket.write(Buffer.concat([Buffer.from(line), headers ?? Buffer.alloc(0), payload, Buffer.from('\r\n')]));
    n++;
    if (x.left !== undefined && --x.left <= 0) subs.splice(subs.indexOf(x), 1);
  }
  return n;
}

/** The operations in `buf` that are whole, and the rest. Bytes that are not the protocol throw. */
function readOps(buf: Buffer): { ops: Array<Omit<Op, 'conn'>>; rest: Buffer } {
  const ops: Array<Omit<Op, 'conn'>> = [];
  let at = 0;
  for (;;) {
    const eol = buf.indexOf('\r\n', at);
    if (eol < 0) break;
    const line = buf.toString('utf8', at, eol);
    const op = line.split(' ')[0]!.toUpperCase();
    const rest = line.slice(op.length + 1);
    const after = eol + 2;
    if (op === 'CONNECT') ops.push({ op, args: [], connect: JSON.parse(rest) as Record<string, unknown> });
    else if (op === 'PUB' || op === 'HPUB') {
      const args = rest.split(' ');
      const sizes = op === 'PUB' ? 1 : 2;
      if (args.length !== 1 + sizes && args.length !== 2 + sizes) throw new Error(`bad ${op}: ${line}`);
      const total = Number(args[args.length - 1]);
      const head = op === 'HPUB' ? Number(args[args.length - 2]) : 0;
      if (!Number.isInteger(total) || !Number.isInteger(head) || head > total) throw new Error(`bad sizes: ${line}`);
      if (buf.length < after + total + 2) break;
      if (buf.toString('latin1', after + total, after + total + 2) !== '\r\n') throw new Error('a payload does not end where its size says');
      const headers = buf.toString('utf8', after, after + head);
      if (head && !/^NATS\/1\.0\r\n(?:[^\r\n]+\r\n)*\r\n$/.test(headers)) throw new Error(`bad header block: ${JSON.stringify(headers)}`);
      ops.push({ op, args, ...(head ? { headers } : {}), payload: Buffer.from(buf.subarray(after + head, after + total)) });
      at = after + total + 2;
      continue;
    } else if (['SUB', 'UNSUB', 'PING', 'PONG'].includes(op)) ops.push({ op, args: rest ? rest.split(' ') : [] });
    else throw new Error(`not NATS: ${JSON.stringify(line)}`);
    at = after;
  }
  return { ops, rest: buf.subarray(at) };
}

function handle(s: Socket, conn: number, o: Omit<Op, 'conn'>): void {
  if (o.op === 'CONNECT') {
    const c = o.connect!;
    if ((auth === 'password' && !(c.user === 'tester' && c.pass === PASSWORD)) || (auth === 'token' && c.auth_token !== TOKEN)) {
      // (a real server does not repeat the password; this one does, to see the client masks what a server says)
      s.end(`-ERR 'Authorization Violation for ${String(c.pass ?? c.auth_token ?? 'nobody')}'\r\n`);
    }
    return;
  }
  if (o.op === 'PING') return void s.write('PONG\r\n');
  if (o.op === 'PONG') return void pongs++;
  if (o.op === 'SUB') {
    const [subject, a, b] = o.args as [string, string, string | undefined];
    if (subject === 'denied.sub') return void s.write(`-ERR 'Permissions Violation for Subscription to "denied.sub"'\r\n`);
    subs.push({ socket: s, conn, subject, ...(b ? { queue: a, sid: b } : { sid: a }) });
    if (subject === 'pingme') s.write('PING\r\n');
    return;
  }
  if (o.op === 'UNSUB') {
    const [sid, max] = o.args;
    for (const x of subs.filter((y) => y.conn === conn && y.sid === sid)) {
      if (max) x.left = Number(max);
      else subs.splice(subs.indexOf(x), 1);
    }
    return;
  }
  // PUB / HPUB
  const subject = o.args[0]!;
  const replyTo = o.args.length === (o.op === 'PUB' ? 3 : 4) ? o.args[1] : undefined;
  if (subject === 'denied.pub') return void s.write(`-ERR 'Permissions Violation for Publish to "denied.pub"'\r\n`);
  // the services of this server
  if (replyTo && subject === 'svc.echo') return void route(replyTo, undefined, undefined, o.payload!);
  if (replyTo && subject === 'svc.price')
    return void route(
      replyTo,
      undefined,
      Buffer.from('NATS/1.0\r\nContent-Type: application/json\r\nX-Tag: a\r\nX-Tag: b\r\n\r\n'),
      Buffer.from(JSON.stringify({ sku: (JSON.parse(o.payload!.toString()) as { sku: string }).sku, price: 12.5, currency: 'EUR' })),
    );
  if (replyTo && subject === 'svc.bytes') return void route(replyTo, undefined, undefined, Buffer.from([0xff, 0x00, 0xfe]));
  if (replyTo && subject === 'svc.split') {
    // one message in three parts, cut inside its line, its headers and its payload
    const sid = subs.find((x) => x.subject === replyTo)!.sid;
    const head = 'NATS/1.0\r\nPart: one\r\n\r\n';
    const whole = `HMSG ${replyTo} ${sid} ${head.length} ${head.length + 12}\r\n${head}hello\r\nworld\r\n`;
    s.write(whole.slice(0, 9));
    setTimeout(() => s.write(whole.slice(9, 70)), 15);
    setTimeout(() => s.write(whole.slice(70)), 30);
    return;
  }
  if (replyTo && subject === 'svc.silent') return;
  if (subject === 'svc.hangup') return void s.end();
  const n = route(subject, replyTo, o.headers ? Buffer.from(o.headers) : undefined, o.payload!);
  if (!n && replyTo && info.headers !== false) route(replyTo, undefined, Buffer.from('NATS/1.0 503\r\n\r\n'), Buffer.alloc(0));
}

beforeAll(async () => {
  let n = 0;
  server = createServer((s) => {
    const conn = ++n;
    let buf: Buffer = Buffer.alloc(0);
    sockets.add(s);
    s.on('close', () => {
      sockets.delete(s);
      for (let i = subs.length - 1; i >= 0; i--) if (subs[i]!.socket === s) subs.splice(i, 1);
    });
    s.on('error', () => undefined);
    if (info.silent !== true)
      s.write(`INFO ${JSON.stringify({ server_id: 'FAKE', server_name: 'fake-nats', version: '2.10.0', proto: 1, headers: true, max_payload: 1048576, auth_required: auth !== 'none', ...info })}\r\n`);
    if (info.http === true) s.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    s.on('data', (d) => {
      rawOf.set(conn, Buffer.concat([rawOf.get(conn) ?? Buffer.alloc(0), d]));
      const r = readOps(Buffer.concat([buf, d]));
      buf = r.rest;
      for (const o of r.ops) {
        received.push({ conn, ...o });
        handle(s, conn, o);
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  received = [];
  rawOf = new Map();
  auth = 'none';
  info = {};
  pongs = 0;
});

const WHERE = 'in t.yaml';
const read = (raw: Record<string, unknown>) => natsSampler.read(raw, WHERE);
async function run(raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const svc = fakeServices({ vars: o.vars, timeoutMs: 5000 });
  const tracer = new Tracer('t', svc.redactor);
  const test = { name: 'step', type: 'nats', ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...read(raw) };
  const result = await natsSampler.run(test as never, svc.vars, svc, tracer.start('step', 'internal'), o.signal ?? new AbortController().signal);
  return { ...result, body: result.ctx.body as Record<string, any>, spans: tracer.trace.spans }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const url = () => `nats://127.0.0.1:${port}`;
/** What the server got, as lines (the CONNECT aside). */
const lines = (conn?: number) => received.filter((r) => r.op !== 'CONNECT' && (conn === undefined || r.conn === conn)).map((r) => [r.op, ...r.args].join(' '));
const connectOf = () => received.find((r) => r.op === 'CONNECT')!.connect!;

describe('the NATS protocol', () => {
  it('reads what a server sends, and says when it is not all there', () => {
    const one = (text: string) => parseNats(Buffer.from(text));
    expect(one('INFO {"server_id":"x","headers":true}\r\n')!.event).toEqual({ op: 'info', info: { server_id: 'x', headers: true } });
    expect(one('PING\r\n')!.event).toEqual({ op: 'ping' });
    expect(one('pong\r\n')!.event).toEqual({ op: 'pong' });
    expect(one('+OK\r\n')!.event).toEqual({ op: 'ok' });
    expect(one("-ERR 'Authorization Violation'\r\n")!.event).toEqual({ op: 'err', text: 'Authorization Violation' });
    const m = one('MSG orders.new 7 5\r\nhello\r\nPING\r\n')!;
    expect(m.event).toEqual({ op: 'msg', subject: 'orders.new', sid: '7', data: Buffer.from('hello') });
    expect(m.next).toBe(27);
    expect(one('MSG a 1 _INBOX.x 0\r\n\r\n')!.event).toEqual({ op: 'msg', subject: 'a', sid: '1', replyTo: '_INBOX.x', data: Buffer.alloc(0) });
    // a payload may hold a line end: its size says where it stops
    expect((one('MSG a 1 4\r\na\r\nb\r\n')!.event as { data: Buffer }).data.toString()).toBe('a\r\nb');
    const h = one('HMSG a 1 r 20 22\r\nNATS/1.0\r\nK: v w\r\n\r\nhi\r\n')!.event;
    expect(h).toEqual({ op: 'msg', subject: 'a', sid: '1', replyTo: 'r', data: Buffer.from('hi'), headers: { K: 'v w' } });
    expect(one('HMSG a 1 16 16\r\nNATS/1.0 503\r\n\r\n\r\n')!.event).toMatchObject({ op: 'msg', status: 503, headers: {} });
    for (const part of ['', 'PIN', 'MSG a 1 5\r\nhel', 'MSG a 1 5\r\nhello', 'MSG a 1 5\r\nhello\r', 'HMSG a 1 22 24\r\nNATS/1.0\r\nK: v']) expect(one(part)).toBeUndefined();
    expect(() => one('HTTP/1.1 400 Bad Request\r\n')).toThrow(/NATS protocol/);
    expect(() => one('MSG a 1 many\r\n')).toThrow(/NATS protocol/);
    expect(() => one('INFO not json\r\n')).toThrow(/NATS protocol/);
    expect(parseNatsHeaders(Buffer.from('NATS/1.0 408 Request Timeout\r\nA: 1\r\nA: 2\r\nB:x\r\n\r\n'))).toEqual({ headers: { A: '1, 2', B: 'x' }, status: 408, description: 'Request Timeout' });
  });

  it('reads a url', () => {
    expect(parseNatsUrl('nats://localhost')).toEqual({ host: 'localhost', port: 4222, tls: false });
    expect(parseNatsUrl('nats://ada:p%40ss@nats.example.com:4333')).toEqual({ host: 'nats.example.com', port: 4333, tls: false, username: 'ada', password: 'p@ss' });
    expect(parseNatsUrl('tls://s3cret@[::1]:4222')).toEqual({ host: '::1', port: 4222, tls: true, token: 's3cret' });
    expect(parseNatsUrl('broker:4222')).toEqual({ host: 'broker', port: 4222, tls: false });
    expect(parseNatsUrl('http://broker:4222')).toBeUndefined();
    expect(parseNatsUrl('nats://broker:4222/path')).toBeUndefined();
    expect(parseNatsUrl('')).toBeUndefined();
  });
});

describe('nats steps: what a step may say', () => {
  it('refuses a step that cannot run, with the place', () => {
    expect(() => read({ publish: { subject: 'a' } })).toThrow(/needs url: .* in t\.yaml$/);
    expect(() => read({ url: 'http://h:1', publish: { subject: 'a' } })).toThrow(/nats:\/\/.* in t\.yaml$/);
    expect(() => read({ url: 'nats://h:1' })).toThrow(/does one thing: publish, request, subscribe or consume in t\.yaml$/);
    expect(() => read({ url: 'nats://h:1', publish: { subject: 'a' }, request: { subject: 'b' } })).toThrow(/not publish and request/);
    expect(() => read({ url: 'nats://h:1', publish: {} })).toThrow(/publish: needs subject/);
    expect(() => read({ url: 'nats://h:1', publish: { subject: 'two words' } })).toThrow(/NATS subject/);
    expect(() => read({ url: 'nats://h:1', publish: { subject: 'a..b' } })).toThrow(/NATS subject/);
    expect(() => read({ url: 'nats://h:1', publish: { subject: 'orders.*' } })).toThrow(/\* and > are for subscribe/);
    expect(() => read({ url: 'nats://h:1', publish: { subject: 'a', body: 'x' } })).toThrow(/not body/);
    expect(() => read({ url: 'nats://h:1', request: { subject: 'a', headers: ['x'] } })).toThrow(/map of names and values/);
    expect(() => read({ url: 'nats://h:1', request: { subject: 'a', headers: { 'X: Y': 'v' } } })).toThrow(/name without a colon/);
    expect(() => read({ url: 'nats://h:1', request: { subject: 'a', headers: { X: 'a\r\nPUB evil 0' } } })).toThrow(/value on one line/);
    expect(() => read({ url: 'nats://h:1', subscribe: { subject: 'a', queue: 'two words' } })).toThrow(/queue group/);
    expect(() => read({ url: 'nats://h:1', subscribe: { subject: 'a', messages: 1.5 } })).toThrow(/how many messages/);
    expect(() => read({ url: 'nats://h:1', subscribe: { subject: 'a', forMs: 0 } })).toThrow(/how long to listen/);
    expect(() => read({ url: 'nats://h:1', subscribe: { subject: 'a', durable: 'x' } })).toThrow(/not durable/);
    expect(() => read({ url: 'nats://h:1', username: 'a', password: 'b', token: 'c', publish: { subject: 'a' } })).toThrow(/not both/);
    // a password in a refused url is not repeated
    expect(() => read({ url: 'nats://u:hunter2secret@h:1/x', publish: { subject: 'a' } })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2secret') }));
  });

  it('keeps the step as the engine runs it', () => {
    expect(read({ address: ' broker:4222 ', user: 'ada', password: '{{pw}}', tls: true, insecure: true, publish: { subject: 'a.b', payload: 5, headers: { N: 1 } } })).toEqual({
      url: 'broker:4222',
      username: 'ada',
      password: '{{pw}}',
      tls: true,
      insecure: true,
      publish: { subject: 'a.b', data: '5', headers: { N: '1' } },
    });
    expect(read({ url: '{{NATS_URL}}', token: '{{t}}', request: { subject: '{{subject}}', data: { a: [1] } } })).toEqual({
      url: '{{NATS_URL}}',
      token: '{{t}}',
      request: { subject: '{{subject}}', data: { a: [1] } },
    });
    expect(read({ url: 'nats://h:1', subscribe: 'orders.>' })).toEqual({ url: 'nats://h:1', subscribe: { subject: 'orders.>' } });
    expect(read({ url: 'nats://h:1', subscribe: { subject: 'a.*', queue: 'q', messages: 2, forMs: 50 } })).toEqual({
      url: 'nats://h:1',
      subscribe: { subject: 'a.*', queue: 'q', messages: 2, forMs: 50 },
    });
  });

  it('says what changes data and where it sends', () => {
    const svc = fakeServices({ vars: { host: 'nats.internal' } });
    const production = (raw: Record<string, unknown>) => natsSampler.production!({ name: 's', type: 'nats', ...read(raw) } as never, svc.vars).changesData;
    expect(production({ url: 'nats://h:1', publish: { subject: 'a' } })).toBe(true);
    expect(production({ url: 'nats://h:1', request: { subject: 'a' } })).toBe(true);
    expect(production({ url: 'nats://h:1', subscribe: { subject: 'a' } })).toBe(false);
    const targets = (raw: Record<string, unknown>) => natsSampler.targets!({ name: 's', type: 'nats', ...read(raw) } as never, (t) => svc.vars.resolve(t));
    expect(targets({ url: 'tls://u:p@{{host}}:4333', publish: { subject: 'a' } })).toEqual(['http://nats.internal:4333']);
    expect(targets({ url: 'nats://[::1]', publish: { subject: 'a' } })).toEqual(['http://[::1]:4222']);
  });
});

describe('nats steps against a server', () => {
  it('signs in after the INFO and publishes', async () => {
    const r = await run({ url: url(), publish: { subject: 'orders.{{kind}}', data: '{{payload}}' } }, { vars: { kind: 'shipped', payload: 'order 7 · héllo' } });
    expect(r.ctx.status).toBe(200);
    expect(r.body).toEqual({ published: true });
    expect(r.checks).toBeUndefined();
    expect(connectOf()).toEqual({ verbose: false, pedantic: false, tls_required: false, name: 'testpion', lang: 'node', version: '1.0.0', protocol: 1, headers: true, no_responders: true });
    // the server read: CONNECT, a PING (answered before anything else is sent), the message by its byte count, a PING
    expect(lines()).toEqual(['PING', 'PUB orders.shipped 17', 'PING']);
    expect(received.find((x) => x.op === 'PUB')!.payload!.toString()).toBe('order 7 · héllo');
    expect(rawOf.get(received[0]!.conn)!.toString()).toMatch(/^CONNECT \{[^\r\n]+\}\r\nPING\r\nPUB orders\.shipped 17\r\norder 7 · héllo\r\nPING\r\n$/);
    expect(r.input).toBe(`nats://127.0.0.1:${port} · publish orders.shipped · 17 bytes`);
    expect(r.metadata).toMatchObject({ address: `nats://127.0.0.1:${port}`, subject: 'orders.shipped', operation: 'publish', bytesSent: 17, server: 'fake-nats' });
    expect(r.spans.find((s) => s.name === 'nats publish orders.shipped')?.status).toBe('ok');
  });

  it('publishes a map as JSON, with headers as HPUB', async () => {
    await run(
      { url: url(), publish: { subject: 'orders.new', data: { id: '{{id}}', lines: [1, 2] }, headers: { 'Trace-Id': '{{trace}}', 'Content-Type': 'application/json' } } },
      { vars: { id: '7', trace: 'abc 123' } },
    );
    const pub = received.find((x) => x.op === 'HPUB')!;
    const head = 'NATS/1.0\r\nTrace-Id: abc 123\r\nContent-Type: application/json\r\n\r\n';
    const payload = '{"id":"7","lines":[1,2]}';
    expect(pub.args).toEqual(['orders.new', String(head.length), String(head.length + payload.length)]);
    expect(pub.headers).toBe(head);
    expect(pub.payload!.toString()).toBe(payload);
    // an empty message is a message too
    await run({ url: url(), publish: { subject: 'orders.empty' } });
    expect(lines().filter((l) => l.startsWith('PUB'))).toEqual(['PUB orders.empty 0']);
  });

  it('asks and gives the one reply', async () => {
    const r = await run({ url: url(), request: { subject: 'svc.price', data: { sku: '{{sku}}' } } }, { vars: { sku: 'A-1' } });
    expect(r.ctx.status).toBe(200);
    expect(r.body.reply).toEqual({
      subject: expect.stringMatching(/^_INBOX\.[0-9a-f]{24}$/),
      data: '{"sku":"A-1","price":12.5,"currency":"EUR"}',
      json: { sku: 'A-1', price: 12.5, currency: 'EUR' },
      headers: { 'Content-Type': 'application/json', 'X-Tag': 'a, b' },
    });
    const inbox = r.body.reply.subject as string;
    // an inbox of its own, closed by the server after one message, then the request that names it
    expect(lines()).toEqual(['PING', `SUB ${inbox} 1`, 'UNSUB 1 1', `PUB svc.price ${inbox} 13`]);
    expect(received.find((x) => x.op === 'PUB')!.payload!.toString()).toBe('{"sku":"A-1"}');

    const echo = await run({ url: url(), request: { subject: 'svc.echo', data: 'plain words', headers: { A: 'b' } } });
    expect(echo.body.reply).toEqual({ subject: expect.stringMatching(/^_INBOX\./), data: 'plain words' });
    expect(received.filter((x) => x.op === 'HPUB').map((x) => x.headers)).toEqual(['NATS/1.0\r\nA: b\r\n\r\n']);
    // two requests, two inboxes
    expect(echo.body.reply.subject).not.toBe(inbox);
  });

  it('reads a reply that comes in parts, and bytes that are not text', async () => {
    expect((await run({ url: url(), request: { subject: 'svc.split', data: 'x' } })).body.reply).toMatchObject({ data: 'hello\r\nworld', headers: { Part: 'one' } });
    const bytes = (await run({ url: url(), request: { subject: 'svc.bytes' } })).body.reply;
    expect(bytes).toMatchObject({ data: Buffer.from([0xff, 0x00, 0xfe]).toString('base64'), binary: true });
    expect(bytes.json).toBeUndefined();
  });

  it('a request nobody answers is a clear failed check', async () => {
    const r = await run({ url: url(), request: { subject: 'svc.nobody', data: 'x' } });
    expect(r.ctx.status).toBe(503);
    expect(r.body).toEqual({ status: 503, error: 'no responders' });
    expect(r.checks).toEqual([
      expect.objectContaining({ passed: false, source: 'deterministic', message: expect.stringMatching(/^Nobody answers on "svc\.nobody" \(the server said 503, no responders\): start the service/) }),
    ]);
    expect(r.spans.find((s) => s.name === 'nats request svc.nobody')?.status).toBe('error');
  });

  it('subscribes, hears what is published, and answers a PING', async () => {
    const listening = run({ url: url(), subscribe: { subject: 'orders.>', queue: 'testers', messages: 2 } });
    await waitFor(() => subs.some((s) => s.subject === 'orders.>'), 5000, 'the subscription');
    expect(lines()).toEqual(['PING', 'SUB orders.> testers 1', 'PING']);
    await run({ url: url(), publish: { subject: 'other.thing', data: 'not for it' } });
    await run({ url: url(), publish: { subject: 'orders.new', data: { id: 1 }, headers: { Kind: 'new' } } });
    await run({ url: url(), publish: { subject: 'orders.eu.paid', data: 'paid' } });
    const heard = await listening;
    expect(heard.ctx.status).toBe(200);
    expect(heard.body).toEqual({
      messages: [
        { subject: 'orders.new', data: '{"id":1}', json: { id: 1 }, headers: { Kind: 'new' } },
        { subject: 'orders.eu.paid', data: 'paid' },
      ],
    });
    expect(heard.checks).toBeUndefined();
    expect(heard.metadata).toMatchObject({ operation: 'subscribe', messages: 2 });
    await waitFor(() => subs.length === 0, 5000, 'the subscription to end');

    // the server asks PING: the client answers PONG and goes on listening
    received = [];
    const pinged = run({ url: url(), subscribe: 'pingme' });
    await waitFor(() => pongs === 1, 5000, 'the PONG');
    expect(lines()).toEqual(['PING', 'SUB pingme 1', 'PING', 'PONG']);
    await run({ url: url(), publish: { subject: 'pingme', data: 'still here' } });
    expect((await pinged).body.messages).toEqual([{ subject: 'pingme', data: 'still here' }]);
  });

  it('a subscription with forMs ends then with what came, and carries the reply subject', async () => {
    const quiet = await run({ url: url(), subscribe: { subject: 'quiet', forMs: 120 } });
    expect(quiet.body).toEqual({ messages: [] });
    expect(quiet.checks).toBeUndefined();

    const listening = run({ url: url(), subscribe: { subject: 'few', messages: 2, forMs: 500 } });
    await waitFor(() => subs.some((s) => s.subject === 'few'), 5000, 'the subscription');
    // a request to it: the message says where an answer goes (nobody answers here, so the request waits its time out)
    const asking = run({ url: url(), request: { subject: 'few', data: 'one' } }, { timeoutMs: 300 }).catch((e: Error) => e);
    const few = await listening;
    expect(few.body.messages).toEqual([{ subject: 'few', data: 'one', replyTo: expect.stringMatching(/^_INBOX\./) }]);
    expect(few.checks).toEqual([expect.objectContaining({ passed: false, message: '1 of 2 messages came on "few" within 500 ms' })]);
    expect(await asking).toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/did not send a reply to the request on few within 300 ms/) });
  });

  it('signs in with a user and password, or a token, and never shows them', async () => {
    auth = 'password';
    const r = await run({ url: `nats://tester:{{NATS_PASSWORD}}@127.0.0.1:${port}`, request: { subject: 'svc.echo', data: `the password is ${PASSWORD}` } }, { vars: { NATS_PASSWORD: PASSWORD } });
    expect(connectOf()).toMatchObject({ user: 'tester', pass: PASSWORD, name: 'testpion', verbose: false });
    expect(connectOf().auth_token).toBeUndefined();
    // (the body is what the checks read; what is kept and shown is masked)
    expect(r.body.reply.data).toContain(PASSWORD);
    for (const text of [r.input, r.output, JSON.stringify(r.metadata), JSON.stringify(r.spans)]) expect(text).not.toContain(PASSWORD);
    expect(r.output).toContain('the password is');

    // a wrong password: the server's text is in the error, the password is not
    received = [];
    const wrong = await run({ url: url(), username: 'tester', password: 'not-the-password', publish: { subject: 'a', data: 'x' } }).catch((e: Error) => e);
    expect(wrong).toMatchObject({ kind: 'NetworkError' });
    expect((wrong as Error).message).toMatch(/answered an error: Authorization Violation for /);
    expect((wrong as Error).message).not.toContain('not-the-password');
    // nothing was published
    expect(lines().filter((l) => l.startsWith('PUB'))).toEqual([]);

    auth = 'token';
    received = [];
    await run({ url: `nats://${TOKEN}@127.0.0.1:${port}`, publish: { subject: 'a', data: 'x' } });
    expect(connectOf()).toMatchObject({ auth_token: TOKEN });
    expect(connectOf().user).toBeUndefined();
    received = [];
    const byField = await run({ url: url(), token: '{{t}}', publish: { subject: 'a', data: 'x' } }, { vars: { t: TOKEN } });
    expect(connectOf()).toMatchObject({ auth_token: TOKEN });
    expect(JSON.stringify([byField.input, byField.output, byField.metadata, byField.spans])).not.toContain(TOKEN);
    const noToken = await run({ url: url(), token: 'wrong-token-value', publish: { subject: 'a', data: 'x' } }).catch((e: Error) => e);
    expect((noToken as Error).message).toMatch(/Authorization Violation/);
    expect((noToken as Error).message).not.toContain('wrong-token-value');
  });

  it('an -ERR of the server is a network error with its text', async () => {
    const pub = await run({ url: url(), publish: { subject: 'denied.pub', data: 'x' } }).catch((e: Error) => e);
    expect(pub).toMatchObject({ kind: 'NetworkError', message: `nats://127.0.0.1:${port} answered an error: Permissions Violation for Publish to "denied.pub"` });
    const sub = await run({ url: url(), subscribe: { subject: 'denied.sub' } }).catch((e: Error) => e);
    expect(sub).toMatchObject({ kind: 'NetworkError', message: expect.stringMatching(/Permissions Violation for Subscription/) });
  });

  it('goes by what the INFO says: no headers, a largest message', async () => {
    info = { headers: false, max_payload: 10 };
    await expect(run({ url: url(), publish: { subject: 'a', data: 'x', headers: { A: 'b' } } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/does not take message headers/),
    });
    await expect(run({ url: url(), publish: { subject: 'a', data: 'eleven chars' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/is 12 bytes; .* takes 10 at most/),
    });
    expect(received.filter((x) => x.op !== 'CONNECT')).toEqual([]);
    received = [];
    await run({ url: url(), publish: { subject: 'a', data: 'short' } });
    expect(connectOf()).toMatchObject({ headers: false, no_responders: false });
  });

  it('refuses a subject or a header that would be more than one', async () => {
    await expect(run({ url: url(), publish: { subject: '{{s}}', data: 'x' } }, { vars: { s: 'a 0\r\nPUB evil' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/is not a NATS subject/),
    });
    await expect(run({ url: url(), publish: { subject: 'a', data: 'x', headers: { H: '{{v}}' } } }, { vars: { v: 'a\r\n\r\nPUB evil 0' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/line break/),
    });
    await expect(run({ url: url(), subscribe: { subject: 'a', queue: '{{q}}' } }, { vars: { q: 'two words' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/queue/),
    });
    expect(received).toEqual([]);
  });

  it('times out, is cancelled, and says when the server is not there or not NATS', async () => {
    const t0 = Date.now();
    const slow = await run({ url: url(), request: { subject: 'svc.silent', data: 'x' } }, { timeoutMs: 150 }).catch((e: Error) => e);
    expect(slow).toMatchObject({ kind: 'TimeoutError' });
    expect((slow as Error).message).toBe(`nats://127.0.0.1:${port} did not send a reply to the request on svc.silent within 150 ms`);
    expect(Date.now() - t0).toBeLessThan(4000);

    const nobody = await run({ url: url(), subscribe: { subject: 'silence' } }, { timeoutMs: 150 }).catch((e: Error) => e);
    expect(nobody).toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/did not send a message on silence within 150 ms/) });

    const stop = new AbortController();
    const cancelled = run({ url: url(), subscribe: { subject: 'cancel.me' } }, { signal: stop.signal }).catch((e: Error) => e);
    await waitFor(() => subs.some((s) => s.subject === 'cancel.me'), 5000, 'the subscription');
    stop.abort();
    expect(await cancelled).toMatchObject({ kind: 'CancelledError' });

    expect(await run({ url: url(), request: { subject: 'svc.hangup', data: 'x' } }).catch((e: Error) => e)).toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/closed the connection before it could send a reply/),
    });
    expect(await run({ url: 'nats://127.0.0.1:1', publish: { subject: 'a' } }).catch((e: Error) => e)).toMatchObject({ kind: 'NetworkError' });
    await expect(run({ url: '{{nowhere}}', publish: { subject: 'a' } })).rejects.toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/is not nats:\/\/host:4222/) });

    info = { silent: true };
    expect(await run({ url: url(), publish: { subject: 'a' } }, { timeoutMs: 150 }).catch((e: Error) => e)).toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not connect and say who it is \(INFO\) within 150 ms/),
    });
    info = { silent: true, http: true };
    expect(await run({ url: url(), publish: { subject: 'a' } }).catch((e: Error) => e)).toMatchObject({
      kind: 'ValidationError',
      message: expect.stringMatching(/did not answer in the NATS protocol/),
    });
  });
});

describe('nats steps: what the review of the client found', () => {
  it('keeps a header whatever its name', () => {
    const { headers } = parseNatsHeaders(Buffer.from('NATS/1.0\r\nconstructor: c\r\n__proto__: p\r\ntoString: t\r\ntoString: u\r\n\r\n'));
    expect(Object.entries(headers)).toEqual([
      ['constructor', 'c'],
      ['__proto__', 'p'],
      ['toString', 't, u'],
    ]);
  });

  it('a subscription in a queue group takes messages from the other members: it changes data', () => {
    const production = (raw: Record<string, unknown>) => natsSampler.production!({ name: 's', type: 'nats', ...natsSampler.read(raw, 'in the step') } as never, fakeServices({}).vars);
    expect(production({ url: 'nats://h:1', subscribe: { subject: 'a' } })).toEqual({ action: 'NATS subscription "s"', changesData: false });
    expect(production({ url: 'nats://h:1', subscribe: { subject: 'a', queue: 'workers' } })).toEqual({ action: 'NATS subscription "s" in the queue group workers', changesData: true });
  });

  it('a forMs that is not shorter than the time limit of the step is refused before anything is sent', async () => {
    const before = received.length;
    await expect(run({ url: url(), subscribe: { subject: 'a', forMs: 300 } }, { timeoutMs: 300 })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: 'subscribe.forMs of "step" is 300 ms, but the step may take 300 ms at most: raise timeoutMs above forMs',
    });
    expect(received.length).toBe(before);
  });
});

describe('the connection of a nats step', () => {
  it('looks its host up through the network policy (the answer the policy checked is the one it connects to)', async () => {
    const asked: string[] = [];
    setDnsResolverForTests((host, options, cb) => {
      asked.push(host);
      if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }] as never);
      else cb(null, '127.0.0.1', 4);
    });
    try {
      const r = await run({ url: `nats://bus.internal.test:${port}`, publish: { subject: 'a.b', data: 'x' } });
      expect(asked).toContain('bus.internal.test');
      expect(r.body).toEqual({ published: true });
    } finally {
      setDnsResolverForTests();
    }
  });
});
