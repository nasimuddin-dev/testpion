/**
 * Kafka Schema Registry: the client of the Confluent Schema Registry REST API (also spoken by Redpanda, Karapace and
 * Apicurio's ccompat endpoint) and the Confluent wire format of a message that was written with a schema.
 *
 * A framed message is: one zero byte (the magic byte), the schema id as four bytes (big-endian), then the payload.
 *   - Avro: the value in Avro binary.
 *   - JSON Schema: the value as JSON text.
 *   - Protobuf: the message indexes (which message of the schema file; a single zero byte means the first), then the
 *     message in protobuf binary.
 *
 * `decodeFramed` gives the value as plain JSON; `encodeFramed` writes a plain JSON value with the latest schema of a
 * subject (or a schema by id). What a value looks like as JSON:
 *   - Avro long: a number when it is exact as one, else its digits as text. bytes, fixed and decimal: base64 text.
 *     Dates and timestamps: the number the schema's base type holds. A union: the value itself (encode also takes the
 *     Avro-JSON form `{ "string": "x" }`).
 *   - Protobuf: field names as written in the schema, 64-bit integers as text, enums by name, bytes as base64.
 *
 * Left out: schema references (an Avro type, a JSON Schema $ref or a Protobuf import that lives in another subject).
 * A schema that needs one is refused with a message that says so. The Protobuf imports of google/protobuf (timestamp,
 * duration, wrappers, struct, any, empty, field_mask) are known without a reference.
 */
import type * as protobuf from 'protobufjs';
import { ApsError } from '../../errors.js';
import { assertUrlAllowed } from '../../net/policy.js';
import { netFetch } from '../../net/proxy.js';
import { BoundedMap } from '../../util/collections.js';
import { compileSchema } from '../../util/json-schema.js';
import { protobufLib } from '../grpc/grpc-libs.js';

export type SchemaType = 'AVRO' | 'JSON' | 'PROTOBUF';

export interface RegisteredSchema {
  id: number;
  schemaType: SchemaType;
  /** The schema as text: Avro and JSON Schema as JSON, Protobuf as a .proto file. */
  schema: string;
  subject?: string;
  version?: number;
  /** Other subjects the schema needs (not followed here). */
  references?: Array<{ name: string; subject: string; version: number }>;
}

export interface SchemaRegistryOptions {
  /** http(s)://host:8081 (a path is kept: Apicurio's is …/apis/ccompat/v7). */
  url: string;
  /** Basic auth (Confluent Cloud: the API key and its secret). */
  username?: string;
  password?: string;
  /** Or a bearer token. */
  token?: string;
  /** The time one request may take (default 15 s). */
  timeoutMs?: number;
  /** How many schemas are remembered by id (default 500). */
  cacheSize?: number;
  /** How long the latest schema of a subject is remembered (default 30 s; 0: asked every time). */
  latestTtlMs?: number;
}

const CONTENT_TYPE = 'application/vnd.schemaregistry.v1+json';
/** How long "the registry has no schema with this id" is remembered. */
const MISSING_TTL_MS = 30_000;

/** The client of one registry. Schemas by id never change, so they are remembered. */
export class SchemaRegistry {
  /** The registry's address without credentials (safe to show). */
  readonly base: string;
  private readonly authorization?: string;
  private readonly timeoutMs: number;
  private readonly latestTtlMs: number;
  // bounded: schemas by id, the oldest goes when there are more than `cacheSize`
  private readonly byId: BoundedMap<number, RegisteredSchema>;
  // bounded: the latest schema of a subject, kept for `latestTtlMs`
  private readonly latest = new BoundedMap<string, { at: number; schema: RegisteredSchema }>(200);
  // bounded: the subject a schema id was first registered under (null: the registry does not say)
  private readonly subjectOfId = new BoundedMap<number, string | null>(500);
  // bounded: ids the registry said it does not have, each for MISSING_TTL_MS (a topic of bytes that only look like framed
  // messages would otherwise ask the registry once for every message)
  private readonly missing = new BoundedMap<number, { at: number; error: ApsError }>(500);

  constructor(o: SchemaRegistryOptions) {
    let u: URL;
    try {
      u = new URL(o.url.trim());
    } catch {
      throw new ApsError('ConfigurationError', 'The schema registry needs url: http://host:8081');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApsError('ConfigurationError', 'The schema registry url starts with http:// or https://');
    const username = o.username ?? (u.username ? decodeURIComponent(u.username) : undefined);
    const password = o.password ?? (u.password ? decodeURIComponent(u.password) : undefined);
    u.username = u.password = '';
    u.search = u.hash = '';
    this.base = u.toString().replace(/\/+$/, '');
    this.authorization = o.token ? `Bearer ${o.token}` : username !== undefined ? `Basic ${Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64')}` : undefined;
    this.timeoutMs = o.timeoutMs ?? 15_000;
    this.latestTtlMs = o.latestTtlMs ?? 30_000;
    this.byId = new BoundedMap(Math.max(1, o.cacheSize ?? 500));
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body: unknown, signal: AbortSignal | undefined, notFound?: () => T): Promise<T> {
    const url = new URL(this.base + path);
    await assertUrlAllowed(url);
    const limit = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await netFetch(url, {
        method,
        headers: { accept: `${CONTENT_TYPE}, application/json`, ...(body !== undefined ? { 'content-type': CONTENT_TYPE } : {}), ...(this.authorization ? { authorization: this.authorization } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw new ApsError('CancelledError', 'Cancelled');
      if (limit.aborted) throw new ApsError('TimeoutError', `The schema registry at ${this.base} did not answer within ${this.timeoutMs} ms`);
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      throw new ApsError('NetworkError', `The schema registry at ${this.base} could not be reached: ${cause?.code ?? cause?.message ?? (e as Error).message}`, {
        suggestions: ['Check the registry url (http://host:8081) and that the registry is running.'],
      });
    }
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (res.ok) {
      if (json === undefined)
        throw new ApsError('ProtocolError', `The schema registry at ${this.base} answered ${method} ${path} with something that is not JSON: check that the url is a schema registry`);
      return json as T;
    }
    if (res.status === 404 && notFound) return notFound();
    const said = (json as { message?: unknown } | undefined)?.message;
    const message = typeof said === 'string' && said ? said : text.slice(0, 300) || res.statusText;
    const what = `The schema registry at ${this.base} answered ${res.status} to ${method} ${path}: ${message}`;
    if (res.status === 401) throw new ApsError('AuthenticationError', what, { suggestions: ['Check the registry username and password (or the token).'] });
    if (res.status === 403) throw new ApsError('AuthorizationError', what);
    if (res.status === 404) throw new ApsError('ValidationError', what, { suggestions: ['Check the subject name (the usual one is <topic>-value) or the schema id.'] });
    if (res.status === 409 || res.status === 422) throw new ApsError('ValidationError', what);
    throw new ApsError('NetworkError', what);
  }

  private keep(raw: Record<string, unknown>, id: number, subject?: string): RegisteredSchema {
    if (typeof raw.schema !== 'string') throw new ApsError('ProtocolError', `The schema registry at ${this.base} answered without a schema: check that the url is a schema registry`);
    const type = String(raw.schemaType ?? 'AVRO').toUpperCase();
    if (type !== 'AVRO' && type !== 'JSON' && type !== 'PROTOBUF') throw new ApsError('ValidationError', `Schema ${id} is of type ${type.slice(0, 40)}: Avro, JSON Schema and Protobuf are read here`);
    const references = Array.isArray(raw.references) && raw.references.length ? (raw.references as RegisteredSchema['references']) : undefined;
    const version = typeof raw.version === 'number' ? raw.version : undefined;
    const s: RegisteredSchema = {
      id,
      schemaType: type,
      schema: raw.schema,
      ...(subject !== undefined ? { subject } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(references ? { references } : {}),
    };
    // (the entry by id is the one the codec is built for: keep the first)
    if (!this.byId.has(id)) this.byId.set(id, s);
    if (subject !== undefined && !this.subjectOfId.get(id)) this.subjectOfId.set(id, subject);
    return s;
  }

  /** The schema with this id (asked once, then remembered). */
  async schemaById(id: number, signal?: AbortSignal): Promise<RegisteredSchema> {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new ApsError('ValidationError', `A schema id is a whole number, not ${String(id).slice(0, 40)}`);
    const have = this.byId.get(id);
    if (have) return have;
    const gone = this.missing.get(id);
    if (gone && Date.now() - gone.at < MISSING_TTL_MS) throw gone.error;
    try {
      const raw = await this.request<Record<string, unknown>>('GET', `/schemas/ids/${id}`, undefined, signal);
      this.missing.delete(id);
      return this.keep(raw, id);
    } catch (e) {
      // (only the registry's own "not found": an answer that did not come may come the next time)
      if (e instanceof ApsError && e.kind === 'ValidationError' && / answered 404 /.test(e.message)) this.missing.set(id, { at: Date.now(), error: e });
      throw e;
    }
  }

  /** The newest schema of a subject (the subject of a topic's values is usually `<topic>-value`). */
  async latestSchema(subject: string, signal?: AbortSignal): Promise<RegisteredSchema> {
    const have = this.latest.get(subject);
    if (have && Date.now() - have.at < this.latestTtlMs) return have.schema;
    const schema = await this.schemaVersion(subject, 'latest', signal);
    this.latest.set(subject, { at: Date.now(), schema });
    return schema;
  }

  /** One version of a subject (a number, or "latest"). */
  async schemaVersion(subject: string, version: number | 'latest', signal?: AbortSignal): Promise<RegisteredSchema> {
    if (!subject) throw new ApsError('ValidationError', 'Give the subject of the schema');
    if (version !== 'latest' && (!Number.isInteger(version) || version < 1))
      throw new ApsError('ValidationError', `A schema version is a whole number from 1, or "latest", not ${String(version).slice(0, 40)}`);
    const raw = await this.request<Record<string, unknown>>('GET', `/subjects/${encodeURIComponent(subject)}/versions/${version}`, undefined, signal);
    if (typeof raw.id !== 'number') throw new ApsError('ProtocolError', `The schema registry at ${this.base} answered without a schema id: check that the url is a schema registry`);
    return this.keep(raw, raw.id, subject);
  }

  /** The subjects of the registry, sorted. */
  async subjects(signal?: AbortSignal): Promise<string[]> {
    const list = await this.request<unknown>('GET', '/subjects', undefined, signal);
    return Array.isArray(list) ? list.map(String).sort() : [];
  }

  /** Would this schema be accepted as the next version of the subject (by the subject's compatibility rule)? */
  async checkCompatibility(subject: string, schema: string | object, schemaType: SchemaType = 'AVRO', signal?: AbortSignal): Promise<{ compatible: boolean; messages: string[] }> {
    const body = { schema: typeof schema === 'string' ? schema : JSON.stringify(schema), schemaType };
    const r = await this.request<{ is_compatible?: boolean; messages?: unknown } | undefined>(
      'POST',
      `/compatibility/subjects/${encodeURIComponent(subject)}/versions/latest?verbose=true`,
      body,
      signal,
      () => undefined,
    );
    // a subject without versions: anything is its first version
    if (!r) return { compatible: true, messages: [`The subject ${subject} has no schema yet: this would be its first version.`] };
    return { compatible: r.is_compatible === true, messages: Array.isArray(r.messages) ? r.messages.map(String) : [] };
  }

  /** Register a schema as the next version of a subject (the same schema again gives the same id). Changes the registry. */
  async register(subject: string, schema: string | object, schemaType: SchemaType = 'AVRO', signal?: AbortSignal): Promise<{ id: number }> {
    if (!subject) throw new ApsError('ValidationError', 'Give the subject to register the schema under');
    const r = await this.request<{ id?: unknown }>(
      'POST',
      `/subjects/${encodeURIComponent(subject)}/versions`,
      { schema: typeof schema === 'string' ? schema : JSON.stringify(schema), schemaType },
      signal,
    );
    if (typeof r.id !== 'number') throw new ApsError('ProtocolError', `The schema registry at ${this.base} registered the schema without giving its id`);
    this.latest.delete(subject);
    return { id: r.id };
  }

  /** The subject a schema id belongs to (the first one, when several use it). Nothing when the registry does not say. */
  async subjectOf(id: number, signal?: AbortSignal): Promise<string | undefined> {
    const have = this.subjectOfId.get(id);
    if (have !== undefined) return have ?? undefined;
    let subject: string | null = null;
    try {
      const list = await this.request<unknown>('GET', `/schemas/ids/${id}/versions`, undefined, signal, () => []);
      const first = Array.isArray(list) ? (list[0] as { subject?: unknown } | undefined) : undefined;
      if (first && typeof first.subject === 'string') subject = first.subject;
    } catch (e) {
      if (e instanceof ApsError && e.kind === 'CancelledError') throw e;
      // (a registry without this endpoint: the message is still decoded)
    }
    this.subjectOfId.set(id, subject);
    return subject ?? undefined;
  }
}

/* ------------------------------------------------------------------ the wire format */

export interface DecodedFrame {
  schemaId: number;
  schemaType: SchemaType;
  /** The value as plain JSON. */
  value: unknown;
  subject?: string;
}

/** Does the message start like a framed one (the magic byte and a schema id)? */
export const isFramed = (buffer: Uint8Array | null | undefined): boolean => !!buffer && buffer.length >= 5 && buffer[0] === 0;

/**
 * Decode a message written with a schema. A message that does not start with the magic byte was not written with one:
 * the answer is `undefined` and the caller keeps the bytes as they are.
 */
export async function decodeFramed(buffer: Uint8Array | null | undefined, registry: SchemaRegistry, o: { signal?: AbortSignal } = {}): Promise<DecodedFrame | undefined> {
  if (!buffer || !isFramed(buffer)) return undefined;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const schemaId = buf.readUInt32BE(1);
  const schema = await registry.schemaById(schemaId, o.signal);
  const payload = buf.subarray(5);
  let value: unknown;
  if (schema.schemaType === 'AVRO') value = avroDecode(avroOf(schema), payload);
  else if (schema.schemaType === 'JSON') {
    try {
      value = JSON.parse(payload.toString('utf8'));
    } catch {
      throw new ApsError('ValidationError', `The message says it has JSON Schema ${schemaId}, but its payload is not JSON`);
    }
  } else {
    const { indexes, length } = readMessageIndexes(payload);
    const type = protoMessage(schema, indexes);
    try {
      value = type.toObject(type.decode(payload.subarray(length)), { longs: String, enums: String, bytes: String, defaults: true });
    } catch (e) {
      throw new ApsError('ValidationError', `The message does not read as ${type.fullName.replace(/^\./, '')} of Protobuf schema ${schemaId}: ${(e as Error).message}`);
    }
  }
  const subject = schema.subject ?? (await registry.subjectOf(schemaId, o.signal));
  return { schemaId, schemaType: schema.schemaType, value, ...(subject !== undefined ? { subject } : {}) };
}

export interface EncodeTarget {
  /** Write with the latest schema of this subject … */
  subject?: string;
  /** … or with the schema of this id. */
  schemaId?: number;
  /** Protobuf: which message of the schema, by name (default: the first one) … */
  message?: string;
  /** … or by its indexes (`[0]`: the first message; `[1, 0]`: the first message nested in the second). */
  messageIndex?: number[];
  signal?: AbortSignal;
}

/** Write a plain JSON value as a framed message. A value that does not fit the schema is a ValidationError. */
export async function encodeFramed(value: unknown, target: EncodeTarget, registry: SchemaRegistry): Promise<Buffer> {
  if (target.schemaId === undefined && !target.subject) throw new ApsError('ConfigurationError', 'Say which schema writes the value: subject: (its latest schema) or schemaId:');
  const schema = target.schemaId !== undefined ? await registry.schemaById(target.schemaId, target.signal) : await registry.latestSchema(target.subject!, target.signal);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(schema.id, 1);
  if (schema.schemaType === 'AVRO') return Buffer.concat([head, avroEncode(avroOf(schema), value)]);
  if (schema.schemaType === 'JSON') {
    jsonSchemaCheck(schema, value);
    return Buffer.concat([head, Buffer.from(JSON.stringify(value), 'utf8')]);
  }
  const indexes = target.messageIndex ?? (target.message ? protoIndexesOf(schema, target.message) : [0]);
  const type = protoMessage(schema, indexes);
  protoCheck(type, value, '$', 0);
  let body: Uint8Array;
  try {
    body = type.encode(type.fromObject(value as Record<string, unknown>)).finish();
  } catch (e) {
    throw new ApsError('ValidationError', `The value does not fit ${type.fullName.replace(/^\./, '')} of Protobuf schema ${schema.id}: ${(e as Error).message}`);
  }
  return Buffer.concat([head, writeMessageIndexes(indexes), body]);
}

/* ------------------------------------------------------------------ what a schema is compiled to */

interface Compiled {
  avro?: AvroType;
  proto?: { root: protobuf.Root; top: protobuf.Type[] };
}
// bounded: weak, a compiled schema lives as long as its entry in a registry's cache
const compiled = new WeakMap<RegisteredSchema, Compiled>();
const compiledOf = (s: RegisteredSchema): Compiled => {
  let c = compiled.get(s);
  if (!c) compiled.set(s, (c = {}));
  return c;
};

const needsReferences = (s: RegisteredSchema, what: string): ApsError =>
  new ApsError('ValidationError', `Schema ${s.id}${s.subject ? ` (${s.subject})` : ''} ${what}. Schema references are not followed here: use a schema that holds every type it needs.`, {
    why: 'The schema uses types of another subject of the registry (a schema reference), which this client does not load.',
  });

function avroOf(s: RegisteredSchema): AvroType {
  const c = compiledOf(s);
  if (c.avro) return c.avro;
  try {
    return (c.avro = parseAvroSchema(s.schema));
  } catch (e) {
    if (s.references?.length && e instanceof ApsError && /is not defined/.test(e.message)) throw needsReferences(s, `uses types of ${s.references.map((r) => r.subject).join(', ')}`);
    throw e;
  }
}

function jsonSchemaCheck(s: RegisteredSchema, value: unknown): void {
  let validate: ReturnType<typeof compileSchema>;
  try {
    validate = compileSchema(() => {
      // (the draft a schema names is not looked up: it is checked by the rules the validator has)
      const { $schema: _draft, ...rest } = JSON.parse(s.schema) as Record<string, unknown>;
      return rest;
    }, `kafka-registry ${s.schema}`);
  } catch (e) {
    const msg = (e as Error).message;
    if (s.references?.length || /can't resolve reference/i.test(msg)) throw needsReferences(s, 'has a $ref to another schema');
    throw new ApsError('ValidationError', `JSON Schema ${s.id} cannot be used: ${msg}`);
  }
  if (validate(value)) return;
  const problems = (validate.errors ?? []).slice(0, 5).map((e) => `$${e.instancePath.replace(/\/(\d+)(?=\/|$)/g, '[$1]').replace(/\//g, '.')} ${e.message ?? 'does not fit'}`);
  throw new ApsError('ValidationError', `The value does not fit JSON Schema ${s.id}${s.subject ? ` (${s.subject})` : ''}: ${problems.join('; ')}`);
}

/* ------------------------------------------------------------------ Protobuf */

function protoOf(s: RegisteredSchema): { root: protobuf.Root; top: protobuf.Type[] } {
  const c = compiledOf(s);
  if (c.proto) return c.proto;
  const pb = protobufLib();
  let parsed: protobuf.IParserResult;
  try {
    parsed = pb.parse(s.schema, new pb.Root(), { keepCase: true });
  } catch (e) {
    throw new ApsError('ValidationError', `Protobuf schema ${s.id} cannot be read: ${(e as Error).message}`);
  }
  const root = parsed.root;
  const foreign: string[] = [];
  for (const file of new Set([...(parsed.imports ?? []), ...(parsed.weakImports ?? [])])) {
    // the well-known types come with the library; anything else is a schema reference
    const known = (pb.common as unknown as { get(file: string): { nested?: Record<string, protobuf.AnyNestedObject> } | null }).get(file);
    if (known?.nested) root.addJSON(known.nested);
    else foreign.push(file);
  }
  if (foreign.length) throw needsReferences(s, `imports ${foreign.join(', ')}`);
  try {
    root.resolveAll();
  } catch (e) {
    throw new ApsError('ValidationError', `Protobuf schema ${s.id} cannot be read: ${(e as Error).message}`);
  }
  // the messages of the file itself, in the order they are written (the message indexes count these)
  const home = parsed.package ? (root.lookup(parsed.package) as protobuf.Namespace | null) : root;
  const top = (home?.nestedArray ?? []).filter((n): n is protobuf.Type => n instanceof pb.Type);
  if (!top.length) throw new ApsError('ValidationError', `Protobuf schema ${s.id} has no message`);
  return (c.proto = { root, top });
}

function protoMessage(s: RegisteredSchema, indexes: number[]): protobuf.Type {
  const pb = protobufLib();
  let list = protoOf(s).top;
  let type: protobuf.Type | undefined;
  for (const i of indexes.length ? indexes : [0]) {
    type = list[i];
    if (!type) throw new ApsError('ValidationError', `Protobuf schema ${s.id} has no message at index [${indexes.join(', ')}]`);
    list = type.nestedArray.filter((n): n is protobuf.Type => n instanceof pb.Type);
  }
  return type!;
}

/** The indexes of a message given by name (`Order`, `Order.Line` or with its package). */
function protoIndexesOf(s: RegisteredSchema, name: string): number[] {
  const pb = protobufLib();
  const want = name.replace(/^\./, '');
  const walk = (list: protobuf.Type[], path: number[]): number[] | undefined => {
    for (const [i, t] of list.entries()) {
      const full = t.fullName.replace(/^\./, '');
      if (full === want || full.endsWith(`.${want}`)) return [...path, i];
      const inner = walk(
        t.nestedArray.filter((n): n is protobuf.Type => n instanceof pb.Type),
        [...path, i],
      );
      if (inner) return inner;
    }
    return undefined;
  };
  const found = walk(protoOf(s).top, []);
  if (!found) throw new ApsError('ValidationError', `Protobuf schema ${s.id} has no message named ${name.slice(0, 80)}`);
  return found;
}

/** Keys the message does not have are a mistake worth saying (protobuf itself would drop them silently). */
function protoCheck(type: protobuf.Type, value: unknown, path: string, depth: number): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ApsError('ValidationError', `${path}: ${type.name} is an object, not ${describe(value)}`);
  if (depth > 32) return;
  const pb = protobufLib();
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const field = type.fields[key];
    if (!field) throw new ApsError('ValidationError', `${path}.${key}: ${type.name} has no such field (it has ${type.fieldsArray.map((f) => f.name).join(', ') || 'none'})`);
    const inner = field.resolve().resolvedType;
    if (!(inner instanceof pb.Type) || v === null || v === undefined) continue;
    // (the well-known wrappers, Timestamp, Struct … are written as protobufjs reads them)
    if (inner.fullName.startsWith('.google.protobuf.')) continue;
    if (field.map) {
      if (typeof v === 'object' && !Array.isArray(v)) for (const [k, item] of Object.entries(v as Record<string, unknown>)) protoCheck(inner, item, `${path}.${key}.${k}`, depth + 1);
    } else if (field.repeated) {
      if (!Array.isArray(v)) throw new ApsError('ValidationError', `${path}.${key}: a repeated field is a list, not ${describe(v)}`);
      v.forEach((item, i) => protoCheck(inner, item, `${path}.${key}[${i}]`, depth + 1));
    } else protoCheck(inner, v, `${path}.${key}`, depth + 1);
  }
}

/** The message indexes of a Protobuf payload: how many, then each (zigzag varints); one zero byte stands for [0]. */
function readMessageIndexes(payload: Buffer): { indexes: number[]; length: number } {
  const r = new AvroReader(payload);
  const count = Number(r.long('the message indexes'));
  if (count === 0) return { indexes: [0], length: r.at };
  if (count < 0 || count > 64) throw new ApsError('ValidationError', 'The Protobuf message indexes of the message cannot be read');
  const indexes: number[] = [];
  for (let i = 0; i < count; i++) indexes.push(Number(r.long('the message indexes')));
  return { indexes, length: r.at };
}

function writeMessageIndexes(indexes: number[]): Buffer {
  if (indexes.length === 1 && indexes[0] === 0) return Buffer.from([0]);
  const w = new AvroWriter();
  w.long(indexes.length);
  for (const i of indexes) w.long(i);
  return w.done();
}

/* ------------------------------------------------------------------ Avro */

type AvroPrimitive = 'null' | 'boolean' | 'int' | 'long' | 'float' | 'double' | 'bytes' | 'string';
const PRIMITIVES: readonly string[] = ['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string'];

/** An Avro schema ready to read and write with. Named types point at each other directly (a type may hold itself). */
export type AvroType =
  | { kind: AvroPrimitive }
  | { kind: 'record'; name: string; fields: Array<{ name: string; type: AvroType; hasDefault: boolean; default?: unknown }> }
  | { kind: 'enum'; name: string; symbols: string[] }
  | { kind: 'fixed'; name: string; size: number }
  | { kind: 'array'; items: AvroType }
  | { kind: 'map'; values: AvroType }
  | { kind: 'union'; branches: AvroType[] };

const badSchema = (what: string): ApsError => new ApsError('ValidationError', `The Avro schema cannot be used: ${what}`);

/** Read an Avro schema (its JSON text, or the parsed JSON). Logical types are read as the type they are stored in. */
export function parseAvroSchema(schema: string | unknown): AvroType {
  let json: unknown = schema;
  if (typeof schema === 'string') {
    const text = schema.trim();
    // (a bare type name is a schema too: `string`, written without quotes by some tools)
    if (/^[A-Za-z_][\w.]*$/.test(text)) json = text;
    else {
      try {
        json = JSON.parse(text);
      } catch {
        throw badSchema('it is not JSON');
      }
    }
  }
  const names = new Map<string, AvroType>();
  const fullName = (name: unknown, own: unknown, ns: string | undefined): { full: string; ns: string | undefined } => {
    if (typeof name !== 'string' || !name) throw badSchema('a record, enum or fixed type has no name');
    if (name.includes('.')) return { full: name, ns: name.slice(0, name.lastIndexOf('.')) };
    const space = typeof own === 'string' ? own : ns;
    return { full: space ? `${space}.${name}` : name, ns: space || undefined };
  };
  const refer = (name: string, ns: string | undefined): AvroType => {
    const found = (name.includes('.') ? undefined : ns ? names.get(`${ns}.${name}`) : undefined) ?? names.get(name);
    if (!found) throw badSchema(`the type ${name.slice(0, 80)} is not defined in it`);
    return found;
  };
  const build = (s: unknown, ns: string | undefined, depth: number): AvroType => {
    if (depth > 200) throw badSchema('its types are nested too deep');
    if (typeof s === 'string') return PRIMITIVES.includes(s) ? { kind: s as AvroPrimitive } : refer(s, ns);
    if (Array.isArray(s)) {
      if (!s.length) throw badSchema('a union has no types');
      const branches = s.map((b) => build(b, ns, depth + 1));
      if (branches.some((b) => b.kind === 'union')) throw badSchema('a union holds a union');
      return { kind: 'union', branches };
    }
    if (!s || typeof s !== 'object') throw badSchema(`a type is ${describe(s)}`);
    const o = s as Record<string, unknown>;
    const t = o.type;
    if (typeof t !== 'string') return build(t, ns, depth + 1);
    if (PRIMITIVES.includes(t)) return { kind: t as AvroPrimitive };
    if (t === 'record' || t === 'error') {
      const n = fullName(o.name, o.namespace, ns);
      const rec: AvroType & { kind: 'record' } = { kind: 'record', name: n.full, fields: [] };
      names.set(n.full, rec);
      if (!Array.isArray(o.fields)) throw badSchema(`the record ${n.full} has no fields list`);
      for (const f of o.fields as Array<Record<string, unknown>>) {
        if (!f || typeof f.name !== 'string') throw badSchema(`a field of ${n.full} has no name`);
        rec.fields.push({ name: f.name, type: build(f.type, n.ns, depth + 1), hasDefault: 'default' in f, default: f.default });
      }
      return rec;
    }
    if (t === 'enum') {
      const n = fullName(o.name, o.namespace, ns);
      if (!Array.isArray(o.symbols) || !o.symbols.length) throw badSchema(`the enum ${n.full} has no symbols`);
      const e: AvroType = { kind: 'enum', name: n.full, symbols: o.symbols.map(String) };
      names.set(n.full, e);
      return e;
    }
    if (t === 'fixed') {
      const n = fullName(o.name, o.namespace, ns);
      const size = Number(o.size);
      if (!Number.isInteger(size) || size < 0) throw badSchema(`the fixed type ${n.full} has no size`);
      const f: AvroType = { kind: 'fixed', name: n.full, size };
      names.set(n.full, f);
      return f;
    }
    if (t === 'array') return { kind: 'array', items: build(o.items, ns, depth + 1) };
    if (t === 'map') return { kind: 'map', values: build(o.values, ns, depth + 1) };
    return refer(t, ns);
  };
  return build(json, undefined, 0);
}

/** How a value is named in a message. */
function describe(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'nothing';
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'string') return `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"`;
  if (typeof v === 'object') return v instanceof Uint8Array ? 'bytes' : 'an object';
  return String(v);
}

const typeName = (t: AvroType): string => (t.kind === 'record' || t.kind === 'enum' || t.kind === 'fixed' ? t.name : t.kind);
const shortName = (name: string): string => name.slice(name.lastIndexOf('.') + 1);
const unfit = (path: string, t: AvroType, v: unknown, more = ''): ApsError =>
  new ApsError('ValidationError', `${path}: the schema wants ${t.kind === 'union' ? `one of ${t.branches.map(typeName).join(', ')}` : typeName(t)}, the value is ${describe(v)}${more}`);

const NUMBER_TEXT = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER_TEXT = /^-?\d+$/;
const BASE64_TEXT = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

class AvroWriter {
  private parts: Buffer[] = [];
  get mark(): number {
    return this.parts.length;
  }
  /** Take back everything written after a mark (a union branch that did not fit). */
  rewind(mark: number): void {
    this.parts.length = mark;
  }
  raw(b: Buffer): void {
    this.parts.push(b);
  }
  /** A whole number as a zigzag varint. */
  long(v: number | bigint): void {
    let z = BigInt.asUintN(64, (BigInt(v) << 1n) ^ (BigInt(v) >> 63n));
    const out: number[] = [];
    while (z > 0x7fn) {
      out.push(Number(z & 0x7fn) | 0x80);
      z >>= 7n;
    }
    out.push(Number(z));
    this.parts.push(Buffer.from(out));
  }
  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

class AvroReader {
  at = 0;
  /** Entries of lists and maps read so far (a count in the payload is not trusted with the memory). */
  items = 0;
  constructor(private readonly buf: Buffer) {}
  take(n: number, path: string): Buffer {
    if (n < 0 || this.at + n > this.buf.length) throw new ApsError('ValidationError', `The payload ends before ${path} (${this.buf.length} bytes): it was not written with this schema`);
    const b = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return b;
  }
  /** A zigzag varint: a number while it fits one exactly, else a bigint. */
  long(path: string): number | bigint {
    let n = 0;
    let shift = 0;
    let b: number;
    do {
      b = this.take(1, path)[0]!;
      n |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80 && shift < 28);
    if (!(b & 0x80)) return (n >>> 1) ^ -(n & 1);
    let big = BigInt(n);
    do {
      b = this.take(1, path)[0]!;
      big |= BigInt(b & 0x7f) << BigInt(shift);
      shift += 7;
    } while (b & 0x80 && shift < 70);
    if (b & 0x80) throw new ApsError('ValidationError', `The number at ${path} is longer than 64 bits: the payload was not written with this schema`);
    const v = BigInt.asIntN(64, (big >> 1n) ^ -(big & 1n));
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  get left(): number {
    return this.buf.length - this.at;
  }
}

const MAX_ITEMS = 1_000_000;

/** Read a value in Avro binary as plain JSON. */
export function avroDecode(type: AvroType, payload: Uint8Array): unknown {
  const r = new AvroReader(Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
  const value = avroRead(type, r, '$', 0);
  if (r.left) throw new ApsError('ValidationError', `The payload has ${r.left} more bytes than the schema describes: it was not written with this schema`);
  return value;
}

function avroRead(t: AvroType, r: AvroReader, path: string, depth: number): unknown {
  if (depth > 500) throw new ApsError('ValidationError', `The value is nested too deep at ${path}`);
  switch (t.kind) {
    case 'null':
      return null;
    case 'boolean':
      return r.take(1, path)[0] !== 0;
    case 'int':
    case 'long': {
      const v = r.long(path);
      return typeof v === 'bigint' ? v.toString() : v;
    }
    case 'float':
      return r.take(4, path).readFloatLE(0);
    case 'double':
      return r.take(8, path).readDoubleLE(0);
    case 'bytes':
      return r.take(Number(r.long(path)), path).toString('base64');
    case 'string':
      return r.take(Number(r.long(path)), path).toString('utf8');
    case 'fixed':
      return r.take(t.size, path).toString('base64');
    case 'enum': {
      const i = Number(r.long(path));
      const symbol = t.symbols[i];
      if (symbol === undefined) throw new ApsError('ValidationError', `${path}: the enum ${t.name} has no symbol number ${i}: the payload was not written with this schema`);
      return symbol;
    }
    case 'record': {
      // (no prototype while it is filled: a field named __proto__ is a field like any other)
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const f of t.fields) out[f.name] = avroRead(f.type, r, `${path}.${f.name}`, depth + 1);
      return { ...out };
    }
    case 'union': {
      const i = Number(r.long(path));
      const branch = t.branches[i];
      if (!branch) throw new ApsError('ValidationError', `${path}: the union has no type number ${i}: the payload was not written with this schema`);
      return avroRead(branch, r, path, depth + 1);
    }
    case 'array':
    case 'map': {
      const list: unknown[] = [];
      const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (;;) {
        let count = Number(r.long(path));
        if (count === 0) break;
        // a negative count: its size, then the size of the block in bytes (which is not needed to read it)
        if (count < 0) {
          count = -count;
          r.long(path);
        }
        if ((r.items += count) > MAX_ITEMS) throw new ApsError('ValidationError', `${path} holds more than ${MAX_ITEMS} entries: the payload was not written with this schema`);
        for (let n = 0; n < count; n++) {
          if (t.kind === 'array') list.push(avroRead(t.items, r, `${path}[${list.length}]`, depth + 1));
          else {
            const key = r.take(Number(r.long(path)), path).toString('utf8');
            map[key] = avroRead(t.values, r, `${path}.${key}`, depth + 1);
          }
        }
      }
      return t.kind === 'array' ? list : { ...map };
    }
  }
}

/** Write a plain JSON value in Avro binary. A value that does not fit is a ValidationError that names where. */
export function avroEncode(type: AvroType, value: unknown): Buffer {
  const w = new AvroWriter();
  avroWrite(type, value, w, '$', false, 0);
  return w.done();
}

/** A whole number from a number, a bigint or its digits as text. */
function wholeNumber(v: unknown): bigint | undefined {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isInteger(v) ? BigInt(v) : undefined;
  if (typeof v === 'string' && INTEGER_TEXT.test(v.trim())) return BigInt(v.trim());
  return undefined;
}

/** Bytes from base64 text, a Buffer, a list of byte values (in a schema default: one character per byte). */
function bytesOf(v: unknown, inDefault: boolean): Buffer | undefined {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return inDefault ? Buffer.from(v, 'latin1') : BASE64_TEXT.test(v) ? Buffer.from(v, 'base64') : undefined;
  const list = Array.isArray(v)
    ? v
    : v && typeof v === 'object' && (v as { type?: unknown }).type === 'Buffer' && Array.isArray((v as { data?: unknown }).data)
      ? (v as { data: unknown[] }).data
      : undefined;
  return list && list.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 255) ? Buffer.from(list as number[]) : undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);

/** Does the value look like this type at first sight (its own kind, not what it holds)? */
function looksLike(t: AvroType, v: unknown, inDefault: boolean): boolean {
  switch (t.kind) {
    case 'null':
      return v === null || v === undefined;
    case 'boolean':
      return typeof v === 'boolean';
    case 'int':
      return typeof v === 'number' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
    case 'long':
      return typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
    case 'float':
    case 'double':
      return typeof v === 'number';
    case 'string':
      return typeof v === 'string';
    case 'enum':
      return typeof v === 'string' && t.symbols.includes(v);
    case 'bytes':
      return typeof v !== 'string' && !Array.isArray(v) && !!bytesOf(v, inDefault);
    case 'fixed':
      return typeof v !== 'string' && !Array.isArray(v) && bytesOf(v, inDefault)?.length === t.size;
    case 'array':
      return Array.isArray(v);
    case 'map':
      return isPlainObject(v);
    case 'record':
      return isPlainObject(v) && Object.keys(v).every((k) => t.fields.some((f) => f.name === k)) && t.fields.every((f) => f.hasDefault || v[f.name] !== undefined);
    case 'union':
      return false;
  }
}

/** What a text can stand for when no type of the union takes text as it is: bytes in base64, a number, true / false. */
function textFits(t: AvroType, v: string, inDefault: boolean): boolean {
  if (t.kind === 'bytes') return !!bytesOf(v, inDefault);
  if (t.kind === 'fixed') return bytesOf(v, inDefault)?.length === t.size;
  if (t.kind === 'int' || t.kind === 'long') return INTEGER_TEXT.test(v.trim());
  if (t.kind === 'float' || t.kind === 'double') return NUMBER_TEXT.test(v.trim());
  if (t.kind === 'boolean') return v === 'true' || v === 'false';
  return false;
}

function avroWriteUnion(t: AvroType & { kind: 'union' }, v: unknown, w: AvroWriter, path: string, inDefault: boolean, depth: number): void {
  const pick = (i: number, value: unknown) => {
    w.long(i);
    avroWrite(t.branches[i]!, value, w, path, inDefault, depth + 1);
  };
  // the Avro-JSON form: { "string": "x" }, { "com.acme.Order": { … } } (unless the object is itself a record of the union)
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && !t.branches.some((b) => b.kind === 'record' && looksLike(b, v, inDefault))) {
      const named = t.branches.findIndex((b) => typeName(b) === keys[0] || (b.kind !== 'map' && b.kind !== 'array' && shortName(typeName(b)) === keys[0]));
      if (named >= 0 && t.branches[named]!.kind !== 'null') return pick(named, v[keys[0]!]);
    }
  }
  let fits = t.branches.map((b, i) => (looksLike(b, v, inDefault) ? i : -1)).filter((i) => i >= 0);
  if (!fits.length && typeof v === 'string') fits = t.branches.map((b, i) => (textFits(b, v, inDefault) ? i : -1)).filter((i) => i >= 0);
  // a list of numbers may be meant as bytes
  if (!fits.length && Array.isArray(v)) fits = t.branches.map((b, i) => ((b.kind === 'bytes' || b.kind === 'fixed') && bytesOf(v, inDefault) ? i : -1)).filter((i) => i >= 0);
  if (!fits.length) {
    // an object that is no record of the union as it stands: with one record to choose from, say what is wrong inside it
    const records = t.branches.map((b, i) => (b.kind === 'record' && isPlainObject(v) ? i : -1)).filter((i) => i >= 0);
    if (records.length === 1) return pick(records[0]!, v);
    throw unfit(path, t, v);
  }
  if (fits.length === 1) return pick(fits[0]!, v);
  // several types take the value at first sight (two records, a record and a map): the first that takes all of it
  const mark = w.mark;
  let first: unknown;
  for (const i of fits) {
    try {
      return pick(i, v);
    } catch (e) {
      if (!(e instanceof ApsError) || e.kind !== 'ValidationError') throw e;
      first ??= e;
      w.rewind(mark);
    }
  }
  throw first;
}

function avroWrite(t: AvroType, v: unknown, w: AvroWriter, path: string, inDefault: boolean, depth: number): void {
  if (depth > 500) throw new ApsError('ValidationError', `The value is nested too deep at ${path}`);
  switch (t.kind) {
    case 'null':
      if (v !== null && v !== undefined) throw unfit(path, t, v);
      return;
    case 'boolean':
      if (typeof v !== 'boolean' && v !== 'true' && v !== 'false') throw unfit(path, t, v);
      return w.raw(Buffer.from([v === true || v === 'true' ? 1 : 0]));
    case 'int':
    case 'long': {
      const n = wholeNumber(v);
      if (n === undefined) throw unfit(path, t, v);
      if (t.kind === 'int' ? n < -2147483648n || n > 2147483647n : n < INT64_MIN || n > INT64_MAX) throw unfit(path, t, v, ` (too large for ${t.kind === 'int' ? '32' : '64'} bits)`);
      return w.long(n);
    }
    case 'float':
    case 'double': {
      const n = typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : typeof v === 'string' && NUMBER_TEXT.test(v.trim()) ? Number(v) : undefined;
      if (n === undefined) throw unfit(path, t, v);
      const b = Buffer.alloc(t.kind === 'float' ? 4 : 8);
      if (t.kind === 'float') b.writeFloatLE(n);
      else b.writeDoubleLE(n);
      return w.raw(b);
    }
    case 'string': {
      // (a number or true / false where text is wanted is what a {{variable}} gives: written as its text)
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean' && typeof v !== 'bigint') throw unfit(path, t, v);
      const b = Buffer.from(String(v), 'utf8');
      w.long(b.length);
      return w.raw(b);
    }
    case 'bytes': {
      const b = bytesOf(v, inDefault);
      if (!b) throw unfit(path, t, v, typeof v === 'string' ? ' (bytes are given as base64 text)' : '');
      w.long(b.length);
      return w.raw(b);
    }
    case 'fixed': {
      const b = bytesOf(v, inDefault);
      if (!b || b.length !== t.size) throw unfit(path, t, v, b ? ` (${b.length} bytes, the type has ${t.size})` : typeof v === 'string' ? ' (bytes are given as base64 text)' : '');
      return w.raw(b);
    }
    case 'enum': {
      const i = typeof v === 'string' ? t.symbols.indexOf(v) : -1;
      if (i < 0) throw unfit(path, t, v, ` (its symbols: ${t.symbols.slice(0, 20).join(', ')})`);
      return w.long(i);
    }
    case 'array': {
      if (!Array.isArray(v)) throw unfit(path, t, v);
      if (v.length) {
        w.long(v.length);
        v.forEach((item, i) => avroWrite(t.items, item, w, `${path}[${i}]`, inDefault, depth + 1));
      }
      return w.long(0);
    }
    case 'map': {
      if (!isPlainObject(v)) throw unfit(path, t, v);
      const entries = Object.entries(v).filter(([, item]) => item !== undefined);
      if (entries.length) {
        w.long(entries.length);
        for (const [key, item] of entries) {
          const k = Buffer.from(key, 'utf8');
          w.long(k.length);
          w.raw(k);
          avroWrite(t.values, item, w, `${path}.${key}`, inDefault, depth + 1);
        }
      }
      return w.long(0);
    }
    case 'record': {
      if (!isPlainObject(v)) throw unfit(path, t, v);
      for (const key of Object.keys(v)) {
        if (v[key] !== undefined && !t.fields.some((f) => f.name === key))
          throw new ApsError('ValidationError', `${path}.${key}: ${shortName(t.name)} has no such field (it has ${t.fields.map((f) => f.name).join(', ') || 'none'})`);
      }
      for (const f of t.fields) {
        const at = `${path}.${f.name}`;
        const given = v[f.name];
        if (given !== undefined) avroWrite(f.type, given, w, at, inDefault, depth + 1);
        else if (f.hasDefault) avroWrite(f.type, f.default, w, at, true, depth + 1);
        else
          throw new ApsError(
            'ValidationError',
            `${at}: the field is missing and the schema gives it no default (it wants ${f.type.kind === 'union' ? `one of ${f.type.branches.map(typeName).join(', ')}` : typeName(f.type)})`,
          );
      }
      return;
    }
    case 'union':
      return avroWriteUnion(t, v, w, path, inDefault, depth);
  }
}
