/**
 * JetStream of the NATS step (samplers/nats.ts): a publish that the stream confirms, and messages read from a stream.
 *
 *   publish: { subject: orders.new, data: { id: 7 }, jetstream: true }      # body { published: true, stream, seq }
 *   consume: { stream: ORDERS, subject: "orders.>", from: all, messages: 2 }  # body { stream, messages: [{ …, seq }] }
 *   consume: { stream: ORDERS, consumer: billing, messages: 1 }              # one of yours: what it hands out is acknowledged
 *
 * JetStream is requests and replies over core NATS ($JS.API…): this file knows their subjects and JSON, nats.ts the
 * connection. Without `consumer` the step makes one of its own for the time of the step (it acknowledges nothing, so no
 * other reader misses a message) and deletes it at the end.
 */
import { ApsError } from '../errors.js';

export interface NatsConsume {
  stream?: string;
  subject?: string;
  consumer?: string;
  /** Where an own consumer starts: all (default), new, last, a sequence number or a time (ISO). */
  from?: string;
  messages?: number;
  forMs?: number;
  /** With `consumer`: false leaves the messages to be handed out again. */
  ack?: boolean;
  domain?: string;
}

/** A message as nats.ts read it. */
export interface JsMessage {
  subject: string;
  data: Buffer;
  replyTo?: string;
  status?: number;
  description?: string;
}

/** The connection as this file needs it. `next`: the next message for the step's inbox, or undefined when `forMs` is over. */
export interface JsWire {
  inbox: string;
  send(subject: string, data: Buffer, replyTo?: string): void;
  next(): Promise<JsMessage | undefined>;
  waiting(what: string): void;
}

/** JetStream said no: the step fails with its words, like a refusal of any server. */
export class JsRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const has = (v: unknown) => v !== undefined && v !== null;
const nameOk = (s: string) => /^[^\s.*>/\\]+$/.test(s);
const MAX_BATCH = 256;
const NS = 1_000_000;

/** What the reply of the API says: its JSON, or a refusal. */
function answerOf(m: JsMessage, what: string, nobody: string): Record<string, unknown> {
  if (m.status === 503 && !m.data.length) throw new JsRefused(503, nobody);
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(m.data.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new JsRefused(502, `${what}: the answer is not one of JetStream's (${JSON.stringify(m.data.toString('utf8').slice(0, 80))})`);
  }
  const e = j?.error as { code?: number; description?: string } | undefined;
  if (e) throw new JsRefused(Number(e.code) || 500, `${what}: ${e.description ?? 'refused'}`);
  return j;
}

/** The confirmation of a publish: the stream that stored the message, and its number there. */
export function readPubAck(m: JsMessage, subject: string): Record<string, unknown> {
  const j = answerOf(
    m,
    `The message on "${subject}" was not stored`,
    `No stream stores "${subject}" (the server said 503, no responders): make a stream that takes this subject, or turn JetStream on`,
  );
  if (typeof j.stream !== 'string' || typeof j.seq !== 'number') throw new JsRefused(502, `Something that is not a stream answered the publish on "${subject}"`);
  return { stream: j.stream, seq: j.seq, ...(j.duplicate === true ? { duplicate: true } : {}), ...(typeof j.domain === 'string' ? { domain: j.domain } : {}) };
}

/** What the acknowledge subject of a delivered message says about it ($JS.ACK.…, with or without a domain). */
export function jsMetadata(replyTo: string | undefined): { seq: number; delivered: number; time?: string; pending: number } | undefined {
  const t = replyTo?.split('.') ?? [];
  if (t[0] !== '$JS' || t[1] !== 'ACK' || (t.length !== 9 && t.length < 11)) return undefined;
  const at = t.length === 9 ? 4 : 6; // (the long form names a domain and an account first)
  const [delivered, seq, , ns, pending] = t.slice(at).map(Number) as [number, number, number, number, number];
  if (!Number.isFinite(seq) || !Number.isFinite(delivered)) return undefined;
  const ms = Math.floor(ns / NS);
  return { seq, delivered, ...(ms > 0 && ms < 8.64e15 ? { time: new Date(ms).toISOString() } : {}), pending: Number.isFinite(pending) ? pending : 0 };
}

function startOf(from: string | undefined): Record<string, unknown> {
  const f = (from ?? 'all').trim();
  if (f === 'all' || f === 'new' || f === 'last') return { deliver_policy: f };
  if (/^\d+$/.test(f) && Number(f) > 0) return { deliver_policy: 'by_start_sequence', opt_start_seq: Number(f) };
  const time = /^\d{4}-\d\d-\d\d/.test(f) ? new Date(f) : undefined;
  if (time && Number.isFinite(time.getTime())) return { deliver_policy: 'by_start_time', opt_start_time: time.toISOString() };
  throw new ApsError('ConfigurationError', `consume.from is all, new, last, a sequence number or a time (2026-01-31T10:00:00Z), not "${f.slice(0, 60)}"`);
}

/** Read messages of a stream. `deadline`: when the step ends (performance.now()). */
export async function consumeStream(wire: JsWire, c: NatsConsume, deadline: number): Promise<{ stream: string; consumer?: string; messages: JsMessage[] }> {
  for (const k of ['stream', 'consumer', 'domain'] as const)
    if (c[k] !== undefined && !nameOk(c[k]!))
      throw new ApsError('ConfigurationError', `consume.${k} is not a name JetStream takes once its variables are filled in (no spaces, dots, * or >): ${JSON.stringify(c[k]!.slice(0, 60))}`);
  const start = startOf(c.from);
  const api = c.domain ? `$JS.${c.domain}.API` : '$JS.API';
  let n = 0;
  const left = () => Math.max(1, Math.floor(deadline - performance.now()));
  const ask = async (path: string, body: unknown, what: string): Promise<Record<string, unknown>> => {
    wire.waiting(`answer (${what})`);
    wire.send(`${api}.${path}`, Buffer.from(body === undefined ? '' : JSON.stringify(body)), `${wire.inbox}.${++n}`);
    const m = await wire.next();
    if (!m) throw new ApsError('TimeoutError', `JetStream did not answer in time (${what})`);
    return answerOf(m, what, 'This server has no JetStream (nobody answers its API): start it with JetStream on (nats-server -js), or check consume.domain');
  };
  let stream = c.stream;
  if (!stream) {
    const r = await ask('STREAM.NAMES', { subject: c.subject }, `Finding the stream of "${c.subject}"`);
    const names = (r.streams as string[] | null | undefined) ?? [];
    if (names.length !== 1)
      throw new JsRefused(404, names.length ? `Several streams store "${c.subject}" (${names.slice(0, 5).join(', ')}): say which with consume.stream` : `No stream stores "${c.subject}"`);
    stream = names[0]!;
  }
  let consumer = c.consumer;
  if (!consumer) {
    const config = { ack_policy: 'none', ...start, replay_policy: 'instant', ...(c.subject ? { filter_subject: c.subject } : {}), inactive_threshold: (left() + 5000) * NS };
    const r = await ask(`CONSUMER.CREATE.${stream}`, { stream_name: stream, config }, `Reading the stream ${stream}`);
    consumer = String(r.name ?? '');
    if (!nameOk(consumer)) throw new JsRefused(502, `Reading the stream ${stream}: the server did not name the consumer it made`);
  }
  const want = c.messages ?? (c.forMs ? 1000 : 1);
  const got: JsMessage[] = [];
  let over = false;
  while (got.length < want && !over) {
    const batch = Math.min(want - got.length, MAX_BATCH);
    wire.waiting(`hand out ${want === 1 ? 'a message' : `${want} messages`} of the stream ${stream}`);
    const asked = performance.now();
    wire.send(`${api}.CONSUMER.MSG.NEXT.${stream}.${consumer}`, Buffer.from(JSON.stringify({ batch, expires: Math.min(left(), 30_000) * NS })), `${wire.inbox}.${++n}`);
    for (let i = 0; i < batch; i++) {
      const m = await wire.next();
      if (!m) {
        over = true;
        break;
      }
      if (m.status && !m.data.length && !jsMetadata(m.replyTo)) {
        if (m.status === 100)
          i--; // a heartbeat
        else if (m.status === 404 || m.status === 408) {
          // nothing (more) yet: pull again, not in a tight loop when the server says so at once
          if (performance.now() - asked < 100) await new Promise((ok) => setTimeout(ok, 100));
          break;
        } else if (m.status === 503) throw new JsRefused(503, `The stream ${stream} has no consumer "${consumer}" to pull from (the server said 503, no responders)`);
        else throw new JsRefused(m.status, `The consumer "${consumer}" of ${stream} refused: ${m.description ?? m.status}`);
        continue;
      }
      got.push(m);
      if (c.consumer && c.ack !== false && m.replyTo) wire.send(m.replyTo, Buffer.from('+ACK'));
    }
  }
  // an own consumer goes with the step (the server removes it by itself later when this is not read any more)
  if (!c.consumer) wire.send(`${api}.CONSUMER.DELETE.${stream}.${consumer}`, Buffer.alloc(0), `${wire.inbox}.gone`);
  return { stream, ...(c.consumer ? { consumer: c.consumer } : {}), messages: got };
}

/** `consume:` of a step, checked. */
export function readConsume(raw: unknown, where: string, limits: { messages: number }): NatsConsume {
  if (typeof raw !== 'object' || !raw || Array.isArray(raw)) throw new ApsError('ConfigurationError', `consume: is { stream, subject, consumer, from, messages, forMs, ack, domain } ${where}`);
  const o = raw as Record<string, unknown>;
  const known = ['stream', 'subject', 'consumer', 'from', 'messages', 'forMs', 'ack', 'domain'];
  const unknown = Object.keys(o).filter((k) => !known.includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `consume: has ${known.join(', ')}, not ${unknown.join(', ')} ${where}`);
  const out: NatsConsume = {};
  for (const k of ['stream', 'subject', 'consumer', 'domain'] as const) {
    if (!has(o[k])) continue;
    const v = String(o[k]).trim();
    if (!v || (k !== 'subject' && !/\{\{/.test(v) && !nameOk(v))) throw new ApsError('ConfigurationError', `consume.${k} is a name (no spaces, dots, * or >), not "${v.slice(0, 60)}" ${where}`);
    out[k] = v;
  }
  if (!out.stream && !out.subject) throw new ApsError('ConfigurationError', `consume: needs stream: (or a subject, and its stream is looked up) ${where}`);
  if (has(o.from)) {
    // (YAML reads an unquoted time as a date)
    out.from = o.from instanceof Date ? o.from.toISOString() : String(o.from);
    if (out.consumer) throw new ApsError('ConfigurationError', `consume.from says where the step's own consumer starts: "${out.consumer}" goes on where it is ${where}`);
    if (!/\{\{/.test(out.from)) startOf(out.from);
  }
  if (out.consumer && out.subject && out.stream) throw new ApsError('ConfigurationError', `consume.subject filters the step's own consumer: "${out.consumer}" has its own filter ${where}`);
  if (has(o.ack)) {
    if (!out.consumer) throw new ApsError('ConfigurationError', `consume.ack is for a consumer of yours (consumer:): the step's own acknowledges nothing ${where}`);
    out.ack = o.ack !== false && o.ack !== 'false';
  }
  const messages = has(o.messages) ? Number(o.messages) : undefined;
  if (messages !== undefined && (!Number.isInteger(messages) || messages < 1 || messages > limits.messages))
    throw new ApsError('ConfigurationError', `consume.messages is how many messages to read (1 to ${limits.messages}) ${where}`);
  const forMs = has(o.forMs) ? Number(o.forMs) : undefined;
  if (forMs !== undefined && (!Number.isFinite(forMs) || forMs < 1 || forMs > 3_600_000))
    throw new ApsError('ConfigurationError', `consume.forMs is how long to read, in milliseconds (1 to 3600000) ${where}`);
  return { ...out, ...(messages ? { messages } : {}), ...(forMs ? { forMs } : {}) };
}
