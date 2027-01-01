import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GraphQLFieldResolver, GraphQLOutputType, GraphQLSchema, GraphQLTypeResolver } from 'graphql';
import { isLoopbackHostHeader } from '../net/local-guard.js';
import { nodeRequire } from '../util/lazy-require.js';

// graphql loads at first use, not at startup (see util/lazy-require.ts)
let graphqlMod: typeof import('graphql') | undefined;
const gql = (): typeof import('graphql') => (graphqlMod ??= typeof require === 'function' ? require('graphql') : nodeRequire('graphql'));
import { ApsError } from '../errors.js';
import { flattenHeaders } from '../util/headers.js';
import { MockGate } from './mock-gate.js';
import type { MockFaults } from './mock-faults.js';

/**
 * GraphQL mock: answers any valid query against a schema with fake, correctly typed data, so a
 * front end (or a test) can work before the real API exists. Values are deterministic (the same
 * query gives the same data) and look plausible for the field name (email, name, url, date …).
 * `overrides` fixes values per type, e.g. `{ "Patient": { "name": "Rex", "species": "DOG" } }`.
 */
export interface GraphQLMockOptions {
  /** Items in every list (default 2). */
  listLength?: number;
  /** Values per type name (and field): `{ Patient: { name: 'Rex' } }`. */
  overrides?: Record<string, Record<string, unknown>>;
}

/** Small deterministic hash of a string (FNV-1a). */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

const FIRST = ['Ann', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana'];
const LAST = ['Rivera', 'Okafor', 'Kim', 'Novak', 'Haddad', 'Silva', 'Meyer', 'Tanaka'];
const WORDS = ['alpha', 'bravo', 'coral', 'delta', 'ember', 'fjord', 'grove', 'harbor'];

function fakeScalar(typeName: string, field: string, n: number): unknown {
  const f = field.toLowerCase();
  switch (typeName) {
    case 'ID':
      return `${field.replace(/id$/i, '') || 'id'}-${(n % 9000) + 1000}`.replace(/^-/, '');
    case 'Int':
      if (/count|total|size|length|quantity/.test(f)) return (n % 50) + 1;
      if (/age/.test(f)) return (n % 15) + 1;
      if (/year/.test(f)) return 2020 + (n % 7);
      return n % 100;
    case 'Float':
      if (/price|amount|cost|total/.test(f)) return Math.round((n % 10000) + 99) / 100;
      if (/lat/.test(f)) return 40 + (n % 1000) / 1000;
      if (/lon|lng/.test(f)) return -73 - (n % 1000) / 1000;
      return Math.round(n % 10000) / 100;
    case 'Boolean':
      return n % 2 === 0;
    case 'String':
      if (/e-?mail/.test(f)) return `${FIRST[n % FIRST.length]!.toLowerCase()}@example.com`;
      if (/^(first_?name|given_?name)$/.test(f)) return FIRST[n % FIRST.length];
      if (/^(last_?name|family_?name|surname)$/.test(f)) return LAST[n % LAST.length];
      if (/name|title|label/.test(f)) return `${FIRST[n % FIRST.length]} ${LAST[(n >>> 3) % LAST.length]}`;
      if (/url|link|href|website|avatar|image/.test(f)) return `https://example.com/${WORDS[n % WORDS.length]}`;
      if (/phone/.test(f)) return `+1-555-${String(n % 10000).padStart(4, '0')}`;
      if (/date|time|at$|_at$/.test(f)) return new Date(Date.UTC(2026, n % 12, (n % 28) + 1, 9, 30)).toISOString();
      if (/status|state/.test(f)) return ['active', 'pending', 'closed'][n % 3];
      if (/description|body|text|summary|note|comment/.test(f)) return `A sample ${field} (${WORDS[n % WORDS.length]}).`;
      if (/color|colour/.test(f)) return ['#2f7bff', '#8b5cff', '#05893e'][n % 3];
      return `${field} ${WORDS[n % WORDS.length]}`;
    default:
      return `${typeName} ${n % 100}`; // custom scalars (DateTime, JSON …)
  }
}

export interface GraphQLMockResult {
  data?: unknown;
  errors?: Array<{ message: string; locations?: unknown; path?: unknown }>;
}

/** Build an executor that answers queries against `schema` with fake data. */
export function createGraphQLMock(schema: GraphQLSchema, opts: GraphQLMockOptions = {}) {
  const listLength = Math.max(0, Math.min(opts.listLength ?? 2, 50));
  const overrides = opts.overrides ?? {};

  const valueFor = (type: GraphQLOutputType, field: string, path: string): unknown => {
    const t = gql().getNullableType(type);
    if (gql().isListType(t)) return Array.from({ length: listLength }, (_, i) => valueFor(t.ofType, field, `${path}.${i}`));
    const named = gql().getNamedType(t);
    const n = hash(path);
    if (gql().isScalarType(named)) return fakeScalar(named.name, field, n);
    if (gql().isEnumType(named)) {
      const vals = named.getValues();
      return vals.length ? vals[n % vals.length]!.value : null;
    }
    if (gql().isAbstractType(named)) {
      const possible = schema.getPossibleTypes(named);
      const pick = possible[n % Math.max(possible.length, 1)];
      return pick ? { __typename: pick.name, __path: path, ...(overrides[pick.name] ?? {}) } : null;
    }
    if (gql().isObjectType(named)) return { __path: path, ...(overrides[named.name] ?? {}) };
    return null;
  };

  const fieldResolver: GraphQLFieldResolver<unknown, unknown> = (source, _args, _ctx, info) => {
    const src = (source ?? {}) as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(src, info.fieldName) && info.fieldName !== '__path') {
      const v = src[info.fieldName];
      // an override for an object field: keep it, filling missing fields with fake values
      return typeof v === 'object' && v !== null && !Array.isArray(v) && gql().isObjectType(gql().getNamedType(info.returnType)) ? { __path: `${src.__path ?? info.parentType.name}.${info.fieldName}`, ...v } : v;
    }
    const base = (src.__path as string | undefined) ?? info.parentType.name;
    const path = `${base}.${info.fieldName}`;
    const own = overrides[info.parentType.name]?.[info.fieldName];
    if (own !== undefined) return own;
    return valueFor(info.returnType, info.fieldName, path);
  };
  const typeResolver: GraphQLTypeResolver<unknown, unknown> = (value, _ctx, _info, abstractType) => {
    const v = value as { __typename?: string };
    return v?.__typename ?? schema.getPossibleTypes(abstractType)[0]?.name;
  };

  return {
    schema,
    /** Answer one GraphQL request (validation errors come back like a real server's). */
    run(query: string, variables?: Record<string, unknown>, operationName?: string): GraphQLMockResult {
      let document;
      try {
        document = gql().parse(query);
      } catch (e) {
        return { errors: [{ message: (e as Error).message }] };
      }
      const errors = gql().validate(schema, document);
      if (errors.length) return { errors: errors.map((e) => ({ message: e.message, locations: e.locations })) };
      const r = gql().execute({ schema, document, variableValues: variables, operationName, rootValue: {}, fieldResolver, typeResolver });
      if (r instanceof Promise) throw new ApsError('ConfigurationError', 'Unexpected async resolver in the GraphQL mock');
      return { data: r.data ?? null, ...(r.errors?.length ? { errors: r.errors.map((e) => ({ message: e.message, path: e.path })) } : {}) };
    },
  };
}

export interface GraphQLMockServer {
  url: string;
  port: number;
  /** With a rate limit or `retryAfter`: how many refused requests came again before the wait was over. */
  readonly earlyRetries?: number;
  /** With `failFirst`: how many requests failed and have not come again until they worked. */
  readonly gaveUp?: number;
  close(): Promise<void>;
  /** Replace the schema or overrides of a running mock. */
  update(schema: GraphQLSchema, opts?: GraphQLMockOptions): void;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** One request a GraphQL mock answered. `example`: `fault`, or the operation (`query Patients`); nothing when it could not be read. */
export interface GraphQLMockRequest {
  method: string;
  path: string;
  query?: string;
  headers?: Record<string, string>;
  body?: string;
  /** 0: the connection was closed without an answer. */
  status: number;
  example?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  ms: number;
  /** Refused before, and sent again before the wait of `Retry-After` was over. */
  early?: true;
}

export interface GraphQLMockServerOptions extends GraphQLMockOptions {
  port?: number;
  host?: string;
  delayMs?: number;
  /** A bad day on purpose (mock-faults.ts); `errorStatus: 200` sends the errors in a normal answer, as most GraphQL servers do. */
  faults?: MockFaults;
  onRequest?: (e: GraphQLMockRequest) => void;
}

/** `query Patients`, `mutation addPet`: the operation's own name, or its first field. */
function operationLabel(query: string, operationName?: string): string | undefined {
  try {
    const ops = gql().parse(query).definitions.filter((d) => d.kind === 'OperationDefinition');
    const op = ops.find((d) => d.name?.value === operationName) ?? ops[0];
    const first = op?.selectionSet.selections[0];
    return op && `${op.operation} ${op.name?.value ?? (first?.kind === 'Field' ? first.name.value : '')}`.trim();
  } catch {
    return undefined;
  }
}

/** Serve a GraphQL mock on localhost: POST (or GET with ?query=) at any path, e.g. /graphql. */
export async function startGraphQLMockServer(schema: GraphQLSchema, opts: GraphQLMockServerOptions = {}): Promise<GraphQLMockServer> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOCAL_HOSTS.has(host)) throw new ApsError('ConfigurationError', `The GraphQL mock only listens on localhost, not ${host}`);
  let mock = createGraphQLMock(schema, opts);
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const gate = new MockGate(opts.faults, { what: 'GraphQL mock', graphql: true });
  const write = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    const headers = { ...cors, 'access-control-expose-headers': '*', 'content-type': 'application/json', 'x-mock': 'graphql', ...extra };
    const text = JSON.stringify(body);
    res.writeHead(status, headers);
    res.end(text);
    return { responseHeaders: headers, responseBody: text };
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // DNS rebinding: a page on another name that resolves to this computer sends its own Host header
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(421, { 'content-type': 'text/plain' });
      return void res.end('The mock server answers to localhost only.');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    const t0 = Date.now();
    const arrivedAt = performance.now();
    const u = new URL(req.url ?? '/', 'http://mock');
    let body: string | undefined;
    if (req.method !== 'GET') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > 1024 * 1024) return void write(res, 413, { errors: [{ message: 'Request body too large' }] });
        chunks.push(c as Buffer);
      }
      body = Buffer.concat(chunks).toString('utf8');
    }
    const headers = flattenHeaders(req.headers);
    const seen = { method: req.method ?? 'GET', path: u.pathname, query: u.search, headers, ...(body ? { body } : {}) };
    // the faults stand before the API: a refused request is not even read
    const at = await gate.pass({ method: seen.method, url: req.url ?? '/', path: u.pathname, headers, body, arrivedAt });
    if (at.dropped) {
      req.socket.destroy();
      return opts.onRequest?.({ ...seen, status: 0, example: 'fault', ms: Date.now() - t0 });
    }
    if (at.refused) {
      const { status, code, message, early } = at.refused;
      const sent = write(res, status, { errors: [{ message, extensions: { code: code.toUpperCase() } }] }, { ...at.headers, ...at.refused.headers });
      return opts.onRequest?.({ ...seen, status, example: 'fault', ...sent, ms: Date.now() - t0, ...(early ? { early } : {}) });
    }
    const send = (status: number, answer: unknown, example?: string) => {
      const sent = write(res, status, answer, at.headers);
      opts.onRequest?.({ ...seen, status, ...(example ? { example } : {}), ...sent, ms: Date.now() - t0 });
    };
    let payload: { query?: string; variables?: Record<string, unknown>; operationName?: string } = {};
    if (req.method === 'GET') {
      let variables: Record<string, unknown> | undefined;
      try {
        variables = u.searchParams.get('variables') ? JSON.parse(u.searchParams.get('variables')!) : undefined;
      } catch {
        return send(400, { errors: [{ message: 'The parameter "variables" must be JSON' }] });
      }
      payload = { query: u.searchParams.get('query') ?? undefined, operationName: u.searchParams.get('operationName') ?? undefined, variables };
    } else {
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        return send(400, { errors: [{ message: 'The body must be JSON: { "query": "…", "variables": { … } }' }] });
      }
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return send(400, { errors: [{ message: 'The body must be one request: { "query": "…", "variables": { … } }' }] });
    if (typeof payload.query !== 'string' || !payload.query) return send(400, { errors: [{ message: 'Missing "query"' }] });
    if (opts.delayMs) await new Promise((ok) => setTimeout(ok, opts.delayMs));
    const r = mock.run(payload.query, payload.variables, payload.operationName);
    send(r.data === undefined && r.errors ? 400 : 200, r, operationLabel(payload.query, payload.operationName));
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent || res.destroyed) return void res.end();
      write(res, 500, { errors: [{ message: (e as Error).message }] });
    });
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE' ? new ApsError('ConfigurationError', `Port ${opts.port} is already in use`, { suggestions: ['Pick another port, or 0 for any free port.'] }) : e));
    server.listen(opts.port ?? 0, host, () => ok());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${host === '::1' ? '[::1]' : host}:${port}/graphql`,
    port,
    get earlyRetries() {
      return gate.earlyRetries;
    },
    get gaveUp() {
      return gate.gaveUp;
    },
    close: () =>
      new Promise((ok) => {
        server.close(() => ok());
        server.closeAllConnections(); // (an answer with a long delay would hold the stop up)
      }),
    update: (s, o) => (mock = createGraphQLMock(s, { ...opts, ...o })),
  };
}
