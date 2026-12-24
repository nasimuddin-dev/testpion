/**
 * The Kafka step: produce one message to a topic, or read a topic until the messages asked for have come.
 *
 *   - name: Order event
 *     type: kafka
 *     brokers: "{{kafkaHost}}:9092"          # or a list; or url: kafka://a:9092,b:9092 (kafkas:// for TLS)
 *     sasl: { mechanism: scram-sha-256, username: "{{kafkaUser}}", password: "{{kafkaPassword}}" }
 *     registry: { url: "http://{{registryHost}}:8081" }     # with username + password, or token
 *     produce:
 *       topic: orders
 *       key: "{{orderId}}"
 *       value: { id: "{{orderId}}", total: 12.5 }   # text, or an object (sent as JSON)
 *       headers: { source: testpion }
 *       schema: true                                 # write it with the latest schema of orders-value (or subject:, schemaId:)
 *
 *   - name: The order was shipped
 *     type: kafka
 *     brokers: "{{kafkaHost}}:9092"
 *     consume:
 *       topic: shipments
 *       fromBeginning: true                          # without it: only messages produced after the step began to read
 *       messages: 1                                  # how many matching messages end the step (default 1)
 *       match: { jsonPath: $.orderId, equals: "{{orderId}}" }   # also key:, contains:
 *     assertions: [{ type: equals, path: "$.messages[0].json.status", expected: SHIPPED }]
 *
 * The body the checks see: `{ produced: { topic, partition, offset, schemaId? } }` or
 * `{ messages: [{ topic, partition, offset, key, value, json?, headers, schemaId?, subject? }], count }`. `value` is the
 * message as text; `json` is there when the value is JSON, or was written with a schema of the registry (then `value`
 * is that JSON as text and `schemaId` says which schema). Offsets are text, as Kafka gives them.
 *
 * A reading step waits until its messages came: up to the step's time limit (then it fails), or with `forMs:` for that
 * long (shorter than the step's time limit; then it gives what came, and a failed check when it was fewer than asked
 * for; `messages: 0` with `forMs:` collects everything). It reads in a consumer group of its own, which it leaves and
 * removes, so it never takes messages from a real consumer; `groupId:` reads in a group that is given: from where that
 * group stopped, and the group moves on past the messages the step read (not past those that came after it had enough).
 *
 * Producing changes data: a production environment asks first. Producers stay connected for a short while between
 * steps (under load the virtual users share them).
 */
import { createHash } from 'node:crypto';
import type { ConnectionOptions } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import { kafkaSocketFactory, kafkaTls, parseKafkaUrl } from '../protocols/kafka/kafka.js';
import { SchemaRegistry, decodeFramed, encodeFramed, isFramed } from '../protocols/kafka/schema-registry.js';
import { flattenHeaders } from '../util/headers.js';
import { shortId } from '../util/ids.js';
import { queryAll } from '../util/jsonpath.js';
import type { TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';

type Mechanism = 'plain' | 'scram-sha-256' | 'scram-sha-512';

export interface KafkaProduce {
  topic: string;
  key?: string;
  /** Text, or an object (sent as JSON; with a schema: written by it). `null`: a message without a value (a tombstone). */
  value: unknown;
  headers?: Record<string, string>;
  partition?: number | string;
  /** Write the value with the latest schema of this subject of the registry … */
  subject?: string;
  /** … or with the schema of this id … */
  schemaId?: number;
  /** … or (`true`) with the latest schema of `<topic>-value`. */
  schema?: boolean;
  /** Protobuf: which message of the schema (default: the first). */
  message?: string;
  messageIndex?: number[];
}

export interface KafkaConsume {
  topic: string;
  /** How many matching messages end the step (default 1; 0 with `forMs`: everything that comes). */
  messages?: number;
  /** Read for at most this long, then give what came. */
  forMs?: number;
  fromBeginning?: boolean;
  groupId?: string;
  match?: { key?: string; contains?: string; jsonPath?: string; equals?: unknown };
}

/** (`type: 'kafka'` is not in TestType yet: the step is the base of every step with its own type.) */
export type KafkaTest = Omit<TestBase, 'type'> & {
  type: 'kafka';
  /** host:9092, each may be a kafka:// or kafkas:// URL with several hosts. */
  brokers: string[];
  tls?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  clientId?: string;
  sasl?: { mechanism: Mechanism; username: string; password: string };
  registry?: { url: string; username?: string; password?: string; token?: string };
  produce?: KafkaProduce;
  consume?: KafkaConsume;
};

/** One message as the checks see it. */
export interface KafkaStepMessage {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
  value: string | null;
  json?: unknown;
  headers: Record<string, string>;
  schemaId?: number;
  subject?: string;
  /** The value was written with a schema that could not be read (the registry said no, the bytes do not fit). */
  decodeError?: string;
}

/* ------------------------------------------------------------------ the client (kafkajs, or a fake in tests) */

interface WireMessage {
  key?: Buffer | string | null;
  value: Buffer | string | null;
  headers?: Record<string, unknown>;
  partition?: number;
  offset?: string;
}
export interface KafkaProducerLike {
  connect(): Promise<void>;
  send(record: { topic: string; messages: WireMessage[] }): Promise<Array<{ partition?: number; baseOffset?: string }>>;
  disconnect(): Promise<void>;
}
export interface KafkaConsumerLike {
  connect(): Promise<void>;
  subscribe(o: { topic: string; fromBeginning: boolean }): Promise<void>;
  run(o: { autoCommit?: boolean; eachMessage: (p: { topic: string; partition: number; message: WireMessage & { offset: string } }) => Promise<void> }): Promise<void>;
  seek?(o: { topic: string; partition: number; offset: string }): void;
  /** Say where the group stands: `offset` is the next message to read. */
  commitOffsets?(positions: Array<{ topic: string; partition: number; offset: string }>): Promise<void>;
  disconnect(): Promise<void>;
  on?(event: string, listener: (e: { payload?: { error?: Error; restart?: boolean } }) => void): unknown;
  events?: Record<string, string>;
}
export interface KafkaAdminLike {
  connect(): Promise<void>;
  fetchTopicOffsets(topic: string): Promise<Array<{ partition: number; high: string }>>;
  deleteGroups?(groupIds: string[]): Promise<unknown>;
  disconnect(): Promise<void>;
}
/** What the step needs of a Kafka client. */
export interface KafkaClientLike {
  producer(o?: Record<string, unknown>): KafkaProducerLike;
  consumer(o: { groupId: string } & Record<string, unknown>): KafkaConsumerLike;
  admin?(): KafkaAdminLike;
}
export interface KafkaClientOptions {
  brokers: string[];
  tls: boolean;
  insecure: boolean;
  /** Everything of TLS (stepTls): the certificate check, the authorities, a certificate of the step's own. */
  tlsWith?: ConnectionOptions;
  sasl?: { mechanism: Mechanism; username: string; password: string };
  clientId: string;
  timeoutMs: number;
}
export type KafkaClientFactory = (o: KafkaClientOptions) => KafkaClientLike | Promise<KafkaClientLike>;

// the client library loads with the first kafka step (not at startup)
let kafkaMod: Promise<typeof import('kafkajs')> | undefined;
const kafkajs = () => (kafkaMod ??= import('kafkajs'));

const realKafkaClient: KafkaClientFactory = async (o) => {
  const { Kafka, logLevel } = await kafkajs();
  return new Kafka({
    clientId: o.clientId,
    brokers: o.brokers,
    ssl: o.tls && o.tlsWith ? o.tlsWith : kafkaTls(o.tls, o.insecure),
    sasl: o.sasl as never,
    connectionTimeout: Math.min(o.timeoutMs, 10_000),
    requestTimeout: Math.max(o.timeoutMs, 10_000),
    retry: { retries: 1, initialRetryTime: 200 },
    logLevel: logLevel.NOTHING,
    // every connection (also to the addresses the brokers advertise) goes through the network policy; under load from
    // this user's own address
    socketFactory: kafkaSocketFactory(currentSourceAddress()),
  }) as unknown as KafkaClientLike;
};

/** Where the step's Kafka client comes from. Tests put a fake producer and consumer here (`setKafkaClientFactory`). */
export const kafkaClientFactory: { create: KafkaClientFactory } = { create: realKafkaClient };

/** Replace how Kafka clients are made. Returns a function that puts the real one back (and closes what was open). */
export function setKafkaClientFactory(factory: KafkaClientFactory): () => void {
  const before = kafkaClientFactory.create;
  void closeKafkaProducers();
  kafkaClientFactory.create = factory;
  return () => {
    void closeKafkaProducers();
    kafkaClientFactory.create = before;
  };
}

/* ------------------------------------------------------------------ producers kept between steps */

interface PooledProducer {
  ready: Promise<KafkaProducerLike>;
  idle?: ReturnType<typeof setTimeout>;
}
const MAX_PRODUCERS = 20;
const PRODUCER_IDLE_MS = 2000;
const producers = new Map<string, PooledProducer>(); // bounded: connected producers by cluster and login, 20 at most, each closed after 2 s without a send

function dropProducer(key: string, entry?: PooledProducer): void {
  const p = producers.get(key);
  if (!p || (entry && p !== entry)) return;
  producers.delete(key);
  clearTimeout(p.idle);
  void p.ready.then((x) => x.disconnect()).catch(() => undefined);
}

function producerFor(key: string, o: KafkaClientOptions): PooledProducer {
  let p = producers.get(key);
  if (!p) {
    if (producers.size >= MAX_PRODUCERS) dropProducer(producers.keys().next().value!);
    const ready = Promise.resolve(kafkaClientFactory.create(o)).then(async (client) => {
      const producer = client.producer({ allowAutoTopicCreation: true });
      await producer.connect();
      return producer;
    });
    const made: PooledProducer = { ready };
    p = made;
    producers.set(key, made);
    ready.catch(() => dropProducer(key, made));
  }
  clearTimeout(p.idle);
  const entry = p;
  p.idle = setTimeout(() => dropProducer(key, entry), PRODUCER_IDLE_MS);
  (p.idle as { unref?: () => void }).unref?.();
  return p;
}

/** Disconnect the producers that are kept between steps (tests; the end of a process that wants a clean exit). */
export async function closeKafkaProducers(): Promise<void> {
  const all = [...producers.values()];
  producers.clear();
  for (const p of all) clearTimeout(p.idle);
  await Promise.all(all.map((p) => p.ready.then((x) => x.disconnect()).catch(() => undefined)));
}

const registries = new Map<string, SchemaRegistry>(); // bounded: registry clients (with the schemas they remember) by address and login, 20 at most
function registryFor(o: { url: string; username?: string; password?: string; token?: string }): SchemaRegistry {
  const key = createHash('sha256')
    .update(JSON.stringify([o.url, o.username, o.password, o.token]))
    .digest('hex');
  let r = registries.get(key);
  if (!r) {
    if (registries.size >= 20) registries.delete(registries.keys().next().value!);
    registries.set(key, (r = new SchemaRegistry(o)));
  }
  return r;
}

/* ------------------------------------------------------------------ reading the step */

const MECHANISMS: Mechanism[] = ['plain', 'scram-sha-256', 'scram-sha-512'];
const MAX_MESSAGES = 1000;
const MAX_TEXT = 256 * 1024;
const TEMPLATE = /\{\{/;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

function unknownKeys(o: Record<string, unknown>, known: string[], what: string, where: string): void {
  const unknown = Object.keys(o).filter((k) => !known.includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `${what} has ${known.join(', ')}, not ${unknown.join(', ')} ${where}`);
}

/** The broker addresses of a step (after its variables are in) and whether they are reached over TLS. */
function brokersOf(test: KafkaTest, resolve: (text: string) => string): { brokers: string[]; tls: boolean } {
  const brokers: string[] = [];
  let tls = !!test.tls;
  let login = false;
  for (const entry of test.brokers) {
    const written = resolve(entry);
    login ||= written.includes('@');
    const one = parseKafkaUrl(written);
    tls ||= one.tls;
    brokers.push(...one.brokers);
  }
  const bad = brokers.find((b) => !/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+):\d{1,5}$/.test(b));
  // (an address with user:password@ in it is not repeated, in whole or in part: a password may hold a comma or a slash)
  if (bad && login)
    throw new ApsError('ConfigurationError', `A Kafka broker is host:9092, without a user name and password before an @: those go in sasl: { mechanism, username, password } (step "${test.name}")`);
  if (bad) throw new ApsError('ConfigurationError', `A Kafka broker is host:9092, not "${bad.slice(0, 80)}" (step "${test.name}")`);
  return { brokers: [...new Set(brokers)], tls };
}

function readProduce(p: Record<string, unknown>, registry: boolean, where: string): KafkaProduce {
  unknownKeys(p, ['topic', 'key', 'value', 'headers', 'partition', 'subject', 'schemaId', 'schema', 'message', 'messageIndex'], 'produce:', where);
  if (typeof p.topic !== 'string' || !p.topic.trim()) throw new ApsError('ConfigurationError', `produce: needs topic: the topic the message goes to ${where}`);
  if (!('value' in p) || p.value === undefined) throw new ApsError('ConfigurationError', `produce: needs value: text or an object (value: null sends a message without a value) ${where}`);
  if (has(p.headers) && !isObject(p.headers)) throw new ApsError('ConfigurationError', `produce.headers is a map of names and values ${where}`);
  const partition = has(p.partition) ? (typeof p.partition === 'string' && TEMPLATE.test(p.partition) ? p.partition : Number(p.partition)) : undefined;
  if (typeof partition === 'number' && (!Number.isInteger(partition) || partition < 0)) throw new ApsError('ConfigurationError', `produce.partition is the number of a partition (0, 1 …) ${where}`);
  const schemaId = has(p.schemaId) ? Number(p.schemaId) : undefined;
  if (schemaId !== undefined && (!Number.isInteger(schemaId) || schemaId < 0))
    throw new ApsError('ConfigurationError', `produce.schemaId is the id of a schema of the registry (a whole number) ${where}`);
  if (has(p.subject) && schemaId !== undefined) throw new ApsError('ConfigurationError', `produce: has subject or schemaId, not both ${where}`);
  const schema = p.schema === true || p.schema === 'true';
  if (has(p.schema) && !schema && p.schema !== false && p.schema !== 'false')
    throw new ApsError('ConfigurationError', `produce.schema is true (write the value with the latest schema of <topic>-value); another subject goes in subject: ${where}`);
  if ((schema || has(p.subject) || schemaId !== undefined) && !registry)
    throw new ApsError('ConfigurationError', `produce: writes with a schema, so the step needs registry: { url: http://host:8081 } ${where}`);
  if (has(p.messageIndex) && !(Array.isArray(p.messageIndex) && p.messageIndex.every((n) => Number.isInteger(n) && n >= 0)))
    throw new ApsError('ConfigurationError', `produce.messageIndex is a list of numbers ([0]: the first message of the Protobuf schema) ${where}`);
  return {
    topic: p.topic.trim(),
    ...(has(p.key) ? { key: String(p.key) } : {}),
    value: p.value,
    ...(isObject(p.headers) ? { headers: Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, String(v ?? '')])) } : {}),
    ...(partition !== undefined ? { partition } : {}),
    ...(has(p.subject) ? { subject: String(p.subject) } : {}),
    ...(schemaId !== undefined ? { schemaId } : {}),
    ...(schema ? { schema: true } : {}),
    ...(has(p.message) ? { message: String(p.message) } : {}),
    ...(has(p.messageIndex) ? { messageIndex: p.messageIndex as number[] } : {}),
  };
}

function readConsume(c: Record<string, unknown>, where: string): KafkaConsume {
  unknownKeys(c, ['topic', 'messages', 'forMs', 'fromBeginning', 'groupId', 'match'], 'consume:', where);
  if (typeof c.topic !== 'string' || !c.topic.trim()) throw new ApsError('ConfigurationError', `consume: needs topic: the topic to read ${where}`);
  const messages = has(c.messages) ? Number(c.messages) : undefined;
  if (messages !== undefined && (!Number.isInteger(messages) || messages < 0 || messages > MAX_MESSAGES))
    throw new ApsError('ConfigurationError', `consume.messages is how many messages to wait for (0 to ${MAX_MESSAGES}) ${where}`);
  const forMs = has(c.forMs) ? Number(c.forMs) : undefined;
  if (forMs !== undefined && (!Number.isInteger(forMs) || forMs < 1)) throw new ApsError('ConfigurationError', `consume.forMs is how long to read, in milliseconds ${where}`);
  if (messages === 0 && forMs === undefined) throw new ApsError('ConfigurationError', `consume.messages: 0 collects everything that comes, so it needs forMs: how long to read ${where}`);
  let match: KafkaConsume['match'];
  if (has(c.match)) {
    if (!isObject(c.match)) throw new ApsError('ConfigurationError', `consume.match says which messages count: { key: … }, { contains: … } or { jsonPath: $.id, equals: … } ${where}`);
    unknownKeys(c.match, ['key', 'contains', 'jsonPath', 'equals'], 'consume.match', where);
    if (c.match.equals !== undefined && !has(c.match.jsonPath)) throw new ApsError('ConfigurationError', `consume.match.equals compares the value at jsonPath:, so it needs jsonPath: ${where}`);
    match = {
      ...(has(c.match.key) ? { key: String(c.match.key) } : {}),
      ...(has(c.match.contains) ? { contains: String(c.match.contains) } : {}),
      ...(has(c.match.jsonPath) ? { jsonPath: String(c.match.jsonPath) } : {}),
      ...(c.match.equals !== undefined ? { equals: c.match.equals } : {}),
    };
  }
  return {
    topic: c.topic.trim(),
    ...(messages !== undefined ? { messages } : {}),
    ...(forMs !== undefined ? { forMs } : {}),
    ...(c.fromBeginning === true || c.fromBeginning === 'true' ? { fromBeginning: true } : {}),
    ...(has(c.groupId) ? { groupId: String(c.groupId) } : {}),
    ...(match && Object.keys(match).length ? { match } : {}),
  };
}

/* ------------------------------------------------------------------ running it */

/** Ends whatever it races with when the step's time is up or the run is cancelled. */
function deadline(timeoutMs: number, signal: AbortSignal, late: () => string) {
  let fail!: (e: Error) => void;
  const failed = new Promise<never>((_ok, no) => (fail = no));
  failed.catch(() => undefined);
  const timer = setTimeout(() => fail(new ApsError('TimeoutError', late())), timeoutMs);
  const onAbort = () => fail(new ApsError('CancelledError', 'Cancelled'));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return {
    race: <T>(work: Promise<T>): Promise<T> => Promise.race([work, failed]),
    fail,
    done: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    },
  };
}

/** Wait for a clean-up step, but not for long (a broker that is gone must not hold the step). */
const briefly = (work: Promise<unknown> | undefined, ms = 5000): Promise<void> =>
  new Promise((ok) => {
    const t = setTimeout(ok, ms);
    void Promise.resolve(work)
      .catch(() => undefined)
      .then(() => (clearTimeout(t), ok()));
  });

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  // (a {{variable}} is text: 42 equals "42")
  return a !== null && b !== null && typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b);
};

function matches(m: KafkaStepMessage, match: KafkaConsume['match']): boolean {
  if (!match) return true;
  if (match.key !== undefined && m.key !== match.key) return false;
  if (match.contains !== undefined && !(m.value ?? '').includes(match.contains)) return false;
  if (match.jsonPath !== undefined) {
    const found = m.json === undefined ? [] : queryAll(m.json, match.jsonPath);
    if (!found.length) return false;
    if (match.equals !== undefined && !found.some((v) => sameValue(v, match.equals))) return false;
  }
  return true;
}

const text = (v: Buffer | string | null | undefined): string | null => (v === null || v === undefined ? null : typeof v === 'string' ? v : v.toString('utf8'));

async function shape(
  topic: string,
  partition: number,
  message: WireMessage & { offset: string },
  registry: SchemaRegistry | undefined,
  redact: (s: string) => string,
  signal: AbortSignal,
): Promise<KafkaStepMessage> {
  const out: KafkaStepMessage = { topic, partition, offset: String(message.offset), key: text(message.key), value: null, headers: message.headers ? flattenHeaders(message.headers) : {} };
  const raw = typeof message.value === 'string' ? Buffer.from(message.value, 'utf8') : message.value;
  if (raw === null || raw === undefined) return out;
  if (isFramed(raw)) {
    out.schemaId = raw.readUInt32BE(1);
    if (registry) {
      try {
        const decoded = (await decodeFramed(raw, registry, { signal }))!;
        const asText = JSON.stringify(decoded.value);
        out.value = asText.length > MAX_TEXT ? asText.slice(0, MAX_TEXT) : asText;
        out.json = decoded.value;
        if (decoded.subject !== undefined) out.subject = decoded.subject;
        return out;
      } catch (e) {
        if (e instanceof ApsError && e.kind === 'CancelledError') throw e;
        out.decodeError = redact((e as Error).message);
      }
    }
  }
  const all = raw.toString('utf8');
  out.value = all.length > MAX_TEXT ? all.slice(0, MAX_TEXT) : all;
  if (out.schemaId === undefined && all.length <= MAX_TEXT && /^\s*[[{]/.test(all)) {
    try {
      out.json = JSON.parse(all);
    } catch {
      // (text that only looks like JSON)
    }
  }
  return out;
}

/** An error of the client library as one the results show, with nothing secret in it. */
function kafkaError(e: unknown, shown: string, redact: (s: string) => string): ApsError {
  if (e instanceof ApsError) return new ApsError(e.kind, redact(e.message), { why: e.why, suggestions: [...e.suggestions] });
  const msg = redact((e as Error)?.message ?? String(e));
  if (/SASL|authenticat/i.test(msg))
    return new ApsError('AuthenticationError', `Kafka at ${shown} refused the login: ${msg}`, {
      suggestions: ['Check sasl: mechanism (plain, scram-sha-256, scram-sha-512), username and password.', 'A listener with SASL over TLS needs kafkas:// (or tls: true).'],
    });
  if (/does not host this topic|unknown topic/i.test(msg))
    return new ApsError('ValidationError', `Kafka at ${shown}: ${msg}`, { suggestions: ['Check the topic name; a topic that does not exist is not created by reading it.'] });
  return new ApsError('NetworkError', `Kafka at ${shown}: ${msg}`, {
    suggestions: [
      'Check the broker addresses (host:9092) and that the brokers are running and reachable.',
      'A broker that advertises an address you cannot reach (advertised.listeners) connects and then fails: ask for the external listener.',
      'TLS listeners need kafkas:// (or tls: true).',
    ],
  });
}

export const kafkaSampler: Sampler = {
  type: 'kafka',
  summary: 'kafka (produce a message, or read a topic until the messages came)',
  read(raw, where) {
    const given = raw.brokers ?? raw.broker ?? raw.url ?? raw.bootstrapServers;
    const list = (Array.isArray(given) ? given : [given]).filter((b) => has(b));
    if (!list.length || list.some((b) => typeof b !== 'string'))
      throw new ApsError('ConfigurationError', `A kafka step needs brokers: host:9092 (or a list; or url: kafka://host:9092, kafkas:// for TLS) ${where}`);
    const brokers = (list as string[]).map((b) => b.trim());
    const written = { name: 'the step', brokers } as KafkaTest;
    if (!brokers.some((b) => TEMPLATE.test(b))) {
      try {
        brokersOf(written, (t) => t);
      } catch (e) {
        throw new ApsError('ConfigurationError', `${(e as Error).message.replace(/ \(step "the step"\)$/, '')} ${where}`);
      }
    }
    let sasl: KafkaTest['sasl'];
    if (has(raw.sasl)) {
      if (!isObject(raw.sasl)) throw new ApsError('ConfigurationError', `sasl: is { mechanism: plain, username: …, password: … } ${where}`);
      unknownKeys(raw.sasl, ['mechanism', 'username', 'password'], 'sasl:', where);
      const mechanism = String(raw.sasl.mechanism ?? 'plain').toLowerCase() as Mechanism;
      if (!MECHANISMS.includes(mechanism)) throw new ApsError('ConfigurationError', `sasl.mechanism is ${MECHANISMS.join(', ')} ${where}`);
      if (!has(raw.sasl.username) || !has(raw.sasl.password)) throw new ApsError('ConfigurationError', `sasl: needs username: and password: (use {{variables}}) ${where}`);
      sasl = { mechanism, username: String(raw.sasl.username), password: String(raw.sasl.password) };
    }
    let registry: KafkaTest['registry'];
    const reg = raw.registry ?? raw.schemaRegistry;
    if (has(reg)) {
      const r = typeof reg === 'string' ? { url: reg } : reg;
      if (!isObject(r) || typeof r.url !== 'string' || !r.url.trim())
        throw new ApsError('ConfigurationError', `registry: is { url: http://host:8081 } (with username: and password:, or token:) ${where}`);
      unknownKeys(r, ['url', 'username', 'password', 'token'], 'registry:', where);
      if (!TEMPLATE.test(r.url) && !/^https?:\/\/[^\s/]+/i.test(r.url.trim()))
        throw new ApsError('ConfigurationError', `registry.url starts with http:// or https://, not "${r.url.slice(0, 60)}" ${where}`);
      if (has(r.token) && (has(r.username) || has(r.password))) throw new ApsError('ConfigurationError', `registry: has username and password, or token, not both ${where}`);
      registry = {
        url: r.url.trim(),
        ...(has(r.username) ? { username: String(r.username) } : {}),
        ...(has(r.password) ? { password: String(r.password) } : {}),
        ...(has(r.token) ? { token: String(r.token) } : {}),
      };
    }
    const produce = has(raw.produce);
    const consume = has(raw.consume);
    if (produce === consume) throw new ApsError('ConfigurationError', `A kafka step does one thing: produce: { topic, value } or consume: { topic }${produce ? ', not both' : ''} ${where}`);
    if (!isObject(produce ? raw.produce : raw.consume)) throw new ApsError('ConfigurationError', `${produce ? 'produce: is { topic, value }' : 'consume: is { topic }'} ${where}`);
    return {
      brokers,
      ...(raw.tls === true || raw.tls === 'true' ? { tls: true } : {}),
      ...readStepTls(raw, where),
      ...(has(raw.clientId) ? { clientId: String(raw.clientId) } : {}),
      ...(sasl ? { sasl } : {}),
      ...(registry ? { registry } : {}),
      ...(produce ? { produce: readProduce(raw.produce as Record<string, unknown>, !!registry, where) } : { consume: readConsume(raw.consume as Record<string, unknown>, where) }),
    };
  },
  async run(step, scope, svc, span, signal) {
    const test = step as unknown as KafkaTest;
    const redact = (s: string) => svc.redactor.redactString(s);
    const { brokers, tls } = brokersOf(test, (t) => scope.resolve(t));
    for (const b of brokers) await assertUrlAllowed(new URL(`${tls ? 'https' : 'http'}://${b}`));
    const sasl = test.sasl ? { mechanism: test.sasl.mechanism, username: scope.resolve(test.sasl.username), password: scope.resolve(test.sasl.password) } : undefined;
    svc.redactor.addSecret(sasl?.password);
    let registry: SchemaRegistry | undefined;
    if (test.registry) {
      const r = {
        url: scope.resolve(test.registry.url),
        ...(test.registry.username ? { username: scope.resolve(test.registry.username) } : {}),
        ...(test.registry.password ? { password: scope.resolve(test.registry.password) } : {}),
        ...(test.registry.token ? { token: scope.resolve(test.registry.token) } : {}),
      };
      svc.redactor.addSecret(r.password);
      svc.redactor.addSecret(r.token);
      try {
        const inUrl = new URL(r.url).password;
        if (inUrl) svc.redactor.addSecret(decodeURIComponent(inUrl));
      } catch {
        // (the registry client says what is wrong with the url)
      }
      registry = registryFor(r);
    }
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const options: KafkaClientOptions = { brokers, tls, insecure: !!test.insecure, ...(tls ? { tlsWith: stepTls(test, (t) => scope.resolve(t), svc) } : {}), ...(sasl ? { sasl } : {}), clientId: test.clientId ? scope.resolve(test.clientId) : 'testpion', timeoutMs };
    const shown = `${tls ? 'kafkas' : 'kafka'}://${brokers.join(',')}`;
    const topic = scope.resolve((test.produce ?? test.consume!).topic).trim();
    if (!topic) throw new ApsError('ConfigurationError', `The topic of "${test.name}" is empty after its variables were filled in`);
    const s = span.child(`kafka ${test.produce ? 'produce' : 'consume'} ${topic}`, 'internal', { attributes: { brokers: brokers.join(','), topic } });
    const t0 = performance.now();
    const elapsed = () => Math.round((performance.now() - t0) * 100) / 100;
    let stage = 'connect';
    let progress = '';
    const limit = deadline(timeoutMs, signal, () => (stage === 'read' ? progress : `Kafka at ${shown} did not ${stage} within ${timeoutMs} ms`));
    try {
      if (test.produce) {
        const p = test.produce;
        let value = scope.resolveDeep(p.value);
        const key = p.key !== undefined ? scope.resolve(p.key) : undefined;
        const headers = p.headers ? (scope.resolveDeep(p.headers) as Record<string, string>) : undefined;
        const partition = p.partition === undefined ? undefined : Number(typeof p.partition === 'string' ? scope.resolve(p.partition) : p.partition);
        if (partition !== undefined && (!Number.isInteger(partition) || partition < 0))
          throw new ApsError('ConfigurationError', `The partition of "${test.name}" is not a number after its variables were filled in`);
        const subject = p.subject !== undefined ? scope.resolve(p.subject) : p.schema && p.schemaId === undefined ? `${topic}-value` : undefined;
        let payload: Buffer | string | null;
        let schemaId: number | undefined;
        if (registry && (subject !== undefined || p.schemaId !== undefined)) {
          // (a value that is JSON in text, as a {{variable}} gives it, is the JSON)
          if (typeof value === 'string') {
            try {
              value = JSON.parse(value);
            } catch {
              // (plain text: for a schema that is a string)
            }
          }
          stage = 'get the schema from the registry';
          payload = await limit.race(
            encodeFramed(
              value,
              {
                ...(p.schemaId !== undefined ? { schemaId: p.schemaId } : { subject }),
                ...(p.message ? { message: p.message } : {}),
                ...(p.messageIndex ? { messageIndex: p.messageIndex } : {}),
                signal,
              },
              registry,
            ),
          );
          schemaId = payload.readUInt32BE(1);
        } else payload = value === null || value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);
        const poolKey = createHash('sha256')
          .update(JSON.stringify([brokers, tls, options.insecure, test.clientCert, sasl, options.clientId, currentSourceAddress()]))
          .digest('hex');
        stage = 'connect';
        const pooled = producerFor(poolKey, options);
        let sent: Array<{ partition?: number; baseOffset?: string }>;
        try {
          const producer = await limit.race(pooled.ready);
          stage = 'acknowledge the message';
          sent = await limit.race(
            producer.send({
              topic,
              messages: [{ key: key ?? null, value: payload, ...(headers && Object.keys(headers).length ? { headers } : {}), ...(partition !== undefined ? { partition } : {}) }],
            }),
          );
        } catch (e) {
          // (a producer that failed or hangs is not handed to the next step)
          dropProducer(poolKey, pooled);
          throw e;
        }
        const ms = elapsed();
        const size = payload === null ? 0 : Buffer.byteLength(payload);
        const body = { produced: { topic, partition: sent[0]?.partition ?? partition ?? 0, offset: String(sent[0]?.baseOffset ?? '-1'), ...(schemaId !== undefined ? { schemaId } : {}) } };
        const out = JSON.stringify(body);
        s.setAttributes({ bytesSent: size, durationMs: ms, ...(schemaId !== undefined ? { schemaId } : {}) });
        s.end({ status: 'ok', output: redact(out) });
        return {
          ctx: { status: 200, body, text: out, latencyMs: ms },
          input: redact(`${shown} · produce to ${topic}${key !== undefined ? ` (key ${key.slice(0, 80)})` : ''} · ${size} bytes${schemaId !== undefined ? ` · schema ${schemaId}` : ''}`),
          output: redact(out),
          metadata: {
            brokers: shown,
            topic,
            operation: 'produce',
            bytesSent: size,
            ...(schemaId !== undefined ? { schemaId, ...(subject !== undefined ? { subject } : {}) } : {}),
            ...(registry ? { registry: registry.base } : {}),
          },
        };
      }

      const c = test.consume!;
      const want = c.messages ?? 1;
      if (c.forMs !== undefined && c.forMs >= timeoutMs)
        throw new ApsError('ConfigurationError', `consume.forMs of "${test.name}" is ${c.forMs} ms, but the step may take ${timeoutMs} ms at most: raise timeoutMs above forMs`);
      const match = c.match ? scope.resolveDeep(c.match) : undefined;
      const ownGroup = !c.groupId;
      const groupId = c.groupId ? scope.resolve(c.groupId) : `testpion-${shortId('g-')}`;
      const collected: KafkaStepMessage[] = [];
      let seen = 0;
      let closed = false;
      let done!: () => void;
      const finished = new Promise<void>((ok) => (done = ok));
      const finish = () => {
        closed = true;
        done();
      };
      const told = () => `Only ${collected.length} of ${want} message${want === 1 ? '' : 's'}${match ? ' that match' : ''} came from "${topic}"`;
      const note = () => (progress = `${told()} within ${timeoutMs} ms (${seen} read)`);
      let consumer: KafkaConsumerLike | undefined;
      let admin: KafkaAdminLike | undefined;
      let adminConnected = false;
      // where a group that was given stands after the step: behind the last message the step read on each partition (the
      // client's own commits would also count the messages it was handed after the step had enough)
      const readTo = new Map<number, bigint>(); // bounded: one entry for each partition of the topic, for the time of the step
      // leave the group, and remove it when it was made for this step
      const leave = async () => {
        closed = true;
        if (!ownGroup && readTo.size && consumer?.commitOffsets)
          await briefly(consumer.commitOffsets([...readTo].map(([partition, offset]) => ({ topic, partition, offset: (offset + 1n).toString() }))), 3000);
        await briefly(consumer?.disconnect());
        if (!admin) return;
        const a = admin;
        if (ownGroup && a.deleteGroups)
          await briefly(
            (adminConnected ? Promise.resolve() : a.connect()).then(() => a.deleteGroups!([groupId])),
            3000,
          );
        await briefly(a.disconnect(), 2000);
      };
      let ms: number;
      try {
        const client = await limit.race(Promise.resolve(kafkaClientFactory.create(options)));
        consumer = client.consumer({ groupId, sessionTimeout: 10_000, heartbeatInterval: 1_000, maxWaitTimeInMs: 250, allowAutoTopicCreation: false });
        await limit.race(consumer.connect());
        stage = `subscribe to "${topic}"`;
        await limit.race(consumer.subscribe({ topic, fromBeginning: !!c.fromBeginning }));
        // "new messages" means from now: the end of each partition at this moment (a consumer works out "latest" only
        // when it first fetches, and a message produced in between would be skipped)
        admin = client.admin?.();
        let ends: Array<{ partition: number; high: string }> | undefined;
        // (a group that is given reads on from where it stopped: only the step's own group starts at the end)
        if (admin && !c.fromBeginning && ownGroup) {
          const a = admin;
          ends = await limit.race(
            a
              .connect()
              .then(() => ((adminConnected = true), a.fetchTopicOffsets(topic)))
              .catch(() => undefined),
          );
        }
        // (a consumer that stops for good ends the step; one that restarts itself goes on)
        const crash = consumer.events?.CRASH;
        if (crash) consumer.on?.(crash, (e) => void (e.payload?.restart || limit.fail(e.payload?.error ?? new Error('The Kafka consumer stopped'))));
        stage = `start reading "${topic}"`;
        await limit.race(
          consumer.run({
            // (the step says itself how far the group read: see readTo)
            autoCommit: false,
            eachMessage: async ({ topic: from, partition, message }) => {
              if (closed) return;
              try {
                const m = await shape(from, partition, message, registry, redact, signal);
                if (closed) return;
                seen++;
                try {
                  const at = BigInt(message.offset);
                  if (at > (readTo.get(partition) ?? -1n)) readTo.set(partition, at);
                } catch {
                  // (an offset that is not a number: nothing to commit for it)
                }
                if (matches(m, match)) {
                  collected.push(m);
                  if ((want > 0 && collected.length >= want) || collected.length >= MAX_MESSAGES) finish();
                }
                note();
              } catch (e) {
                limit.fail(e as Error);
              }
            },
          }),
        );
        for (const p of ends ?? []) consumer.seek?.({ topic, partition: p.partition, offset: p.high });
        stage = 'read';
        note();
        const timer = c.forMs !== undefined ? setTimeout(finish, c.forMs) : undefined;
        try {
          await limit.race(finished);
        } finally {
          clearTimeout(timer);
        }
        ms = elapsed();
      } catch (e) {
        // (a broker that is gone must not hold the failed step: the group is left behind the step's back)
        void leave();
        throw e;
      }
      await leave();
      const short = want > 0 && collected.length < want;
      const body = { messages: collected, count: collected.length };
      const out = JSON.stringify(body);
      s.setAttributes({ messages: collected.length, read: seen, durationMs: ms });
      s.end({ status: short ? 'error' : 'ok', output: redact(out.slice(0, 16_000)) });
      return {
        ctx: { status: 200, body, text: out, latencyMs: ms },
        input: redact(
          `${shown} · consume ${topic}${c.fromBeginning ? ' from the beginning' : ''}${want ? ` · ${want} message${want === 1 ? '' : 's'}` : ''}${c.forMs !== undefined ? ` · for ${c.forMs} ms` : ''}`,
        ),
        output: redact(out.slice(0, 20_000)),
        metadata: { brokers: shown, topic, operation: 'consume', groupId, messages: collected.length, read: seen, ...(registry ? { registry: registry.base } : {}) },
        ...(short ? { checks: [{ type: 'messages', name: 'messages received', passed: false, source: 'deterministic' as const, message: `${told()} within ${c.forMs} ms (${seen} read)` }] } : {}),
      };
    } catch (e) {
      const err = kafkaError(e, shown, redact);
      if (err.kind === 'TimeoutError' && test.consume && stage === 'read' && !test.consume.fromBeginning)
        err.suggestions.unshift('Only messages produced after the step began to read are seen: say fromBeginning: true to find a message an earlier step caused.');
      s.fail(err);
      throw err;
    } finally {
      limit.done();
    }
  },
  production: (step) => {
    const test = step as unknown as KafkaTest;
    // (reading in a group that is given moves that group on: its real consumers do not get those messages)
    const group = test.consume?.groupId;
    return {
      action: test.produce ? `Kafka message produced by "${test.name}"` : `Kafka topic read by "${test.name}"${group ? ` in the group ${group}` : ''}`,
      changesData: !!test.produce || !!group,
    };
  },
  targets(step, resolve) {
    const test = step as unknown as KafkaTest;
    const out: string[] = [];
    try {
      out.push(...brokersOf(test, resolve).brokers.map((b) => `http://${b}`));
    } catch {
      // (brokers that cannot be read yet: the step itself says so when it runs)
    }
    if (test.registry) {
      try {
        const u = new URL(resolve(test.registry.url));
        out.push(`${u.protocol}//${u.host}`);
      } catch {
        // (as above)
      }
    }
    return out;
  },
};
