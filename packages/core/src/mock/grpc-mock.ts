import type * as grpc from '@grpc/grpc-js';
import type * as protobuf from 'protobufjs';
import { ApsError } from '../errors.js';
import { grpcJs, protobufLib, protoLoaderLib } from '../protocols/grpc/grpc-libs.js';
import { describeRoot, parseProtos, type ProtoFile } from '../protocols/grpc/grpc.js';
import { MockRateLimiter, mockFaultFor, rateLimitBucket, rateLimitRefusal, type MockFaults } from './mock-faults.js';

/**
 * gRPC mock: a server on localhost that implements every method of the given .proto files with fake, correctly typed
 * data, so a client (or a test) can work before the real service exists. Values are deterministic (the same method
 * gives the same message) and look plausible for the field name; a response field with the name and type of a request
 * field takes the request's value (`GetPet {id: 7}` answers a pet with id 7).
 *
 * `responses` fixes what a method answers (a message, a list of messages for a stream, or an error), `overrides` fixes
 * fields per message type. A call can ask for its own fault with the metadata `x-mock-fault` (`error=NOT_FOUND`,
 * `delay=800`, `none`).
 */
export interface GrpcMockOptions {
  /** Messages in every repeated field and in every server stream (default 2). */
  listLength?: number;
  /** Fixed fields per message type, by full or short name: `{ "vet.v1.Pet": { "name": "Rex" } }`. */
  overrides?: Record<string, Record<string, unknown>>;
  /** What a method answers, by `package.Service/Method` or `Method`: a message, a list of them (a stream), or `{ error: { code, message } }`. */
  responses?: Record<string, unknown>;
  /** Extra delay before every answer, in ms. */
  delayMs?: number;
  /** A share of the calls fails (`errorRate`, with `errorCode`), every answer late by a random time (`jitterMs`); the calls above `rateLimit` end with RESOURCE_EXHAUSTED. */
  faults?: MockFaults;
  /** The status of a call that fails by chance: a name or a number (default UNAVAILABLE). */
  errorCode?: string | number;
  port?: number;
  /** Only loopback addresses are allowed: a mock server is a development tool. */
  host?: string;
  onCall?: (e: { method: string; code: number; codeName: string; requests: unknown[]; responses: number; fault?: boolean; ms: number }) => void;
}

export interface GrpcMockServer {
  /** `127.0.0.1:50051`: what a client connects to (plaintext). */
  address: string;
  port: number;
  /** Every method served, as `package.Service/Method`. */
  methods: Array<{ name: string; requestType: string; responseType: string; clientStreaming: boolean; serverStreaming: boolean }>;
  close(): Promise<void>;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOADER_OPTIONS = { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true } as const;
const MAX_DEPTH = 4;

/** Small deterministic hash of a string (FNV-1a). */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

const FIRST = ['Ann', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana'];
const LAST = ['Rivera', 'Okafor', 'Kim', 'Novak', 'Haddad', 'Silva', 'Meyer', 'Tanaka'];
const WORDS = ['alpha', 'bravo', 'coral', 'delta', 'ember', 'fjord', 'grove', 'harbor'];

function fakeScalar(type: string, field: string, n: number): unknown {
  const f = field.toLowerCase();
  if (type === 'bool') return n % 2 === 0;
  if (type === 'bytes') return Buffer.from(WORDS[n % WORDS.length]!).toString('base64');
  if (type === 'double' || type === 'float') return /price|amount|cost|total/.test(f) ? ((n % 10000) + 99) / 100 : (n % 10000) / 100;
  if (type === 'string') {
    if (/e-?mail/.test(f)) return `${FIRST[n % FIRST.length]!.toLowerCase()}@example.com`;
    if (/(^|_)id$|uuid/.test(f)) return `${f.replace(/_?id$/, '') || 'id'}-${(n % 9000) + 1000}`;
    if (/^(first_?name|given_?name)$/.test(f)) return FIRST[n % FIRST.length];
    if (/^(last_?name|family_?name|surname)$/.test(f)) return LAST[n % LAST.length];
    if (/name|title|label/.test(f)) return `${FIRST[n % FIRST.length]} ${LAST[(n >>> 3) % LAST.length]}`;
    if (/url|link|href|website|avatar|image/.test(f)) return `https://example.com/${WORDS[n % WORDS.length]}`;
    if (/phone/.test(f)) return `+1-555-${String(n % 10000).padStart(4, '0')}`;
    if (/date|time|_at$/.test(f)) return new Date(Date.UTC(2026, n % 12, (n % 28) + 1, 9, 30)).toISOString();
    if (/description|body|text|summary|note|comment|message/.test(f)) return `A sample ${field} (${WORDS[n % WORDS.length]}).`;
    return `${field} ${WORDS[n % WORDS.length]}`;
  }
  // integers: 64-bit ones as text, so a large value stays exact
  const int = /count|total|size|length|quantity/.test(f) ? (n % 50) + 1 : /age/.test(f) ? (n % 15) + 1 : /year/.test(f) ? 2020 + (n % 7) : (n % 1000) + 1;
  return /64/.test(type) ? String(int) : int;
}

/** A message of `type` with every field filled (one member of a oneof, `listLength` items in a repeated field). */
function fakeMessage(type: protobuf.Type, path: string, o: { listLength: number; overrides: Record<string, Record<string, unknown>> }, depth = 0): Record<string, unknown> {
  const full = type.fullName.replace(/^\./, '');
  if (full === 'google.protobuf.Timestamp') return { seconds: String(Math.floor(Date.UTC(2026, hash(path) % 12, (hash(path) % 28) + 1, 9, 30) / 1000)), nanos: 0 };
  if (full === 'google.protobuf.Duration') return { seconds: String((hash(path) % 600) + 1), nanos: 0 };
  if (full === 'google.protobuf.Struct' || full === 'google.protobuf.Any' || full === 'google.protobuf.Value' || full === 'google.protobuf.Empty') return {};
  const out: Record<string, unknown> = {};
  const oneofSeen = new Set<string>();
  for (const f of type.fieldsArray) {
    f.resolve();
    if (f.partOf) {
      if (oneofSeen.has(f.partOf.name)) continue;
      oneofSeen.add(f.partOf.name);
    }
    const one = (p: string): unknown => {
      if (f.resolvedType instanceof protobufLib().Enum) {
        // the zero value is "unspecified" by convention: a real one when there is one
        const names = Object.keys(f.resolvedType.values);
        const real = names.filter((k) => f.resolvedType instanceof protobufLib().Enum && f.resolvedType.values[k] !== 0);
        const from = real.length ? real : names;
        return from[hash(p) % Math.max(from.length, 1)];
      }
      if (f.resolvedType instanceof protobufLib().Type) return depth >= MAX_DEPTH ? undefined : fakeMessage(f.resolvedType, p, o, depth + 1);
      return fakeScalar(f.type, f.name, hash(p));
    };
    const p = `${path}.${f.name}`;
    let v: unknown;
    if (f.map) {
      const keyType = (f as unknown as protobuf.MapField).keyType;
      const key = keyType === 'string' ? 'key' : keyType === 'bool' ? 'true' : '1';
      const item = one(`${p}.${key}`);
      v = item === undefined ? {} : { [key]: item };
    } else if (f.repeated) v = Array.from({ length: o.listLength }, (_, i) => one(`${p}.${i}`)).filter((x) => x !== undefined);
    else v = one(p);
    if (v !== undefined) out[f.name] = v;
  }
  return { ...out, ...(o.overrides[full] ?? o.overrides[type.name] ?? {}) };
}

/** A gRPC status from a name or a number (`NOT_FOUND`, `5`); undefined when it is neither. */
function statusOf(v: unknown): number | undefined {
  const status = grpcJs().status as unknown as Record<string, number | string>;
  if (typeof v === 'number' || /^\d+$/.test(String(v ?? ''))) return typeof status[Number(v)] === 'string' ? Number(v) : undefined;
  const byName =
    status[
      String(v ?? '')
        .trim()
        .toUpperCase()
    ];
  return typeof byName === 'number' ? byName : undefined;
}

/** What one call does: the fault its own `x-mock-fault` metadata asks for, else one by chance under the server's faults. */
function callFault(o: GrpcMockOptions, defaultCode: number, asked: string | undefined, limiter: MockRateLimiter | undefined, from: { path: string; header(name: string): string | undefined }): { code?: number; details?: string; delayMs: number } {
  const [name, value] = (asked ?? '')
    .trim()
    .split('=')
    .map((x) => x.trim());
  const word = (name ?? '').toLowerCase();
  if (word === 'error') return { code: statusOf(value) || defaultCode, delayMs: 0 };
  if (word === 'delay') return { delayMs: Math.min(Math.max(Number(value) || 0, 0), 60_000) };
  if (word === 'none') return { delayMs: 0 };
  const counted = limiter?.take(undefined, undefined, rateLimitBucket(limiter.limit, from));
  if (counted?.over) return { code: grpcJs().status.RESOURCE_EXHAUSTED, details: rateLimitRefusal('gRPC mock', limiter!.limit, counted), delayMs: 0 };
  // by chance: the share that fails (a dropped connection is an UNAVAILABLE call to a gRPC client, so both shares count)
  const r = mockFaultFor(o.faults, undefined);
  return { ...(r.fault ? { code: defaultCode } : {}), delayMs: r.delayMs };
}

/** Serve fake data for every method of the proto files, on localhost (plaintext HTTP/2). */
export async function startGrpcMockServer(files: ProtoFile[], opts: GrpcMockOptions = {}): Promise<GrpcMockServer> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOCAL_HOSTS.has(host)) throw new ApsError('ConfigurationError', `The gRPC mock only listens on localhost, not ${host}`);
  const root = parseProtos(files);
  const methods = describeRoot(root);
  if (!methods.length) throw new ApsError('ValidationError', 'The proto files describe no service: a gRPC mock needs at least one `service` with an `rpc`');
  const fake = { listLength: Math.max(0, Math.min(opts.listLength ?? 2, 50)), overrides: opts.overrides ?? {} };
  const defaultCode = opts.errorCode === undefined || opts.errorCode === '' ? grpcJs().status.UNAVAILABLE : statusOf(opts.errorCode);
  if (!defaultCode) throw new ApsError('ValidationError', `"${String(opts.errorCode).slice(0, 30)}" is not a gRPC status: a name such as UNAVAILABLE or NOT_FOUND, or its number (1 to 16)`);
  for (const key of Object.keys(opts.responses ?? {})) {
    if (!methods.some((m) => m.name === key || m.method === key))
      throw new ApsError('ValidationError', `The responses name "${key}", which is not a method of the proto files`, {
        suggestions: [
          `Methods: ${methods
            .map((m) => m.name)
            .slice(0, 10)
            .join(', ')}`,
        ],
      });
  }
  const limiter = opts.faults?.rateLimit ? new MockRateLimiter(opts.faults.rateLimit) : undefined;
  const names: Record<number, string> = Object.fromEntries(
    Object.entries(grpcJs().status)
      .filter(([, v]) => typeof v === 'number')
      .map(([k, v]) => [v as number, k]),
  );

  const pkg = grpcJs().loadPackageDefinition(protoLoaderLib().fromJSON(root.toJSON(), LOADER_OPTIONS));
  const server = new (grpcJs().Server)();
  const byService = new Map<string, typeof methods>();
  for (const m of methods) byService.set(m.service, [...(byService.get(m.service) ?? []), m]);

  for (const [service, list] of byService) {
    const Ctor = service.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], pkg) as grpc.ServiceClientConstructor | undefined;
    if (!Ctor) throw new ApsError('ValidationError', `Service ${service} could not be loaded`);
    const handlers: Record<string, grpc.UntypedHandleCall> = {};
    for (const m of list) {
      const responseType = root.lookupType(m.responseType);
      const requestType = root.lookupType(m.requestType);
      /** The answer to one request: what `responses` fixes, else fake data with the request's own values where the fields agree. */
      const answer = (request: unknown, i: number): Record<string, unknown> => {
        const fixed = opts.responses?.[m.name] ?? opts.responses?.[m.method];
        const one = Array.isArray(fixed) ? fixed[i % Math.max(fixed.length, 1)] : fixed;
        if (one && typeof one === 'object') return one as Record<string, unknown>;
        const out = fakeMessage(responseType, `${m.name}.${i}`, fake);
        const own = fake.overrides[m.responseType] ?? fake.overrides[responseType.name] ?? {};
        for (const [k, v] of Object.entries((request ?? {}) as Record<string, unknown>)) {
          const a = requestType.fields[k];
          const b = responseType.fields[k];
          // the request's value, unless it is the type's default (not sent) or the field was fixed
          if (a && b && a.type === b.type && !a.repeated === !b.repeated && !(k in own) && v !== '' && v !== 0 && v !== '0' && v !== false && v !== null && !(Array.isArray(v) && !v.length))
            out[k] = v;
        }
        return out;
      };
      const fixed = opts.responses?.[m.name] ?? opts.responses?.[m.method];
      const fixedError =
        fixed && typeof fixed === 'object' && !Array.isArray(fixed) && 'error' in fixed && Object.keys(fixed).length === 1
          ? (fixed as { error: { code?: unknown; message?: unknown } }).error
          : undefined;
      const streamLength = Array.isArray(fixed) ? fixed.length : fake.listLength;

      /** How a call starts: its delay (the server's, a fault's), the failure it ends with whatever is sent (a fault, or the error `responses` fixes), and its line for `onCall`. */
      const begin = (call: { metadata: grpc.Metadata }) => {
        const t0 = Date.now();
        const bad = callFault(opts, defaultCode, String(call.metadata.get('x-mock-fault')[0] ?? ''), limiter, { path: m.name, header: (name) => call.metadata.get(name)[0]?.toString() });
        const wait = (opts.delayMs ?? 0) + bad.delayMs;
        const failure = bad.code
          ? { code: bad.code, details: bad.details ?? `The gRPC mock answered ${names[bad.code]} on purpose (a fault)`, fault: true }
          : fixedError
            ? { code: statusOf(fixedError.code) || grpcJs().status.UNKNOWN, details: String(fixedError.message ?? `${m.method} fails in this mock`), fault: false }
            : undefined;
        const report = (requests: unknown[], code: number, responses: number, fault?: boolean) =>
          opts.onCall?.({ method: m.name, code, codeName: names[code] ?? String(code), requests, responses, ...(fault ? { fault } : {}), ms: Date.now() - t0 });
        return { ready: wait > 0 ? new Promise<void>((ok) => setTimeout(ok, wait)) : Promise.resolve(), failure, report };
      };

      const run = async (
        call: { metadata: grpc.Metadata; request?: unknown; cancelled?: boolean },
        requests: unknown[],
        send: (messages: Array<Record<string, unknown>>) => void,
        fail: (code: number, details: string) => void,
      ) => {
        const { ready, failure, report: tell } = begin(call);
        await ready;
        const report = (code: number, responses: number, fault?: boolean) => tell(requests, code, responses, fault);
        if (failure) {
          fail(failure.code, failure.details);
          return report(failure.code, 0, failure.fault);
        }
        // a server stream: one message per item; a client stream: one answer for all of it; both: one per message received
        const messages = m.serverStreaming
          ? m.clientStreaming
            ? requests.map((r, i) => answer(r, i))
            : Array.from({ length: streamLength }, (_, i) => answer(requests[0], i))
          : [answer(requests[requests.length - 1], 0)];
        try {
          send(messages);
        } catch (e) {
          // a fixed response that is not a message of the type
          fail(grpcJs().status.INTERNAL, `The mock's response for ${m.name} is not a ${m.responseType}: ${(e as Error).message}`);
          return report(grpcJs().status.INTERNAL, 0);
        }
        report(grpcJs().status.OK, messages.length);
      };
      const check = (messages: Array<Record<string, unknown>>) => {
        for (const x of messages) {
          const err = responseType.verify(responseType.toObject(responseType.fromObject(x)));
          if (err) throw new Error(err);
        }
      };

      if (!m.clientStreaming && !m.serverStreaming) {
        handlers[m.method] = ((call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) =>
          void run(
            call,
            [call.request],
            (ms) => (check(ms), cb(null, ms[0])),
            (code, details) => cb({ code, details }),
          )) as grpc.UntypedHandleCall;
      } else if (!m.clientStreaming) {
        handlers[m.method] = ((call: grpc.ServerWritableStream<unknown, unknown>) =>
          void run(
            call,
            [call.request],
            (ms) => (check(ms), ms.forEach((x) => call.write(x)), call.end()),
            (code, details) => void call.emit('error', { code, details }),
          )) as grpc.UntypedHandleCall;
      } else if (!m.serverStreaming) {
        handlers[m.method] = ((call: grpc.ServerReadableStream<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
          const got: unknown[] = [];
          call.on('data', (d: unknown) => got.length < 10_000 && got.push(d));
          call.on(
            'end',
            () =>
              void run(
                call,
                got,
                (ms) => (check(ms), cb(null, ms[0])),
                (code, details) => cb({ code, details }),
              ),
          );
        }) as grpc.UntypedHandleCall;
      } else {
        // both streams: each message is answered when it comes, not when the client ends its stream (a client that
        // waits for an answer before it sends the next message would wait for ever)
        handlers[m.method] = ((call: grpc.ServerDuplexStream<unknown, unknown>) => {
          const { ready, failure, report } = begin(call);
          const got: unknown[] = [];
          let count = 0;
          let sent = 0;
          let over = false;
          const end = (code: number, details = '', fault?: boolean) => {
            if (over) return;
            over = true;
            if (code) call.emit('error', { code, details });
            else call.end();
            report(got, code, code ? 0 : sent, fault);
          };
          const then = (what: () => void) =>
            void ready.then(() => {
              try {
                if (!over) what();
              } catch (e) {
                end(grpcJs().status.INTERNAL, `The mock's response for ${m.name} is not a ${m.responseType}: ${(e as Error).message}`);
              }
            });
          call.on('data', (d: unknown) => {
            const i = count++;
            if (got.length < 10_000) got.push(d); // (what `onCall` is told; every message is answered)
            then(() => {
              if (failure) return end(failure.code, failure.details, failure.fault);
              const x = answer(d, i);
              check([x]);
              call.write(x);
              sent++;
            });
          });
          call.on('end', () => then(() => (failure ? end(failure.code, failure.details, failure.fault) : end(grpcJs().status.OK))));
          call.on('cancelled', () => (over = true));
        }) as grpc.UntypedHandleCall;
      }
    }
    server.addService(Ctor.service, handlers);
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(`${host.includes(':') ? `[${host}]` : host}:${opts.port ?? 0}`, grpcJs().ServerCredentials.createInsecure(), (err, bound) =>
      err
        ? reject(
            new ApsError('ConfigurationError', /in use|EADDRINUSE/i.test(err.message) ? `Port ${opts.port} is already in use` : `The gRPC mock could not start: ${err.message}`, {
              suggestions: ['Pick another port, or 0 for any free port.'],
            }),
          )
        : resolve(bound),
    );
  });
  return {
    address: `${host.includes(':') ? `[${host}]` : host}:${port}`,
    port,
    methods: methods.map((m) => ({ name: m.name, requestType: m.requestType, responseType: m.responseType, clientStreaming: m.clientStreaming, serverStreaming: m.serverStreaming })),
    close: () =>
      new Promise((ok) => {
        // calls still open (a stream a client never ends) are cut after a moment
        const t = setTimeout(() => server.forceShutdown(), 500);
        server.tryShutdown(() => (clearTimeout(t), ok()));
      }),
  };
}
