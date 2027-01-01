import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { ApsError } from '../errors.js';
import { loadMcpMock, startMcpMockHttp } from '../mcp-server/mcp-mock.js';
import type { Collection } from '../model/types.js';
import { schemaFromText } from '../protocols/graphql/graphql.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { parseYaml, stringifyYaml } from '../util/lazy-yaml.js';
import { wsMockOf } from './asyncapi-mock.js';
import { startGraphQLMockServer } from './graphql-mock.js';
import { startGrpcMockServer } from './grpc-mock.js';
import { describeMockFaults, parseMockFaults, type MockFaults } from './mock-faults.js';
import { collectMockRoutes, startMockServer, type MockServerOptions } from './mock-server.js';
import { startWsMockServer } from './ws-mock.js';

/**
 * A simulation: the services an application depends on, started and stopped together on localhost. The definition names
 * mocks the workspace has already (a collection's examples, a GraphQL schema, .proto files, a WebSocket conversation, an
 * MCP mock) and services that stay real. Each service has a variable with its address, so requests and tests that use
 * `{{paymentsUrl}}` go to the simulation without a change.
 *
 * ```yaml
 * # mocks/shop.simulation.yaml
 * name: Shop on a bad day
 * services:
 *   - name: payments
 *     collection: Payments API
 *     stateful: true
 *     faults: { errorRate: 20, errorStatus: 503, jitterMs: 300, rateLimit: 60/min }
 *   - name: catalog
 *     graphql: specs/catalog.graphql
 *     delayMs: 150
 *   - name: shipping
 *     real: https://shipping.example.com
 *     variable: shippingUrl
 * ```
 */
export type SimulationKind = 'collection' | 'graphql' | 'grpc' | 'websocket' | 'mcp' | 'real';

export interface SimulationService {
  name: string;
  kind: SimulationKind;
  /** The collection (name or id), the file or files in the workspace, or the address of a service that stays real. */
  source: string | string[];
  /** The variable that holds the service's address while the simulation runs. */
  variable: string;
  port?: number;
  delayMs?: number;
  /** Collections: a POST creates, a GET returns it (mock-state.ts). */
  stateful?: boolean;
  /** Collections: requests without an example go to this API. */
  fallback?: string;
  faults?: MockFaults;
}

export interface SimulationDefinition {
  name: string;
  description?: string;
  services: SimulationService[];
}

export interface SimulationFile {
  /** `mocks/shop.simulation.yaml`, from the workspace root. */
  file: string;
  name: string;
  description?: string;
  services: SimulationService[];
  /** Why it cannot be started: what is wrong with the file. */
  problem?: string;
}

export interface RunningService {
  name: string;
  kind: SimulationKind;
  source: string | string[];
  variable: string;
  /** `http://127.0.0.1:4101`; gRPC: `127.0.0.1:50051`. */
  url: string;
  /** Collections: how many examples it serves. */
  routes?: number;
  faults?: string;
  stateful?: boolean;
  /** Requests, calls or messages so far; undefined for a real service (its requests do not pass through here). MCP: tool calls, resource reads and prompts. */
  requests?: number;
  /** A collection or GraphQL service with a rate limit or `retryAfter`: refused requests that came again before the wait of `Retry-After` was over. */
  earlyRetries?: number;
  /** A collection or GraphQL service with `failFirst`: requests that failed and did not come again until they worked. */
  gaveUp?: number;
}

export interface RunningSimulation {
  name: string;
  /** The services now, with what they have answered so far. */
  services(): RunningService[];
  /** Variable → address, to run requests and tests with. */
  variables: Record<string, string>;
  /** Serve a collection's examples as they are now (after it was edited). */
  update(collection: Collection): void;
  close(): Promise<void>;
}

export const SIMULATION_FILE = /\.simulation\.(ya?ml|json)$/i;
const FOLDER = 'mocks';
const MAX_SERVICES = 30;
const SOURCES = ['collection', 'graphql', 'grpc', 'websocket', 'mcp', 'real'] as const;
/** What each kind of service can be told besides its source, name, variable and port. */
const OPTIONS: Record<SimulationKind, readonly string[]> = {
  collection: ['delayMs', 'stateful', 'fallback', 'faults'],
  graphql: ['delayMs', 'faults'],
  grpc: ['delayMs', 'faults'],
  websocket: [],
  mcp: [],
  real: [],
};
const HTTP_FAULTS = ['errorRate', 'errorStatus', 'dropRate', 'jitterMs', 'rateLimit', 'failFirst', 'retryAfter'] as const;
const FAULTS: Partial<Record<SimulationKind, readonly string[]>> = { collection: HTTP_FAULTS, graphql: HTTP_FAULTS, grpc: ['errorRate', 'jitterMs', 'rateLimit'] };

const invalid = (message: string, suggestions?: string[]) => new ApsError('ValidationError', message, suggestions ? { suggestions } : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `payments api` → `paymentsApiUrl`: the variable of a service that names none. */
export function simulationVariable(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const camel = words.map((w, i) => (i ? w[0]!.toUpperCase() + w.slice(1) : w[0]!.toLowerCase() + w.slice(1))).join('');
  return /url$/i.test(camel) ? camel : `${camel || 'service'}Url`;
}

/** A definition from YAML or JSON text, checked. A field it does not know is an error: a typing mistake would silently change what is simulated. */
export function parseSimulation(text: string, fallbackName = 'Simulation'): SimulationDefinition {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw invalid(`The simulation can't be read: ${(e as Error).message}`);
  }
  if (!isObject(raw)) throw invalid('A simulation is an object with `name` and `services`');
  const unknown = Object.keys(raw).find((k) => !['name', 'description', 'services'].includes(k));
  if (unknown) throw invalid(`A simulation has no "${unknown}": its fields are name, description, services`);
  if (!Array.isArray(raw.services) || !raw.services.length) throw invalid('`services` is a list with at least one service, e.g. [{ name: payments, collection: Payments API }]');
  if (raw.services.length > MAX_SERVICES) throw invalid(`A simulation has at most ${MAX_SERVICES} services, not ${raw.services.length}`);
  const services = raw.services.map(serviceOf);
  const twice = (what: string, of: (s: SimulationService) => string | number | undefined) => {
    const seen = new Map<string | number, string>();
    for (const s of services) {
      const v = of(s);
      if (v === undefined) continue;
      if (seen.has(v)) throw invalid(`${seen.get(v) === s.name ? `Two services are` : `"${seen.get(v)}" and "${s.name}" are`} given the same ${what}: ${v}`);
      seen.set(v, s.name);
    }
  };
  twice('name', (s) => s.name);
  twice('variable', (s) => s.variable);
  twice('port', (s) => s.port);
  return { name: String(raw.name ?? '').trim() || fallbackName, ...(raw.description ? { description: String(raw.description) } : {}), services };
}

function serviceOf(v: unknown, i: number): SimulationService {
  if (!isObject(v)) throw invalid(`Service ${i + 1} is not an object with a name and what it serves`);
  const what = typeof v.name === 'string' && v.name.trim() ? `Service "${v.name.trim()}"` : `Service ${i + 1}`;
  const given = SOURCES.filter((k) => v[k] !== undefined);
  if (given.length !== 1) throw invalid(`${what} names ${given.length ? `${given.join(' and ')}: only one of them` : 'nothing to serve: one of'} ${given.length ? 'is possible' : SOURCES.join(', ')}`);
  const kind = given[0]!;
  const fields = ['name', kind, 'variable', ...(kind === 'real' ? [] : ['port']), ...OPTIONS[kind]];
  const unknown = Object.keys(v).find((k) => !fields.includes(k));
  if (unknown) throw invalid(`${what} (${kind}) has no "${unknown}": its fields are ${fields.join(', ')}`);

  const listed = kind === 'grpc' && Array.isArray(v[kind]) ? (v[kind] as unknown[]) : [v[kind]];
  if (!listed.length || listed.some((x) => (typeof x !== 'string' && typeof x !== 'number') || !String(x).trim())) throw invalid(`${what}: \`${kind}\` is ${kind === 'collection' ? 'the name or id of a collection' : kind === 'real' ? 'the address of the service' : 'a file in the workspace'}`);
  const sources = listed.map((x) => String(x).trim());
  const name = String(v.name ?? '').trim() || (kind === 'collection' ? sources[0]! : kind === 'real' ? sources[0]!.replace(/^\w+:\/\//, '').replace(/[/:].*$/, '') : posix.basename(sources[0]!.replace(/\\/g, '/')).replace(/\..*$/, ''));
  if (kind === 'real' && /\s/.test(sources[0]!)) throw invalid(`${what}: \`real\` is an address, e.g. https://api.example.com`);

  const variable = v.variable === undefined ? simulationVariable(name) : String(v.variable).trim();
  if (!/^[\w.-]+$/.test(variable) || variable === '__proto__') throw invalid(`${what}: \`variable\` is a name of letters, digits, _, - and dots, not "${variable.slice(0, 40)}"`);
  const whole = (key: string, max: number, min = 0) => {
    if (v[key] === undefined || v[key] === null) return undefined;
    const n = Number(v[key]);
    if (typeof v[key] === 'boolean' || !Number.isInteger(n) || n < min || n > max) throw invalid(`${what}: \`${key}\` is a whole number from ${min} to ${max}, not "${String(v[key]).slice(0, 30)}"`);
    return n;
  };
  const port = whole('port', 65535, 1);
  const delayMs = whole('delayMs', 60_000);
  if (v.stateful !== undefined && typeof v.stateful !== 'boolean') throw invalid(`${what}: \`stateful\` is true or false`);
  const fallback = v.fallback === undefined ? undefined : String(v.fallback).trim();
  if (fallback !== undefined && !/^https?:\/\/.+/i.test(fallback)) throw invalid(`${what}: \`fallback\` is an http(s) address, e.g. https://api.example.com`);
  let faults: MockFaults | undefined;
  if (v.faults !== undefined && v.faults !== null) {
    const allowed = FAULTS[kind]!;
    if (!isObject(v.faults)) throw invalid(`${what}: \`faults\` is an object with ${allowed.join(', ')}`);
    const bad = Object.keys(v.faults).find((k) => !allowed.includes(k));
    if (bad) throw invalid(`${what}: \`faults\` has no "${bad}"${kind === 'grpc' ? ' for a gRPC service' : ''}: its fields are ${allowed.join(', ')}`);
    try {
      faults = parseMockFaults(v.faults, kind === 'graphql');
    } catch (e) {
      throw e instanceof ApsError ? invalid(`${what}: ${e.message}`) : e;
    }
  }
  return { name, kind, source: kind === 'grpc' && sources.length > 1 ? sources : sources[0]!, variable, ...(port ? { port } : {}), ...(delayMs ? { delayMs } : {}), ...(v.stateful ? { stateful: true } : {}), ...(fallback ? { fallback } : {}), ...(faults ? { faults } : {}) };
}

const nameOfFile = (file: string) => posix.basename(file).replace(SIMULATION_FILE, '');

/** The simulations of a workspace (`mocks/*.simulation.yaml`), by name; one that cannot be read is listed with its problem. */
export function listSimulations(store: WorkspaceStore): SimulationFile[] {
  const dir = store.path(FOLDER);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => SIMULATION_FILE.test(f) && statSync(store.path(FOLDER, f), { throwIfNoEntry: false })?.isFile())
    .map((f): SimulationFile => {
      const file = `${FOLDER}/${f}`;
      try {
        return { file, ...parseSimulation(readFileSync(store.path(FOLDER, f), 'utf8'), nameOfFile(file)) };
      } catch (e) {
        return { file, name: nameOfFile(file), services: [], problem: (e as Error).message };
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The one a person or an agent names: by its file (with or without the folder and ending) or its name. */
export function findSimulation(store: WorkspaceStore, ref: string): SimulationFile {
  const wanted = String(ref ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const all = listSimulations(store);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const byFile = all.filter((s) => same(s.file, wanted) || same(posix.basename(s.file), wanted) || same(nameOfFile(s.file), wanted));
  const found = byFile.length ? byFile : all.filter((s) => same(s.name, wanted));
  if (found.length > 1) throw invalid(`${found.length} simulations are called "${wanted}"`, [`Name the file: ${found.map((s) => s.file).join(', ')}`]);
  if (!found.length)
    throw new ApsError('ConfigurationError', `No simulation "${wanted}" in this workspace`, {
      suggestions: [all.length ? `There are: ${all.map((s) => s.name).join(', ')}` : `A simulation is a file mocks/<name>.simulation.yaml that lists the services to start together.`],
    });
  if (found[0]!.problem) throw invalid(`${found[0]!.file}: ${found[0]!.problem}`);
  return found[0]!;
}

/** A new definition as text: one service for each of these collections. */
export function simulationText(name: string, collections: Array<{ name: string }>): string {
  const taken = new Set<string>();
  const services = collections.slice(0, MAX_SERVICES).map((c) => {
    let variable = simulationVariable(c.name);
    for (let n = 2; taken.has(variable); n++) variable = `${simulationVariable(c.name)}${n}`;
    taken.add(variable);
    return { name: c.name, collection: c.name, variable };
  });
  return stringifyYaml({ name, services });
}

interface Started {
  url: string;
  routes?: () => number;
  update?: (c: Collection) => void;
  earlyRetries?: () => number | undefined;
  gaveUp?: () => number | undefined;
  collectionId?: string;
  close(): Promise<void>;
}

type SimulationRequest = Parameters<NonNullable<MockServerOptions['onRequest']>>[0];

/**
 * Start every service of a simulation, or none: when one cannot start (a port in use, a file that is not there), the
 * ones that did are closed again and the error names the service.
 */
export async function startSimulation(
  store: WorkspaceStore,
  def: SimulationDefinition,
  opts: { /** A request a collection's or a GraphQL mock answered. */ onRequest?: (service: SimulationService, e: SimulationRequest, at: { url?: string; collectionId?: string }) => void; /** Something was counted (a request, a call, a message). */ onActivity?: () => void } = {},
): Promise<RunningSimulation> {
  const running = new Map<string, Started>();
  const counts = new Map<string, number>();
  const count = (s: SimulationService) => {
    counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
    opts.onActivity?.();
  };
  const closeAll = async () => void (await Promise.allSettled([...running.values()].map((s) => s.close())));
  // the fixed ports first: a service that takes any free port could get one that another one names
  const order = [...def.services].sort((a, b) => Number(!a.port) - Number(!b.port));
  for (const s of order) {
    try {
      running.set(s.name, await startService(store, s, { count: () => count(s), onRequest: opts.onRequest && ((e) => opts.onRequest!(s, e, { url: running.get(s.name)?.url, collectionId: running.get(s.name)?.collectionId })) }));
    } catch (e) {
      await closeAll();
      const code = (e as NodeJS.ErrnoException).code;
      const why = code === 'EADDRINUSE' ? `Port ${s.port} is already in use` : code === 'EACCES' ? `Port ${s.port} may not be used on this computer` : (e as Error).message;
      throw new ApsError(e instanceof ApsError ? e.kind : 'ConfigurationError', `"${s.name}" can't start: ${why}`, { suggestions: e instanceof ApsError && e.suggestions?.length ? e.suggestions : code === 'EADDRINUSE' ? ['Pick another port, or leave the port out for any free one.'] : undefined });
    }
  }
  return {
    name: def.name,
    variables: Object.fromEntries(def.services.map((s) => [s.variable, running.get(s.name)!.url])),
    services: () =>
      def.services.map((s) => {
        const at = running.get(s.name)!;
        const faults = s.kind === 'grpc' ? describeMockFaults(s.faults).replace('answered 503', 'answered UNAVAILABLE') : describeMockFaults(s.faults);
        return {
          name: s.name,
          kind: s.kind,
          source: s.source,
          variable: s.variable,
          url: at.url,
          ...(at.routes ? { routes: at.routes() } : {}),
          ...(faults ? { faults } : {}),
          ...(s.stateful ? { stateful: true } : {}),
          ...(s.kind !== 'real' ? { requests: counts.get(s.name) ?? 0 } : {}),
          ...(at.earlyRetries?.() === undefined ? {} : { earlyRetries: at.earlyRetries() }),
          ...(at.gaveUp?.() === undefined ? {} : { gaveUp: at.gaveUp() }),
        };
      }),
    update: (c) => {
      for (const s of running.values()) if (s.collectionId === c.id) s.update?.(c);
    },
    close: closeAll,
  };
}

async function startService(store: WorkspaceStore, s: SimulationService, on: { count(): void; onRequest?: (e: SimulationRequest) => void }): Promise<Started> {
  const first = Array.isArray(s.source) ? s.source[0]! : s.source;
  switch (s.kind) {
    case 'real':
      return { url: first.replace(/\/+$/, ''), close: async () => undefined };
    case 'collection': {
      const collection = collectionOf(store, first);
      if (!s.fallback && !collectMockRoutes(collection).length) throw new ApsError('ConfigurationError', `The collection "${collection.name}" has no saved examples to answer with`, { suggestions: ['Send a request and save its response as an example, or give the service a `fallback`.'] });
      const m = await startMockServer(collection, { port: s.port, delayMs: s.delayMs, stateful: s.stateful, fallbackUrl: s.fallback, faults: s.faults, onRequest: (e) => (on.count(), on.onRequest?.(e)) });
      return { url: m.url, routes: () => m.routes.length, earlyRetries: () => m.earlyRetries, gaveUp: () => m.gaveUp, update: (c) => m.update(c), collectionId: collection.id, close: () => m.close() };
    }
    case 'graphql': {
      const m = await startGraphQLMockServer(schemaFromText(textOf(store, first)), { port: s.port, delayMs: s.delayMs, faults: s.faults, onRequest: (e) => (on.count(), on.onRequest?.(e)) });
      return { url: m.url, earlyRetries: () => m.earlyRetries, gaveUp: () => m.gaveUp, close: () => m.close() };
    }
    case 'grpc': {
      const files = (Array.isArray(s.source) ? s.source : [s.source]).map((f) => ({ name: f.replace(/\\/g, '/').replace(/^protos\//, ''), text: textOf(store, f) }));
      const m = await startGrpcMockServer(files, { port: s.port, delayMs: s.delayMs, faults: s.faults, onCall: () => on.count() });
      return { url: m.address, close: () => m.close() };
    }
    case 'websocket': {
      const m = await startWsMockServer(wsMockOf(textOf(store, first)), { port: s.port, onEvent: (e) => e.kind === 'message' && on.count() });
      return { url: m.url, close: () => m.close() };
    }
    case 'mcp': {
      const m = await startMcpMockHttp(loadMcpMock(textOf(store, first)), { port: s.port, onUse: () => on.count() });
      return { url: m.url, close: () => m.close() };
    }
  }
}

function collectionOf(store: WorkspaceStore, ref: string): Collection {
  const all = store.listCollections();
  const byId = all.find((c) => c.id === ref);
  const named = byId ? [byId] : all.filter((c) => c.name === ref);
  const found = named.length ? named : all.filter((c) => c.name.toLowerCase() === ref.toLowerCase());
  if (found.length > 1) throw new ApsError('ConfigurationError', `${found.length} collections are called "${ref}"`, { suggestions: [`Name it by its id: ${found.map((c) => c.id).join(', ')}`] });
  if (!found.length) throw new ApsError('ConfigurationError', `There is no collection "${ref}" in this workspace`, { suggestions: all.length ? [`There are: ${all.slice(0, 20).map((c) => c.name).join(', ')}`] : undefined });
  return store.getCollection(found[0]!.id);
}

function textOf(store: WorkspaceStore, file: string): string {
  const full = store.safePath(file);
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) throw new ApsError('ConfigurationError', `There is no file ${file} in this workspace`);
  return readFileSync(full, 'utf8');
}
