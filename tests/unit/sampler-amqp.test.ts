import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices, waitFor } from '../helpers.js';
import { setDnsResolverForTests } from '../../packages/core/src/net/policy.js';
import { amqpSampler } from '../../packages/core/src/samplers/amqp.js';
import { AmqpReader, AmqpWriter, bodyFrames, contentHeaderFrame, methodFrame, M, readContentHeader, tableToJson } from '../../packages/core/src/samplers/amqp-codec.js';

// ── A small broker. It reads and writes the wire format with code of its own (not the client's codec), so a mistake
//    in the codec cannot hide behind itself. ──────────────────────────────────────────────────────────────────────

const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const cat = (...b: Buffer[]) => Buffer.concat(b);
const sstr = (s: string) => cat(u8(Buffer.byteLength(s)), Buffer.from(s));
const lstr = (s: string | Buffer) => cat(u32(Buffer.byteLength(s)), Buffer.from(s));
const field = (name: string, type: string, value: Buffer) => cat(sstr(name), Buffer.from(type), value);
const table = (...fields: Buffer[]) => lstr(cat(...fields));
const wireFrame = (type: number, channel: number, payload: Buffer) => cat(u8(type), u16(channel), u32(payload.length), payload, u8(0xce));
const wireMethod = (channel: number, cls: number, mth: number, ...args: Buffer[]) => wireFrame(1, channel, cat(u16(cls), u16(mth), ...args));

class Rd {
  p = 0;
  constructor(public b: Buffer) {}
  u8() {
    return this.b[this.p++]!;
  }
  u16() {
    this.p += 2;
    return this.b.readUInt16BE(this.p - 2);
  }
  u32() {
    this.p += 4;
    return this.b.readUInt32BE(this.p - 4);
  }
  u64() {
    this.p += 8;
    return Number(this.b.readBigUInt64BE(this.p - 8));
  }
  bytes(n: number) {
    this.p += n;
    return this.b.subarray(this.p - n, this.p);
  }
  sstr() {
    return this.bytes(this.u8()).toString();
  }
  lstr() {
    return this.bytes(this.u32()).toString();
  }
  /** A table as [name, type letter, value] rows. */
  table(): Array<[string, string, unknown]> {
    const r = new Rd(this.bytes(this.u32()));
    const out: Array<[string, string, unknown]> = [];
    while (r.p < r.b.length) {
      const name = r.sstr();
      out.push([name, ...r.value()]);
    }
    return out;
  }
  value(): [string, unknown] {
    const t = String.fromCharCode(this.u8());
    if (t === 'S') return [t, this.lstr()];
    if (t === 't') return [t, this.u8() === 1];
    if (t === 'I') {
      this.p += 4;
      return [t, this.b.readInt32BE(this.p - 4)];
    }
    if (t === 'l') {
      this.p += 8;
      return [t, Number(this.b.readBigInt64BE(this.p - 8))];
    }
    if (t === 'd') {
      this.p += 8;
      return [t, this.b.readDoubleBE(this.p - 8)];
    }
    if (t === 'T') return [t, this.u64()];
    if (t === 'V') return [t, null];
    if (t === 'x') return [t, Buffer.from(this.bytes(this.u32())).toString('hex')];
    if (t === 'F') return [t, this.table()];
    if (t === 'A') {
      const r = new Rd(this.bytes(this.u32()));
      const out: unknown[] = [];
      while (r.p < r.b.length) out.push(r.value());
      return [t, out];
    }
    throw new Error(`the fake broker cannot read a "${t}"`);
  }
}

interface Published {
  exchange: string;
  routingKey: string;
  mandatory: boolean;
  bodySize: number;
  flags: number;
  props: Record<string, unknown>;
  body: Buffer;
  /** The total length of each body frame as it came. */
  frameLengths: number[];
}
interface Seen {
  header?: Buffer;
  methods: Array<{ name: string; channel: number; [k: string]: unknown }>;
  published: Published[];
  heartbeats: number;
  ended: boolean;
}
interface BrokerOptions {
  frameMax?: number;
  heartbeat?: number;
  /** Never answer. */
  silent?: boolean;
  /** Answer the protocol header with another version. */
  otherVersion?: boolean;
  /** Close the connection (403) after Start-Ok, repeating the password in the text. */
  refuseLogin?: boolean;
  /** Drop the socket after Start-Ok. */
  dropLogin?: boolean;
  /** Answer a publish in confirm mode with Basic.Nack. */
  nack?: boolean;
  /** Send a heartbeat after the consumer started. */
  beat?: boolean;
  /** Messages a consumer of a queue gets. */
  queues?: Record<string, Array<{ body: Buffer; redelivered?: boolean; plain?: boolean; claims?: number }>>;
}

// what the broker sets on the messages it delivers: content-type, headers, delivery-mode 2, correlation-id
const DELIVERY_FLAGS = 0x8000 | 0x2000 | 0x1000 | 0x0400;
const deliveryProps = () =>
  cat(
    sstr('application/json'),
    table(
      field('str', 'S', lstr('text')),
      field('short', 's', u16(0xfffe)), // -2
      field('int', 'I', u32(7)),
      field('long', 'l', u64(2 ** 40)),
      field('yes', 't', u8(1)),
      field(
        'dbl',
        'd',
        (() => {
          const b = Buffer.alloc(8);
          b.writeDoubleBE(1.5);
          return b;
        })(),
      ),
      field('at', 'T', u64(1_700_000_000)),
      field('list', 'A', lstr(cat(Buffer.from('I'), u32(1), Buffer.from('S'), lstr('a')))),
      field('nested', 'F', table(field('nothing', 'V', Buffer.alloc(0)))),
      field('bin', 'x', lstr(Buffer.from([0xde, 0xad]))),
      field('none', 'V', Buffer.alloc(0)),
    ),
    u8(2),
    sstr('c-1'),
  );

const PROP_ORDER: Array<[string, 'sstr' | 'table' | 'u8' | 'u64']> = [
  ['content-type', 'sstr'],
  ['content-encoding', 'sstr'],
  ['headers', 'table'],
  ['delivery-mode', 'u8'],
  ['priority', 'u8'],
  ['correlation-id', 'sstr'],
  ['reply-to', 'sstr'],
  ['expiration', 'sstr'],
  ['message-id', 'sstr'],
  ['timestamp', 'u64'],
  ['type', 'sstr'],
  ['user-id', 'sstr'],
  ['app-id', 'sstr'],
  ['cluster-id', 'sstr'],
];

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((ok) => s.close(ok))));
});

async function broker(o: BrokerOptions = {}): Promise<{ port: number; seen: Seen[]; last: () => Seen }> {
  const seen: Seen[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    const me: Seen = { methods: [], published: [], heartbeats: 0, ended: false };
    seen.push(me);
    socket.on('end', () => void (me.ended = true));
    let buf = Buffer.alloc(0);
    let confirming = false;
    let publishing: Published | undefined;
    const send = (...b: Buffer[]) => void (socket.destroyed || socket.write(cat(...b)));
    const closeChannel = (code: number, text: string, cls: number, mth: number) => send(wireMethod(1, 20, 40, u16(code), sstr(text), u16(cls), u16(mth)));
    const published = (p: Published) => {
      me.published.push(p);
      if (p.mandatory && p.routingKey === 'nowhere')
        send(wireMethod(1, 60, 50, u16(312), sstr('NO_ROUTE'), sstr(p.exchange), sstr(p.routingKey)), wireFrame(2, 1, cat(u16(60), u16(0), u64(p.body.length), u16(0))), wireFrame(3, 1, p.body));
      if (confirming) send(o.nack ? wireMethod(1, 60, 120, u64(1), u8(0)) : wireMethod(1, 60, 80, u64(1), u8(0)));
    };
    const method = (channel: number, r: Rd) => {
      const cls = r.u16();
      const mth = r.u16();
      const name = `${cls}.${mth}`;
      const note = (more: Record<string, unknown> = {}) => me.methods.push({ name, channel, ...more });
      switch (name) {
        case '10.11': {
          const props = r.table();
          const mechanism = r.sstr();
          const response = r.lstr();
          note({ props, mechanism, response, locale: r.sstr() });
          if (o.dropLogin) return socket.destroy();
          if (o.refuseLogin) return send(wireMethod(0, 10, 50, u16(403), sstr(`ACCESS_REFUSED - login refused for ${response.split('\0').slice(1).join(' / ')}`), u16(10), u16(11)));
          return send(wireMethod(0, 10, 30, u16(2047), u32(o.frameMax ?? 131072), u16(o.heartbeat ?? 0)));
        }
        case '10.31':
          return note({ channelMax: r.u16(), frameMax: r.u32(), heartbeat: r.u16() });
        case '10.40': {
          const vhost = r.sstr();
          note({ vhost });
          if (vhost === 'nope') return send(wireMethod(0, 10, 50, u16(530), sstr('NOT_ALLOWED - vhost nope not found'), u16(10), u16(40)));
          return send(wireMethod(0, 10, 41, sstr('')));
        }
        case '10.50':
          note({ code: r.u16(), text: r.sstr() });
          send(wireMethod(0, 10, 51));
          return socket.end();
        case '10.51':
          return note();
        case '20.10':
          note();
          return send(wireMethod(channel, 20, 11, lstr('')));
        case '20.40':
          note({ code: r.u16() });
          return send(wireMethod(channel, 20, 41));
        case '20.41':
          return note();
        case '40.10': {
          r.u16();
          const exchange = r.sstr();
          const type = r.sstr();
          const bits = r.u8();
          note({ exchange, type, passive: !!(bits & 1), durable: !!(bits & 2), autoDelete: !!(bits & 4), args: r.table() });
          return send(wireMethod(channel, 40, 11));
        }
        case '50.10': {
          r.u16();
          const queue = r.sstr();
          const bits = r.u8();
          note({ queue, passive: !!(bits & 1), durable: !!(bits & 2), exclusive: !!(bits & 4), autoDelete: !!(bits & 8), args: r.table() });
          if (queue === 'missing') return closeChannel(404, "NOT_FOUND - no queue 'missing' in vhost '/'", 50, 10);
          return send(wireMethod(channel, 50, 11, sstr(queue || 'amq.gen-1'), u32(3), u32(1)));
        }
        case '50.20': {
          r.u16();
          note({ queue: r.sstr(), exchange: r.sstr(), routingKey: r.sstr() });
          return send(wireMethod(channel, 50, 21));
        }
        case '50.30': {
          r.u16();
          const queue = r.sstr();
          note({ queue });
          if (queue === 'forbidden') return closeChannel(403, "ACCESS_REFUSED - access to queue 'forbidden' refused", 50, 30);
          return send(wireMethod(channel, 50, 31, u32(5)));
        }
        case '60.10':
          note({ prefetchSize: r.u32(), prefetchCount: r.u16() });
          return send(wireMethod(channel, 60, 11));
        case '60.20': {
          r.u16();
          const queue = r.sstr();
          const tag = r.sstr();
          const bits = r.u8();
          note({ queue, tag, noAck: !!(bits & 2) });
          if (queue === 'missing') return closeChannel(404, "NOT_FOUND - no queue 'missing' in vhost '/'", 60, 20);
          send(wireMethod(channel, 60, 21, sstr('ctag-1')));
          if (o.beat) send(wireFrame(8, 0, Buffer.alloc(0)));
          (o.queues?.[queue] ?? []).forEach((m, i) => {
            const half = Math.ceil(m.body.length / 2);
            send(
              wireMethod(channel, 60, 60, sstr('ctag-1'), u64(i + 1), u8(m.redelivered ? 1 : 0), sstr('shop'), sstr(`order.${i + 1}`)),
              wireFrame(2, channel, cat(u16(60), u16(0), u64(m.claims ?? m.body.length), ...(m.plain ? [u16(0)] : [u16(DELIVERY_FLAGS), deliveryProps()]))),
              // the body in two frames (none for an empty one)
              ...(m.body.length ? [wireFrame(3, channel, m.body.subarray(0, half)), ...(m.body.length > half ? [wireFrame(3, channel, m.body.subarray(half))] : [])] : []),
            );
          });
          return;
        }
        case '60.30':
          note({ tag: r.sstr() });
          return send(wireMethod(channel, 60, 31, sstr('ctag-1')));
        case '60.40': {
          r.u16();
          const exchange = r.sstr();
          const routingKey = r.sstr();
          const bits = r.u8();
          note({ exchange, routingKey });
          publishing = { exchange, routingKey, mandatory: !!(bits & 1), bodySize: -1, flags: 0, props: {}, body: Buffer.alloc(0), frameLengths: [] };
          return;
        }
        case '60.80':
          return note({ deliveryTag: r.u64(), multiple: !!(r.u8() & 1) });
        case '85.10':
          note();
          confirming = true;
          return send(wireMethod(channel, 85, 11));
        default:
          note({ unknown: true });
      }
    };
    socket.on('data', (d) => {
      buf = cat(buf, d);
      if (!me.header) {
        if (buf.length < 8) return;
        me.header = Buffer.from(buf.subarray(0, 8));
        buf = buf.subarray(8);
        if (o.silent) return;
        if (o.otherVersion) return void socket.end(Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 1, 0, 0]));
        send(
          wireMethod(
            0,
            10,
            10,
            u8(0),
            u8(9),
            table(field('product', 'S', lstr('FakeMQ')), field('version', 'S', lstr('1.0')), field('capabilities', 'F', table(field('publisher_confirms', 't', u8(1))))),
            lstr('AMQPLAIN PLAIN'),
            lstr('en_US'),
          ),
        );
      }
      while (buf.length >= 7) {
        const size = buf.readUInt32BE(3);
        if (buf.length < size + 8) break;
        const type = buf[0]!;
        const channel = buf.readUInt16BE(1);
        const payload = Buffer.from(buf.subarray(7, 7 + size));
        if (buf[7 + size] !== 0xce) throw new Error('a frame of the client has no end mark');
        buf = buf.subarray(size + 8);
        if (type === 8) me.heartbeats++;
        else if (type === 1) method(channel, new Rd(payload));
        else if (type === 2 && publishing) {
          const r = new Rd(payload);
          if (r.u16() !== 60 || r.u16() !== 0) throw new Error('the content header is not class 60, weight 0');
          publishing.bodySize = r.u64();
          const flags = (publishing.flags = r.u16());
          PROP_ORDER.forEach(([name, kind], i) => {
            if (flags & (1 << (15 - i))) publishing!.props[name] = kind === 'sstr' ? r.sstr() : kind === 'table' ? r.table() : kind === 'u8' ? r.u8() : r.u64();
          });
          if (r.p !== payload.length) throw new Error('bytes are left after the properties');
          if (publishing.bodySize === 0) {
            published(publishing);
            publishing = undefined;
          }
        } else if (type === 3 && publishing) {
          publishing.frameLengths.push(size + 8);
          publishing.body = cat(publishing.body, payload);
          if (publishing.body.length >= publishing.bodySize) {
            published(publishing);
            publishing = undefined;
          }
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { port: (server.address() as AddressInfo).port, seen, last: () => seen[seen.length - 1]! };
}

const span = { child: () => ({ setAttributes: () => undefined, end: () => undefined, fail: () => undefined }) };
const WHERE = 'in the step "t"';

async function run(step: Record<string, unknown>, vars: Record<string, string> = {}, signal: AbortSignal = new AbortController().signal) {
  const svc = fakeServices({ timeoutMs: 4000, vars });
  const { timeoutMs, ...raw } = step;
  const test = { name: 't', type: 'amqp', ...(timeoutMs ? { timeoutMs } : {}), ...amqpSampler.read(raw, WHERE) };
  return amqpSampler.run(test as never, svc.vars, svc, span as never, signal);
}
const names = (s: Seen) => s.methods.map((m) => m.name);

describe('the amqp step as written', () => {
  const read = (raw: Record<string, unknown>) => amqpSampler.read(raw, WHERE);
  it('needs a url and one thing to do', () => {
    expect(() => read({ publish: { routingKey: 'q' } })).toThrow(/needs url: amqp:\/\/.* in the step "t"$/);
    expect(() => read({ url: 'http://x', purge: 'q' })).toThrow(/amqp:\/\/user:password@host:5672\/vhost/);
    // (the password of a wrong URL is not repeated)
    expect(() => read({ url: 'amq://u:hunter22@x', purge: 'q' })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter22') }));
    expect(() => read({ url: 'amqp://x' })).toThrow(/needs publish:, get:, purge: or declare:/);
    expect(() => read({ url: 'amqp://x', publish: { routingKey: 'q' }, purge: 'q' })).toThrow(/one thing: publish, get or purge, not publish and purge/);
    expect(() => read({ url: '{{AMQP_URL}}', purge: 'q' })).not.toThrow();
  });
  it('names the keys it does not have and the values it cannot take', () => {
    expect(() => read({ url: 'amqp://x', publish: { routingKey: 'q', boddy: 'x' } })).toThrow(/publish: has .*not boddy/);
    expect(() => read({ url: 'amqp://x', publish: { properties: { colour: 'red' } } })).toThrow(/publish\.properties: has .*not colour/);
    expect(() => read({ url: 'amqp://x', publish: { properties: { headers: 'a' } } })).toThrow(/headers is a map/);
    expect(() => read({ url: 'amqp://x', get: { messages: 1 } })).toThrow(/get: needs queue/);
    expect(() => read({ url: 'amqp://x', get: { queue: 'q', messages: 0 } })).toThrow(/get\.messages is how many/);
    expect(() => read({ url: 'amqp://x', get: { queue: 'q', forMs: -1 } })).toThrow(/get\.forMs/);
    expect(() => read({ url: 'amqp://x', purge: { queue: 'q' } })).toThrow(/purge: is the name of the queue/);
    expect(() => read({ url: 'amqp://x', declare: {} })).toThrow(/declare: has queue, exchange or bind/);
    expect(() => read({ url: 'amqp://x', declare: { exchange: { name: 'e', type: 'round' } } })).toThrow(/direct, fanout, topic or headers/);
    expect(() => read({ url: 'amqp://x', declare: { bind: { exchange: 'e' } } })).toThrow(/declare\.bind needs queue/);
    expect(() => read({ url: 'amqp://x', declare: { bind: { queue: 'q' } } })).toThrow(/declare\.bind needs exchange/);
  });
  it('keeps the step in one shape', () => {
    expect(read({ url: ' amqp://x ', get: 'orders', declare: { queue: 'orders' } })).toEqual({ url: 'amqp://x', declare: { queue: { name: 'orders' } }, get: { queue: 'orders' } });
    expect(read({ url: 'amqp://x', user: 'u', consume: { queue: 'q', ack: false, messages: '2' } })).toEqual({ url: 'amqp://x', username: 'u', get: { queue: 'q', ack: false, messages: 2 } });
  });
  it('says what it changes and where it sends', () => {
    const t = (more: Record<string, unknown>) => ({ name: 't', type: 'amqp', url: 'amqps://u:p@mq.example/shop', ...more }) as never;
    expect(amqpSampler.production(t({ publish: { routingKey: 'q' } })).changesData).toBe(true);
    expect(amqpSampler.production(t({ purge: 'q' }))).toEqual({ action: 'AMQP queue emptied by "t"', changesData: true });
    expect(amqpSampler.production(t({ get: { queue: 'q' } })).changesData).toBe(true);
    expect(amqpSampler.production(t({ get: { queue: 'q', ack: false } })).changesData).toBe(false);
    // a declaration makes things, unless it only asks (passive)
    expect(amqpSampler.production(t({ declare: { queue: { name: 'q' } } })).changesData).toBe(true);
    expect(amqpSampler.production(t({ declare: { exchange: { name: 'e' } } })).changesData).toBe(true);
    expect(amqpSampler.production(t({ declare: { queue: { name: 'q', passive: true }, exchange: { name: 'e', passive: true } } })).changesData).toBe(false);
    expect(amqpSampler.production(t({ declare: { queue: { name: 'q', passive: true }, bind: { exchange: 'e' } } })).changesData).toBe(true);
    expect(amqpSampler.production(t({ declare: { queue: { name: 'q', passive: true } }, get: { ack: false } })).changesData).toBe(false);
    expect(amqpSampler.targets(t({}), (x) => x)).toEqual(['http://mq.example:5671']);
    expect(amqpSampler.targets({ name: 't', type: 'amqp', url: '{{u}}' } as never, () => 'amqp://[::1]')).toEqual(['http://[::1]:5672']);
    expect(amqpSampler.targets({ name: 't', type: 'amqp', url: 'nonsense' } as never, (x) => x)).toEqual([]);
  });
});

describe('the bytes of AMQP 0-9-1', () => {
  it('writes a method frame byte for byte', () => {
    // Queue.Purge on channel 1: class 50, method 30, reserved short, the queue as a short string, no-wait bit
    expect(methodFrame(1, M.queuePurge, (w) => w.short(0).shortstr('q1').bits(false)).toString('hex')).toBe('01' + '0001' + '0000000a' + '0032' + '001e' + '0000' + '027131' + '00' + 'ce');
    // flags of one byte: the first in the lowest bit
    expect(new AmqpWriter().bits(false, true, false, true).done()).toEqual(Buffer.from([0b1010]));
    expect(() => new AmqpWriter().shortstr('x'.repeat(256))).toThrow(/255 bytes/);
  });
  it('writes a field table byte for byte and reads it back', () => {
    const at = new Date(1_700_000_000_000);
    const t = { s: 'hi', n: 7, big: 2 ** 40, neg: -1, f: 1.5, yes: true, none: null, at, bin: Buffer.from([1, 2]), list: [1, 'a'], sub: { k: 'v' } };
    const bytes = new AmqpWriter().table(t).done();
    const expected = cat(
      field('s', 'S', lstr('hi')),
      field('n', 'I', u32(7)),
      field('big', 'l', u64(2 ** 40)),
      field('neg', 'I', Buffer.from('ffffffff', 'hex')),
      field('f', 'd', Buffer.from('3ff8000000000000', 'hex')),
      field('yes', 't', u8(1)),
      field('none', 'V', Buffer.alloc(0)),
      field('at', 'T', u64(1_700_000_000)),
      field('bin', 'x', lstr(Buffer.from([1, 2]))),
      field('list', 'A', lstr(cat(Buffer.from('I'), u32(1), Buffer.from('S'), lstr('a')))),
      field('sub', 'F', table(field('k', 'S', lstr('v')))),
    );
    expect(bytes.toString('hex')).toBe(lstr(expected).toString('hex'));
    expect(new AmqpReader(bytes).table()).toEqual(t);
    // the types only a broker writes: 8-, 16- and 32-bit numbers with and without a sign, a float, a decimal
    const more = table(
      field('b', 'b', u8(0xff)),
      field('B', 'B', u8(0xff)),
      field('s', 's', u16(0xfffe)),
      field('u', 'u', u16(0xfffe)),
      field('i', 'i', u32(0xffffffff)),
      field('f', 'f', Buffer.from('3fc00000', 'hex')),
      field('D', 'D', cat(u8(2), u32(1250))),
    );
    expect(new AmqpReader(more).table()).toEqual({ b: -1, B: 255, s: -2, u: 65534, i: 4294967295, f: 1.5, D: 12.5 });
    expect(() => new AmqpReader(table(field('q', '?', Buffer.alloc(0)))).table()).toThrow(/type "\?"/);
    expect(tableToJson({ at, bin: Buffer.from([1, 2]), big: 2n ** 70n, list: [at] })).toEqual({
      at: '2023-11-14T22:13:20.000Z',
      bin: 'AQI=',
      big: '1180591620717411303424',
      list: ['2023-11-14T22:13:20.000Z'],
    });
  });
  it('writes the header of a message with a flag for every property that is there', () => {
    const f = contentHeaderFrame(1, 5, { contentType: 'text/plain', deliveryMode: 2, messageId: 'm1' });
    // class 60, weight 0, size 5, flags content-type | delivery-mode | message-id, then the three values
    expect(f.subarray(7, f.length - 1).toString('hex')).toBe('003c' + '0000' + '0000000000000005' + '9080' + sstr('text/plain').toString('hex') + '02' + sstr('m1').toString('hex'));
    expect(readContentHeader(f.subarray(7, f.length - 1))).toEqual({ classId: 60, bodySize: 5, properties: { contentType: 'text/plain', deliveryMode: 2, messageId: 'm1' } });
  });
  it('splits a body so that no frame is longer than the frame size', () => {
    const frames = bodyFrames(1, Buffer.alloc(250, 7), 108);
    expect(frames.map((f) => f.length)).toEqual([108, 108, 58]);
    expect(frames.every((f) => f[0] === 3 && f[f.length - 1] === 0xce)).toBe(true);
    expect(bodyFrames(1, Buffer.alloc(0), 108)).toEqual([]);
  });
});

describe('amqp steps against a broker', () => {
  it('publishes with a confirmation: the handshake, the message and the clean end are what the protocol asks', async () => {
    const b = await broker();
    const r = await run(
      {
        url: `amqp://{{user}}:{{pass}}@127.0.0.1:${b.port}/shop`,
        publish: {
          exchange: 'shop',
          routingKey: 'order.placed',
          body: { id: '{{id}}', note: 'héllo' },
          properties: {
            correlationId: 'c-{{id}}',
            replyTo: 'answers',
            messageId: 'm-1',
            type: 'order',
            expiration: 60000,
            persistent: true,
            headers: { source: 'test', tries: 2, deep: { ok: true } },
          },
          confirm: true,
        },
      },
      { user: 'app', pass: 'secret-pw', id: '7' },
    );
    const s = b.last();
    expect(s.header).toEqual(Buffer.from('AMQP\x00\x00\x09\x01', 'latin1'));
    expect(names(s)).toEqual(['10.11', '10.31', '10.40', '20.10', '85.10', '60.40', '20.40', '10.50']);
    expect(s.methods[0]).toMatchObject({ channel: 0, mechanism: 'PLAIN', response: '\0app\0secret-pw', locale: 'en_US' });
    expect((s.methods[0]!.props as Array<[string, string, unknown]>).find((p) => p[0] === 'product')).toEqual(['product', 'S', 'TestPion']);
    expect(s.methods[1]).toMatchObject({ channelMax: 2047, frameMax: 131072, heartbeat: 0 });
    expect(s.methods[2]).toMatchObject({ channel: 0, vhost: 'shop' });
    expect(s.methods[3]).toMatchObject({ channel: 1 });
    expect(s.methods[7]).toMatchObject({ channel: 0, code: 200 });
    expect(s.published).toHaveLength(1);
    const p = s.published[0]!;
    const body = JSON.stringify({ id: '7', note: 'héllo' });
    expect(p).toMatchObject({
      exchange: 'shop',
      routingKey: 'order.placed',
      mandatory: false,
      bodySize: Buffer.byteLength(body),
      flags: 0x8000 | 0x2000 | 0x1000 | 0x0400 | 0x0200 | 0x0100 | 0x0080 | 0x0020,
    });
    expect(p.body.toString()).toBe(body);
    expect(p.props).toEqual({
      'content-type': 'application/json',
      headers: [
        ['source', 'S', 'test'],
        ['tries', 'I', 2],
        ['deep', 'F', [['ok', 't', true]]],
      ],
      'delivery-mode': 2,
      'correlation-id': 'c-7',
      'reply-to': 'answers',
      expiration: '60000',
      'message-id': 'm-1',
      type: 'order',
    });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ published: true, confirmed: true });
    expect(r.checks).toBeUndefined();
    expect(r.metadata).toMatchObject({ broker: `amqp://127.0.0.1:${b.port}/shop`, vhost: 'shop', operation: 'publish', server: 'FakeMQ 1.0' });
    expect(r.input).toContain('publish to exchange shop with order.placed');
    // the password is in nothing that is kept
    expect(JSON.stringify(r)).not.toContain('secret-pw');
  });

  it('splits a long body into frames of the size the broker asked for', async () => {
    const b = await broker({ frameMax: 4096 });
    const text = Array.from({ length: 1000 }, (_x, i) => `line ${i} `)
      .join('')
      .padEnd(10_000, '.');
    const r = await run({ url: `amqp://127.0.0.1:${b.port}`, publish: { routingKey: 'big', body: text } });
    const s = b.last();
    expect(s.methods[1]).toMatchObject({ frameMax: 4096 });
    expect(s.methods[2]).toMatchObject({ vhost: '/' });
    // without a user: guest / guest
    expect(s.methods[0]).toMatchObject({ response: '\0guest\0guest' });
    const p = s.published[0]!;
    expect(p.frameLengths).toEqual([4096, 4096, 10_000 - 2 * 4088 + 8]);
    expect(p.body.toString()).toBe(text);
    expect(p).toMatchObject({ exchange: '', routingKey: 'big', bodySize: 10_000, flags: 0 });
    expect(r.ctx.body).toEqual({ published: true });
    expect(r.metadata).toMatchObject({ frameMax: 4096 });
    // no confirmation was asked for
    expect(names(s)).not.toContain('85.10');
  });

  it('a message nobody takes (mandatory) and a message the broker refuses fail the step', async () => {
    const b = await broker();
    const back = await run({ url: `amqp://127.0.0.1:${b.port}`, publish: { exchange: 'shop', routingKey: 'nowhere', body: 'x', mandatory: true } });
    expect(b.last().published[0]).toMatchObject({ mandatory: true });
    expect(back.ctx.body).toEqual({ published: true, returned: { code: 312, text: 'NO_ROUTE' } });
    expect(back.checks).toEqual([expect.objectContaining({ passed: false, message: expect.stringMatching(/gave the message back: 312 NO_ROUTE/) })]);
    // with a confirmation the message comes back before the Basic.Ack
    const both = await run({ url: `amqp://127.0.0.1:${b.port}`, publish: { routingKey: 'nowhere', body: 'x', mandatory: true, confirm: true } });
    expect(both.ctx.body).toEqual({ published: true, confirmed: true, returned: { code: 312, text: 'NO_ROUTE' } });
    const n = await broker({ nack: true });
    const refused = await run({ url: `amqp://127.0.0.1:${n.port}`, publish: { routingKey: 'q', body: '', confirm: true } });
    expect(refused.ctx.body).toEqual({ published: true, confirmed: false });
    expect(refused.checks?.[0]).toMatchObject({ passed: false, message: expect.stringMatching(/Basic\.Nack/) });
    // an empty body has no body frame
    expect(n.last().published[0]).toMatchObject({ bodySize: 0, frameLengths: [] });
  });

  it('declares, then reads messages and takes them off the queue', async () => {
    const b = await broker({
      queues: { orders: [{ body: Buffer.from('{"id":7,"items":["a","b"]}') }, { body: Buffer.from('plain text'), redelivered: true, plain: true }, { body: Buffer.from('a third') }] },
    });
    const r = await run({
      url: `amqp://127.0.0.1:${b.port}/%2f`,
      declare: {
        exchange: { name: 'shop', type: 'topic', durable: true },
        queue: { name: 'orders', durable: true, arguments: { 'x-message-ttl': 60000 } },
        bind: { exchange: 'shop', routingKey: 'order.*' },
      },
      get: { messages: 2 },
    });
    const s = b.last();
    // (the consumer is ended before the messages are acknowledged: the broker sends no more in between)
    expect(names(s)).toEqual(['10.11', '10.31', '10.40', '20.10', '40.10', '50.10', '50.20', '60.10', '60.20', '60.30', '60.80', '20.40', '10.50']);
    expect(s.methods[2]).toMatchObject({ vhost: '/' });
    expect(s.methods[4]).toMatchObject({ exchange: 'shop', type: 'topic', passive: false, durable: true, autoDelete: false });
    expect(s.methods[5]).toMatchObject({ queue: 'orders', passive: false, durable: true, exclusive: false, autoDelete: false, args: [['x-message-ttl', 'I', 60000]] });
    // the binding and the reading use the queue that was declared
    expect(s.methods[6]).toMatchObject({ queue: 'orders', exchange: 'shop', routingKey: 'order.*' });
    expect(s.methods[7]).toMatchObject({ prefetchSize: 0, prefetchCount: 2 });
    expect(s.methods[8]).toMatchObject({ queue: 'orders', noAck: false });
    // one acknowledgement for both
    expect(s.methods[9]).toMatchObject({ tag: 'ctag-1' });
    expect(s.methods[10]).toMatchObject({ deliveryTag: 2, multiple: true });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({
      queue: { name: 'orders', messageCount: 3, consumerCount: 1 },
      messages: [
        {
          body: '{"id":7,"items":["a","b"]}',
          json: { id: 7, items: ['a', 'b'] },
          bytes: 26,
          exchange: 'shop',
          routingKey: 'order.1',
          redelivered: false,
          properties: {
            contentType: 'application/json',
            correlationId: 'c-1',
            persistent: true,
            headers: { str: 'text', short: -2, int: 7, long: 2 ** 40, yes: true, dbl: 1.5, at: '2023-11-14T22:13:20.000Z', list: [1, 'a'], nested: { nothing: null }, bin: '3q0=', none: null },
          },
        },
        { body: 'plain text', bytes: 10, exchange: 'shop', routingKey: 'order.2', redelivered: true, properties: {} },
      ],
    });
    expect(r.metadata).toMatchObject({ operation: 'get', messages: 2 });
  });

  it('leaves the messages in the queue with ack: false, and takes what came within forMs', async () => {
    const b = await broker({ queues: { orders: [{ body: Buffer.from('one') }] } });
    const r = await run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'orders', messages: 3, ack: false, forMs: 300 } });
    expect((r.ctx.body as { messages: unknown[] }).messages).toHaveLength(1);
    expect(names(b.last())).not.toContain('60.80');
    expect(names(b.last()).slice(-3)).toEqual(['60.30', '20.40', '10.50']);
    const none = await run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'empty', forMs: 100 } });
    expect(none.ctx.body).toEqual({ messages: [] });
    expect(none.ctx.status).toBe(200);
    expect(names(b.last())).not.toContain('60.80');
  });

  it('without forMs a message that does not come is a timeout', async () => {
    const b = await broker();
    await expect(run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'empty' }, timeoutMs: 400 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not send a message on empty within 400 ms/),
    });
  });

  it('purges a queue, and a declaration alone gives the counts of the queue', async () => {
    const b = await broker();
    const r = await run({ url: `amqp://127.0.0.1:${b.port}`, purge: '{{q}}' }, { q: 'orders' });
    expect(b.last().methods.find((m) => m.name === '50.30')).toMatchObject({ queue: 'orders' });
    expect(r.ctx.body).toEqual({ purged: 5 });
    const d = await run({ url: `amqp://127.0.0.1:${b.port}`, declare: { queue: { exclusive: true, autoDelete: true } } });
    expect(b.last().methods.find((m) => m.name === '50.10')).toMatchObject({ queue: '', exclusive: true, autoDelete: true, durable: false });
    expect(d.ctx.body).toEqual({ queue: { name: 'amq.gen-1', messageCount: 3, consumerCount: 1 } });
    expect(d.input).toContain('declare queue amq.gen-1');
  });

  it('a channel the broker closes is a failed step with the code and the text, and the connection is still closed cleanly', async () => {
    const b = await broker();
    const r = await run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'missing' } });
    expect(r.ctx.status).toBe(404);
    expect(r.ctx.body).toEqual({ error: { code: 404, text: "NOT_FOUND - no queue 'missing' in vhost '/'", scope: 'channel', classId: 60, methodId: 20 } });
    expect(r.checks).toEqual([expect.objectContaining({ passed: false, message: expect.stringMatching(/closed the channel: 404 NOT_FOUND.*declare:/) })]);
    expect(names(b.last()).slice(-2)).toEqual(['20.41', '10.50']);
    const f = await run({ url: `amqp://127.0.0.1:${b.port}`, purge: 'forbidden' });
    expect(f.ctx.status).toBe(403);
    expect(f.checks?.[0]?.message).toMatch(/403 ACCESS_REFUSED/);
    const p = await run({ url: `amqp://127.0.0.1:${b.port}`, declare: { queue: { name: 'missing', passive: true } }, publish: { routingKey: 'missing', body: 'x' } });
    expect(p.ctx.body).toMatchObject({ error: { code: 404, classId: 50, methodId: 10 } });
    expect(b.last().methods.find((m) => m.name === '50.10')).toMatchObject({ passive: true });
    expect(b.last().published).toEqual([]);
  });

  it('a connection the broker closes is a failed step too, without the password in it', async () => {
    const b = await broker({ refuseLogin: true });
    const r = await run({ url: `amqp://app@127.0.0.1:${b.port}`, password: '{{pw}}', purge: 'q' }, { pw: 'p@ss/word' });
    expect(b.last().methods[0]).toMatchObject({ response: '\0app\0p@ss/word' });
    expect(r.ctx.status).toBe(403);
    expect(r.ctx.body).toMatchObject({ error: { code: 403, scope: 'connection' } });
    expect(JSON.stringify(r)).not.toContain('p@ss/word');
    expect(JSON.stringify(r)).toContain('login refused for app /');
    // the Close-Ok went out before the connection ended
    await waitFor(() => names(b.last()).length === 2, 5000, 'the Close-Ok');
    expect(names(b.last())).toEqual(['10.11', '10.51']);
    const v = await broker();
    const bad = await run({ url: `amqp://127.0.0.1:${v.port}/nope`, purge: 'q' });
    expect(bad.checks?.[0]?.message).toMatch(/530 NOT_ALLOWED.*virtual host/);
  });

  it('says what went wrong when the other side is silent, gone, or not an AMQP 0-9-1 broker', async () => {
    const silent = await broker({ silent: true });
    await expect(run({ url: `amqp://u:secret-pw@127.0.0.1:${silent.port}`, purge: 'q', timeoutMs: 300 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not send Connection\.Start within 300 ms/),
    });
    const other = await broker({ otherVersion: true });
    await expect(run({ url: `amqp://127.0.0.1:${other.port}`, purge: 'q' })).rejects.toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/does not speak AMQP 0-9-1 \(it offers AMQP 0\.1\.0\.0\)/),
    });
    const drop = await broker({ dropLogin: true });
    await expect(run({ url: `amqp://u:secret-pw@127.0.0.1:${drop.port}`, purge: 'q' })).rejects.toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/closed the connection while the step waited for Connection\.Tune \(a wrong user or password\?\)/),
    });
    // nothing listens there
    const gone = await broker();
    const port = gone.port;
    await new Promise((ok) => servers.pop()!.close(ok));
    const err = await run({ url: `amqp://u:secret-pw@127.0.0.1:${port}`, purge: 'q' }).catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'NetworkError' });
    expect((err as Error).message).not.toContain('secret-pw');
    await expect(run({ url: '{{u}}', purge: 'q' }, { u: 'redis://x' })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/must begin with amqp:\/\/ or amqps:\/\//),
    });
  });

  it('stops when the run is cancelled', async () => {
    const b = await broker();
    const c = new AbortController();
    const p = run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'empty' } }, {}, c.signal);
    setTimeout(() => c.abort(), 150);
    await expect(p).rejects.toMatchObject({ kind: 'CancelledError' });
  });

  it('does not repeat a password with a / in it when the url cannot be read', async () => {
    const err = await run({ url: '{{u}}', purge: 'q' }, { u: 'amqp://app:Zm9v/YmFy@mq.example:5672' }).catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/is not amqp:\/\/user:password@host:5672\/vhost: amqp:\/\/mq\.example:5672/) });
    expect((err as Error).message).not.toMatch(/Zm9v|YmFy/);
  });

  it('refuses a message the broker says is larger than the step keeps in memory', async () => {
    const b = await broker({ queues: { huge: [{ body: Buffer.from('a few bytes'), plain: true, claims: 2 ** 40 }] } });
    await expect(run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'huge' } })).rejects.toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/sent a message of 1099511627776 bytes, more than the 67108864 this step takes/),
    });
  });

  it('a forMs that is not shorter than the time limit of the step is refused before anything is sent', async () => {
    const b = await broker();
    await expect(run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'q', forMs: 500 }, timeoutMs: 400 })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: 'get.forMs of "t" is 500 ms, but the step may take 400 ms at most: raise timeoutMs above forMs',
    });
    expect(b.seen).toHaveLength(0);
  });

  it('masks a password that was written, not the guest nobody wrote', async () => {
    const b = await broker();
    const svc = fakeServices({ timeoutMs: 4000 });
    const go = (raw: Record<string, unknown>) => amqpSampler.run({ name: 't', type: 'amqp', ...amqpSampler.read(raw, WHERE) } as never, svc.vars, svc, span as never, new AbortController().signal);
    await go({ url: `amqp://127.0.0.1:${b.port}`, purge: 'q' });
    expect(svc.redactor.redactString('a guest came')).toBe('a guest came');
    await go({ url: `amqp://app:written-pw@127.0.0.1:${b.port}`, purge: 'q' });
    expect(svc.redactor.redactString('it said written-pw')).not.toContain('written-pw');
  });

  it("sends heartbeats when the broker asks for them, and answers the broker's", async () => {
    const b = await broker({ heartbeat: 1, beat: true });
    const r = await run({ url: `amqp://127.0.0.1:${b.port}`, get: { queue: 'empty', forMs: 1300 } });
    expect(b.last().methods[1]).toMatchObject({ heartbeat: 1 });
    // one in answer to the broker's, and one every half second of its own
    expect(b.last().heartbeats).toBeGreaterThanOrEqual(2);
    expect(r.ctx.body).toEqual({ messages: [] });
  });
});

describe('the connection of an amqp step', () => {
  it('looks its host up through the network policy (the answer the policy checked is the one it connects to)', async () => {
    const asked: string[] = [];
    setDnsResolverForTests((host, options, cb) => {
      asked.push(host);
      if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }] as never);
      else cb(null, '127.0.0.1', 4);
    });
    try {
      const b = await broker();
      const r = await run({ url: `amqp://mq.internal.test:${b.port}`, purge: 'q' });
      expect(asked).toContain('mq.internal.test');
      expect(r.ctx.body).toEqual({ purged: 5 });
    } finally {
      setDnsResolverForTests();
    }
  });
});
