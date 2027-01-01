/**
 * RPC handlers: the gRPC mock (every method of the .proto files of the gRPC view, with fake typed data), the WebSocket
 * mock (a conversation from a definition, kept in mocks/websocket.ws-mock.yaml), and OpenAPI overlays (a document of
 * changes applied to an API definition without editing it, kept in overlays/<definition>.overlay.yaml).
 *
 * One mock of each kind per workspace session, on localhost. Both are in the status bar's Running list and are closed
 * with the workspace.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import {
  ApsError,
  applyOverlay,
  asyncApiWsMockText,
  atomicWriteAsync,
  loadWsMock,
  parseMockFaults,
  specFileToRead,
  startGrpcMockServer,
  startWsMockServer,
  type GrpcMockServer,
  type OverlayResult,
  type ProtoFile,
  type WsMockServer,
} from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { graphqlMockHandlers } from './graphql-mock.js';
import { closeSimulation, simulationHandlers, simulationItems } from './simulations.js';

interface ExtraMocks {
  grpc?: GrpcMockServer;
  ws?: WsMockServer;
  /** The last messages of the WebSocket mock, newest last (what the dialog lists). */
  wsLog: Array<{ kind: string; client: number; text?: string; time: number }>;
  /** Starts and stops, one after the other: two at once would each close the old mock and keep their own new one, and the first would never be closed. */
  turn: Promise<unknown>;
  /** The window is told about the WebSocket mock's messages at most once per WS_EVENT_MS: when it was told last, and the timer of the next time. */
  wsTold: number;
  wsTell?: ReturnType<typeof setTimeout>;
}

const state = new WeakMap<Backend, ExtraMocks>(); // bounded: weak, one entry per live backend
const of = (be: Backend): ExtraMocks => {
  let s = state.get(be);
  if (!s) state.set(be, (s = { wsLog: [], turn: Promise.resolve(), wsTold: 0 }));
  return s;
};

/** Run `fn` when the starts and stops asked for before it are done (also the ones that failed). */
function inTurn<T>(be: Backend, fn: () => Promise<T>): Promise<T> {
  const s = of(be);
  const mine = s.turn.then(fn, fn);
  s.turn = mine.catch(() => undefined);
  return mine;
}

/** A mock that pushes every 50 ms to 200 clients has thousands of messages a second: the window hears of them a few times a second. */
const WS_EVENT_MS = 250;
function tellWindow(be: Backend, s: ExtraMocks): void {
  if (s.wsTell) return;
  s.wsTell = setTimeout(() => {
    s.wsTell = undefined;
    s.wsTold = Date.now();
    be.host.emit('mock.ws.event', { clients: s.ws?.clients() ?? 0 });
  }, Math.max(0, WS_EVENT_MS - (Date.now() - s.wsTold)));
  s.wsTell.unref?.();
}
const quiet = (s: ExtraMocks) => {
  clearTimeout(s.wsTell);
  s.wsTell = undefined;
};

const WS_MOCK_FILE = 'mocks/websocket.ws-mock.yaml';
const SPEC_PATH = /^specs\/[^/\\]+\.(ya?ml|json)$/i;
const WS_LOG_MAX = 200;

/** What a new WebSocket mock starts as: one of each thing a definition can say. */
export const WS_MOCK_SAMPLE = `name: Orders feed
# sent to every client when it connects
onConnect:
  - '{"type":"welcome","id":"{{$guid}}"}'
rules:
  # the first rule whose \`when\` fits answers: equals, contains, matches (a regular expression) or json (fields of a JSON message)
  - when: { equals: ping }
    reply: pong
  - when: { json: { type: subscribe } }
    reply:
      - '{"type":"subscribed","channel":"{{json.channel}}"}'
      - '{"type":"order","channel":"{{json.channel}}","id":"{{$randomInt}}"}'
  - when: { contains: bye }
    reply: goodbye
    close: { code: 1000 }
# a push to every client, on a timer
every: { ms: 5000, send: '{"type":"heartbeat","at":"{{$isoTimestamp}}"}' }
# what no rule answers comes back as it was sent
echo: true
`;

/** The overlay kept beside a definition: specs/clinic.yaml → overlays/clinic.overlay.yaml. */
const overlayFileOf = (spec: string) => `overlays/${posix.basename(spec).replace(/\.(ya?ml|json)$/i, '')}.overlay.yaml`;

const OVERLAY_SAMPLE = `overlay: 1.0.0
info:
  title: Public version
  version: 1.0.0
actions:
  # merge fields into what the target selects
  - target: $.info
    update:
      description: Public operations only.
  # take what the target selects out of the document
  - target: $.paths[?(@property.match(/^\\/internal/))]
    remove: true
`;

/** The running ones, for the status bar's list. */
export function extraMockItems(be: Backend): Array<{ kind: 'grpc-mock' | 'ws-mock' | 'simulation'; id: string; label: string; detail: string }> {
  const s = state.get(be);
  return [...(s?.grpc ? [{ kind: 'grpc-mock' as const, id: 'grpc-mock', label: 'gRPC mock', detail: s.grpc.address }] : []), ...(s?.ws ? [{ kind: 'ws-mock' as const, id: 'ws-mock', label: 'WebSocket mock', detail: s.ws.url }] : []), ...simulationItems(be)];
}

/** Close them, and the simulation (the workspace is left, or the app ends). */
export async function closeExtraMocks(be: Backend): Promise<void> {
  const simulation = closeSimulation(be).catch(() => undefined);
  await closeOwn(be);
  await simulation;
}
async function closeOwn(be: Backend): Promise<void> {
  if (!state.has(be)) return;
  // (in turn: a start that is under way finishes first, so what it started is closed too)
  await inTurn(be, async () => {
    const s = of(be);
    const open = [s.grpc?.close(), s.ws?.close()];
    s.grpc = undefined;
    s.ws = undefined;
    s.wsLog.length = 0;
    quiet(s);
    await Promise.allSettled(open);
  });
}

export function extraMockHandlers(be: Backend): Handlers {
  const grpcStatus = () => {
    const m = of(be).grpc;
    return m ? { address: m.address, methods: m.methods } : null;
  };
  const wsStatus = () => {
    const s = of(be);
    return s.ws ? { url: s.ws.url, clients: s.ws.clients(), log: s.wsLog.slice(-50) } : null;
  };
  return {
    /** Serve every method of these .proto files with fake, correctly typed data (plaintext, localhost). A running one is replaced. */
    'mock.grpc.start': async ({ protos: protoFiles, port, faults, delayMs }: { protos: ProtoFile[]; port?: number; faults?: Record<string, unknown>; delayMs?: number }) => {
      if (!Array.isArray(protoFiles) || !protoFiles.length) throw new ApsError('ValidationError', 'Load the proto files of the service first: a gRPC mock is built from them');
      return inTurn(be, async () => {
        const s = of(be);
        const next = await startGrpcMockServer(protoFiles, { port: port ?? 0, delayMs, faults: parseMockFaults(faults ?? {}) });
        await s.grpc?.close().catch(() => undefined);
        s.grpc = next;
        return grpcStatus();
      });
    },
    'mock.grpc.stop': () =>
      inTurn(be, async () => {
        const s = of(be);
        await s.grpc?.close().catch(() => undefined);
        s.grpc = undefined;
        return true;
      }),
    'mock.grpc.status': grpcStatus,

    /** The WebSocket mock's definition as kept in the workspace, or the sample a new one starts as. */
    'mock.ws.read': () => {
      const file = be.ws.safePath(WS_MOCK_FILE);
      return existsSync(file) ? { text: readFileSync(file, 'utf8'), path: WS_MOCK_FILE, saved: true } : { text: WS_MOCK_SAMPLE, path: WS_MOCK_FILE, saved: false };
    },
    /** A definition checked without starting anything: what the dialog shows while it is typed. */
    'mock.ws.check': ({ text }: { text: string }) => {
      const def = loadWsMock(text);
      return { name: def.name, rules: def.rules?.length ?? 0, onConnect: def.onConnect?.length ?? 0, every: def.every?.ms, echo: !!def.echo, ...(def.paths ? { paths: Object.keys(def.paths) } : {}) };
    },
    /** A definition made from an AsyncAPI document of the workspace: its WebSocket channels, each at its path. Nothing is written. */
    'mock.ws.fromAsyncApi': ({ path }: { path: string }) => ({ text: asyncApiWsMockText(readFileSync(specFileToRead(be.ws, path), 'utf8')) }),
    /** Start the mock from this definition (saved to mocks/websocket.ws-mock.yaml, so it travels with the workspace). A running one is replaced. */
    'mock.ws.start': async ({ text, port }: { text: string; port?: number }) => {
      const def = loadWsMock(text);
      return inTurn(be, async () => {
        const s = of(be);
        const file = be.ws.safePath(WS_MOCK_FILE);
        mkdirSync(dirname(file), { recursive: true });
        await atomicWriteAsync(file, text);
        s.wsLog.length = 0;
        const next = await startWsMockServer(def, {
          port: port ?? 0,
          onEvent: (e) => {
            s.wsLog.push({ kind: e.kind, client: e.client, ...(e.text !== undefined ? { text: e.text.slice(0, 2000) } : {}), time: Date.now() });
            if (s.wsLog.length > WS_LOG_MAX) s.wsLog.splice(0, s.wsLog.length - WS_LOG_MAX);
            tellWindow(be, s);
          },
        });
        await s.ws?.close().catch(() => undefined);
        s.ws = next;
        return wsStatus();
      });
    },
    /** A message to every connected client (a push, as a server would send one). */
    'mock.ws.broadcast': ({ text }: { text: string }) => {
      const m = of(be).ws;
      if (!m) throw new ApsError('ValidationError', 'The WebSocket mock is not running');
      return { sent: m.broadcast(String(text ?? '')) };
    },
    'mock.ws.stop': () =>
      inTurn(be, async () => {
        const s = of(be);
        await s.ws?.close().catch(() => undefined);
        s.ws = undefined;
        quiet(s);
        return true;
      }),
    'mock.ws.status': wsStatus,
    ...simulationHandlers(be),
    ...graphqlMockHandlers(be),

    /** The overlay kept for a definition (overlays/<name>.overlay.yaml), or the sample a new one starts as. */
    'openapi.overlay.read': ({ path }: { path: string }) => {
      if (!SPEC_PATH.test(path ?? '')) throw new ApsError('ValidationError', `Not an API definition in specs/: ${path ?? ''}`);
      const rel = overlayFileOf(path);
      const file = be.ws.safePath(rel);
      return existsSync(file) ? { text: readFileSync(file, 'utf8'), path: rel, saved: true } : { text: OVERLAY_SAMPLE, path: rel, saved: false };
    },
    /**
     * An overlay applied to a definition: what each action did, and the result. Nothing is written unless asked:
     * `saveOverlay` keeps the overlay beside the definition, `saveAs` writes the result as another definition in specs/
     * (never over the one it was made from, and over another one that is there only with `overwrite`: the error of a
     * refusal carries `details.exists`, so the window can ask and call again).
     */
    'openapi.overlay.apply': async ({ path, overlay, strict, saveOverlay, saveAs, overwrite }: { path: string; overlay: string; strict?: boolean; saveOverlay?: boolean; saveAs?: string; overwrite?: boolean }): Promise<OverlayResult & { overlayPath?: string; savedAs?: string }> => {
      if (!SPEC_PATH.test(path ?? '')) throw new ApsError('ValidationError', `Not an API definition in specs/: ${path ?? ''}`);
      const result = applyOverlay(readFileSync(be.ws.safePath(path), 'utf8'), overlay, { strict });
      // where the result goes is checked before anything is written (the overlay is not kept when the result is refused)
      let savedAs: string | undefined;
      if (saveAs?.trim()) {
        const name = saveAs.trim().replace(/\\/g, '/').replace(/^specs\//, '');
        const ext = result.format === 'json' ? '.json' : '.yaml';
        savedAs = `specs/${/\.(ya?ml|json)$/i.test(name) ? name : `${name}${ext}`}`;
        if (!SPEC_PATH.test(savedAs)) throw new ApsError('ValidationError', `"${saveAs}" is not a file name for specs/ (letters, digits, - and _; no folders)`);
        if (savedAs.toLowerCase() === path.toLowerCase()) throw new ApsError('ValidationError', 'Save the result under another name: an overlay leaves the definition it is applied to as it is');
        if (overwrite !== true && existsSync(be.ws.safePath(savedAs)))
          throw new ApsError('ValidationError', `${savedAs} is already there: another API definition would be replaced`, {
            suggestions: ['Save the result under another name, or replace the definition that is there (overwrite: true).'],
            details: { exists: true, path: savedAs },
          });
      }
      let overlayPath: string | undefined;
      if (saveOverlay) {
        overlayPath = overlayFileOf(path);
        const file = be.ws.safePath(overlayPath);
        mkdirSync(dirname(file), { recursive: true });
        await atomicWriteAsync(file, overlay);
      }
      if (savedAs) await atomicWriteAsync(be.ws.safePath(savedAs), result.text);
      return { ...result, ...(overlayPath ? { overlayPath } : {}), ...(savedAs ? { savedAs } : {}) };
    },
  };
}
