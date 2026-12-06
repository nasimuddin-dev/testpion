/**
 * The bytes of AMQP 0-9-1 (RabbitMQ): frames, the values of a method, field tables, the header of a message.
 * Nothing here opens a connection: amqp.ts does.
 *
 * A frame is: type (1 byte), channel (2), size (4), the payload, and the end mark 0xCE.
 * A method payload is: class (2), method (2), then its values in the order the protocol gives.
 */
import { ApsError } from '../errors.js';

export const FRAME_METHOD = 1;
export const FRAME_HEADER = 2;
export const FRAME_BODY = 3;
export const FRAME_HEARTBEAT = 8;
export const FRAME_END = 0xce;
/** What a client sends first: "AMQP" 0 0 9 1. */
export const PROTOCOL_HEADER = Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 0, 9, 1]);
/** A frame without its payload: 7 bytes before it, the end mark after it. */
export const FRAME_OVERHEAD = 8;

/** Classes and methods, as `class << 16 | method`. */
export const M = {
  connectionStart: (10 << 16) | 10,
  connectionStartOk: (10 << 16) | 11,
  connectionTune: (10 << 16) | 30,
  connectionTuneOk: (10 << 16) | 31,
  connectionOpen: (10 << 16) | 40,
  connectionOpenOk: (10 << 16) | 41,
  connectionClose: (10 << 16) | 50,
  connectionCloseOk: (10 << 16) | 51,
  channelOpen: (20 << 16) | 10,
  channelOpenOk: (20 << 16) | 11,
  channelClose: (20 << 16) | 40,
  channelCloseOk: (20 << 16) | 41,
  exchangeDeclare: (40 << 16) | 10,
  exchangeDeclareOk: (40 << 16) | 11,
  queueDeclare: (50 << 16) | 10,
  queueDeclareOk: (50 << 16) | 11,
  queueBind: (50 << 16) | 20,
  queueBindOk: (50 << 16) | 21,
  queuePurge: (50 << 16) | 30,
  queuePurgeOk: (50 << 16) | 31,
  basicQos: (60 << 16) | 10,
  basicQosOk: (60 << 16) | 11,
  basicConsume: (60 << 16) | 20,
  basicConsumeOk: (60 << 16) | 21,
  basicCancel: (60 << 16) | 30,
  basicCancelOk: (60 << 16) | 31,
  basicPublish: (60 << 16) | 40,
  basicReturn: (60 << 16) | 50,
  basicDeliver: (60 << 16) | 60,
  basicAck: (60 << 16) | 80,
  basicNack: (60 << 16) | 120,
  confirmSelect: (85 << 16) | 10,
  confirmSelectOk: (85 << 16) | 11,
} as const;

/** A value of a field table. Read back: a byte array is a Buffer, a timestamp a Date, a 64-bit number a number when it fits. */
export type AmqpValue = null | undefined | boolean | number | bigint | string | Buffer | Date | AmqpValue[] | { [key: string]: AmqpValue };
export type AmqpTable = Record<string, AmqpValue>;

/** The properties of a message (class basic), in the order of their flag bits (15 down to 2). */
export interface AmqpProperties {
  contentType?: string;
  contentEncoding?: string;
  headers?: AmqpTable;
  /** 1: kept in memory, 2: written to disk (persistent). */
  deliveryMode?: number;
  priority?: number;
  correlationId?: string;
  replyTo?: string;
  /** Milliseconds, as text. */
  expiration?: string;
  messageId?: string;
  /** Seconds since 1970. */
  timestamp?: number;
  type?: string;
  userId?: string;
  appId?: string;
  clusterId?: string;
}

/** Writes the values of a method one after the other. */
export class AmqpWriter {
  private parts: Buffer[] = [];

  octet(n: number): this {
    this.parts.push(Buffer.from([n & 0xff]));
    return this;
  }
  short(n: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n & 0xffff);
    this.parts.push(b);
    return this;
  }
  long(n: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0);
    this.parts.push(b);
    return this;
  }
  longlong(n: number | bigint): this {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt.asUintN(64, BigInt(n)));
    this.parts.push(b);
    return this;
  }
  /** A text of at most 255 bytes, its length in one byte before it. */
  shortstr(s: string): this {
    const b = Buffer.from(s, 'utf8');
    if (b.length > 255) throw new ApsError('ConfigurationError', `"${s.slice(0, 40)}…" is longer than the 255 bytes AMQP allows for a name or a property`);
    this.parts.push(Buffer.from([b.length]), b);
    return this;
  }
  /** A text or bytes of any length, the length in four bytes before it. */
  longstr(s: string | Buffer): this {
    const b = typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
    this.long(b.length);
    this.parts.push(b);
    return this;
  }
  /** Up to eight flags in one byte, the first in the lowest bit. */
  bits(...flags: boolean[]): this {
    let n = 0;
    flags.forEach((f, i) => {
      if (f) n |= 1 << i;
    });
    return this.octet(n);
  }
  table(t: AmqpTable | undefined): this {
    const w = new AmqpWriter();
    for (const [k, v] of Object.entries(t ?? {})) {
      w.shortstr(k);
      w.value(v);
    }
    return this.longstr(w.done());
  }
  /** One value of a table: its type letter, then the value. */
  value(v: AmqpValue): this {
    if (v === null || v === undefined) return this.octet(0x56); // V
    if (typeof v === 'boolean') return this.octet(0x74).octet(v ? 1 : 0); // t
    if (typeof v === 'string') return this.octet(0x53).longstr(v); // S
    if (typeof v === 'bigint') return this.octet(0x6c).longlong(v); // l
    if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff) {
        const b = Buffer.alloc(5);
        b[0] = 0x49; // I
        b.writeInt32BE(v, 1);
        this.parts.push(b);
        return this;
      }
      if (Number.isSafeInteger(v)) return this.octet(0x6c).longlong(v); // l
      const b = Buffer.alloc(9);
      b[0] = 0x64; // d
      b.writeDoubleBE(v, 1);
      this.parts.push(b);
      return this;
    }
    if (Buffer.isBuffer(v)) return this.octet(0x78).longstr(v); // x
    if (v instanceof Date) return this.octet(0x54).longlong(Math.floor(v.getTime() / 1000)); // T
    if (Array.isArray(v)) {
      const w = new AmqpWriter();
      for (const x of v) w.value(x);
      return this.octet(0x41).longstr(w.done()); // A
    }
    return this.octet(0x46).table(v); // F
  }
  raw(b: Buffer): this {
    this.parts.push(b);
    return this;
  }
  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** Reads the values of a method one after the other. Reading past the end throws (a RangeError of Buffer). */
export class AmqpReader {
  pos = 0;
  constructor(private buf: Buffer) {}

  octet(): number {
    return this.buf.readUInt8(this.pos++);
  }
  short(): number {
    const n = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return n;
  }
  long(): number {
    const n = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return n;
  }
  /** A 64-bit number without a sign: a number when it fits, else a bigint. */
  longlong(): number | bigint {
    const n = this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
  }
  private take(n: number): Buffer {
    if (this.pos + n > this.buf.length) throw new RangeError('The value is longer than the frame');
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  shortstr(): string {
    return this.take(this.octet()).toString('utf8');
  }
  longbytes(): Buffer {
    return this.take(this.long());
  }
  longstr(): string {
    return this.longbytes().toString('utf8');
  }
  /** `n` flags of one byte, the first from the lowest bit. */
  bits(n: number): boolean[] {
    const b = this.octet();
    return Array.from({ length: n }, (_x, i) => (b & (1 << i)) !== 0);
  }
  table(): AmqpTable {
    const r = new AmqpReader(this.longbytes());
    const out: AmqpTable = {};
    while (r.pos < r.buf.length) {
      const k = r.shortstr();
      out[k] = r.value();
    }
    return out;
  }
  /** One value of a table. The letters are RabbitMQ's: `s` is a 16-bit number there, not a short text. */
  value(): AmqpValue {
    const type = String.fromCharCode(this.octet());
    switch (type) {
      case 't':
        return this.octet() !== 0;
      case 'b': {
        const n = this.buf.readInt8(this.pos);
        this.pos += 1;
        return n;
      }
      case 'B':
        return this.octet();
      case 's': {
        const n = this.buf.readInt16BE(this.pos);
        this.pos += 2;
        return n;
      }
      case 'u':
        return this.short();
      case 'I': {
        const n = this.buf.readInt32BE(this.pos);
        this.pos += 4;
        return n;
      }
      case 'i':
        return this.long();
      case 'l': {
        const n = this.buf.readBigInt64BE(this.pos);
        this.pos += 8;
        return n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n;
      }
      case 'f': {
        const n = this.buf.readFloatBE(this.pos);
        this.pos += 4;
        return n;
      }
      case 'd': {
        const n = this.buf.readDoubleBE(this.pos);
        this.pos += 8;
        return n;
      }
      case 'D': {
        // a decimal: how many digits come after the point, then the digits as a 32-bit number
        const scale = this.octet();
        const n = this.buf.readInt32BE(this.pos);
        this.pos += 4;
        return n / 10 ** scale;
      }
      case 'S':
        return this.longstr();
      case 'x':
        return Buffer.from(this.longbytes());
      case 'A': {
        const r = new AmqpReader(this.longbytes());
        const out: AmqpValue[] = [];
        while (r.pos < r.buf.length) out.push(r.value());
        return out;
      }
      case 'T':
        return new Date(Number(this.buf.readBigUInt64BE((this.pos += 8) - 8)) * 1000);
      case 'F':
        return this.table();
      case 'V':
        return null;
      default:
        throw new ApsError('NetworkError', `A table of the broker has a value of the type "${type}", which cannot be read`);
    }
  }
  /** What is left. */
  rest(): Buffer {
    return this.buf.subarray(this.pos);
  }
}

/** One frame: the payload with its seven bytes before and the end mark after. */
export function frame(type: number, channel: number, payload: Buffer): Buffer {
  const b = Buffer.alloc(payload.length + FRAME_OVERHEAD);
  b[0] = type;
  b.writeUInt16BE(channel, 1);
  b.writeUInt32BE(payload.length, 3);
  payload.copy(b, 7);
  b[b.length - 1] = FRAME_END;
  return b;
}

/** A method frame: `id` is one of `M`, `build` writes its values. */
export function methodFrame(channel: number, id: number, build?: (w: AmqpWriter) => void): Buffer {
  const w = new AmqpWriter().short(id >>> 16).short(id & 0xffff);
  build?.(w);
  return frame(FRAME_METHOD, channel, w.done());
}

export const heartbeatFrame = (): Buffer => frame(FRAME_HEARTBEAT, 0, Buffer.alloc(0));

/** The first whole frame of `buf` and how many bytes it took; undefined while a part is still to come. */
export function takeFrame(buf: Buffer, maxPayload: number): { type: number; channel: number; payload: Buffer; length: number } | undefined {
  if (buf.length < 7) return undefined;
  const size = buf.readUInt32BE(3);
  if (size > maxPayload) throw new ApsError('NetworkError', `The broker sent a frame of ${size} bytes, more than the ${maxPayload} this step takes (is this an AMQP 0-9-1 port?)`);
  if (buf.length < size + FRAME_OVERHEAD) return undefined;
  if (buf[7 + size] !== FRAME_END) throw new ApsError('NetworkError', 'The broker sent a frame without its end mark (is this an AMQP 0-9-1 port?)');
  return { type: buf[0]!, channel: buf.readUInt16BE(1), payload: buf.subarray(7, 7 + size), length: size + FRAME_OVERHEAD };
}

type Prop = [key: keyof AmqpProperties, kind: 'shortstr' | 'table' | 'octet' | 'longlong'];
const PROPS: Prop[] = [
  ['contentType', 'shortstr'],
  ['contentEncoding', 'shortstr'],
  ['headers', 'table'],
  ['deliveryMode', 'octet'],
  ['priority', 'octet'],
  ['correlationId', 'shortstr'],
  ['replyTo', 'shortstr'],
  ['expiration', 'shortstr'],
  ['messageId', 'shortstr'],
  ['timestamp', 'longlong'],
  ['type', 'shortstr'],
  ['userId', 'shortstr'],
  ['appId', 'shortstr'],
  ['clusterId', 'shortstr'],
];

/** The header frame of a message: class 60, the size of the body, a flag for every property that is there, then those. */
export function contentHeaderFrame(channel: number, bodySize: number, props: AmqpProperties): Buffer {
  const values = new AmqpWriter();
  let flags = 0;
  PROPS.forEach(([key, kind], i) => {
    const v = props[key];
    if (v === undefined || v === null) return;
    flags |= 1 << (15 - i);
    if (kind === 'shortstr') values.shortstr(String(v));
    else if (kind === 'table') values.table(v as AmqpTable);
    else if (kind === 'octet') values.octet(Number(v));
    else values.longlong(Number(v));
  });
  return frame(FRAME_HEADER, channel, new AmqpWriter().short(60).short(0).longlong(bodySize).short(flags).raw(values.done()).done());
}

export function readContentHeader(payload: Buffer): { classId: number; bodySize: number; properties: AmqpProperties } {
  const r = new AmqpReader(payload);
  const classId = r.short();
  r.short(); // weight: always 0
  const bodySize = Number(r.longlong());
  const flags = r.short();
  const properties: Record<string, unknown> = {};
  PROPS.forEach(([key, kind], i) => {
    if (!(flags & (1 << (15 - i)))) return;
    properties[key] = kind === 'shortstr' ? r.shortstr() : kind === 'table' ? r.table() : kind === 'octet' ? r.octet() : Number(r.longlong());
  });
  return { classId, bodySize, properties: properties as AmqpProperties };
}

/** The body of a message as frames, none longer than the frame size agreed with the broker. An empty body has none. */
export function bodyFrames(channel: number, body: Buffer, frameMax: number): Buffer[] {
  const room = Math.max(1, frameMax - FRAME_OVERHEAD);
  const out: Buffer[] = [];
  for (let at = 0; at < body.length; at += room) out.push(frame(FRAME_BODY, channel, body.subarray(at, at + room)));
  return out;
}

/** A table as JSON: bytes as base64, a timestamp as ISO text, a number too big for JSON as text. */
export function tableToJson(v: AmqpValue): unknown {
  if (v === undefined) return null;
  if (Buffer.isBuffer(v)) return v.toString('base64');
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(tableToJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tableToJson(x)]));
  return v;
}
