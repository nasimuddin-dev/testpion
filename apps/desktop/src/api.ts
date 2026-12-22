/**
 * Renderer ↔ backend bridge. In Electron this is the preload IPC bridge; in browser development
 * mode it is an HTTP/SSE bridge proxied by Vite. The UI never executes network calls itself.
 */
import { RPC_VERSION } from '@testpion/shared';
import type { RpcParamsOf, RpcResults, TypedRpcMethod } from './lib/rpc-methods';

export interface NormalizedError {
  kind: string;
  message: string;
  what: string;
  why: string;
  suggestions: string[];
  details?: Record<string, unknown>;
}

/** What a call can say about itself: an id of its own, to cancel it with `cancelCall` (the backend's `rpc.cancel`). */
export interface CallOptions {
  requestId?: string;
}

interface Bridge {
  kind: 'electron' | 'web';
  platform: string;
  invoke(method: string, params?: unknown, meta?: CallOptions): Promise<any>;
  on(channel: string, cb: (payload: any) => void): () => void;
  /** Electron on Windows / Linux: the app draws the title bar (window buttons over the top bar's right end). */
  titleBar?: boolean;
  /** Screenshot and e2e runs (electron/main.ts capture mode). */
  capture?: boolean;
  /**
   * The desktop shell lets the page stop the window's close to ask about unsaved work, and still quits, reloads and
   * installs an update when it means to (it answers `will-prevent-unload` for those). Without it the page does not stop
   * a close in the desktop app: a stopped quit would leave the window open over a backend that has already shut down.
   */
  closeGuard?: boolean;
  titleBarColors?(color: string, symbolColor: string, height?: number): void;
  /** Open the application menu (File, Edit, View …) at a point of the window. */
  appMenu?(x: number, y: number): void;
}

declare global {
  interface Window {
    aps?: Bridge;
  }
}

function webBridge(): Bridge {
  // the dev server's proxy adds the bridge token as a header (vite.config.ts): the page never holds it, and no URL carries it
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  let es: EventSource | undefined;
  const connect = () => {
    es = new EventSource('/__aps/events');
    es.onmessage = (m) => {
      const { channel, payload } = JSON.parse(m.data);
      for (const l of listeners.get(channel) ?? []) l(payload);
    };
  };
  return {
    kind: 'web',
    platform: navigator.platform.toLowerCase().includes('mac') ? 'darwin' : navigator.platform.toLowerCase().includes('win') ? 'win32' : 'linux',
    async invoke(method, params, meta) {
      const res = await fetch('/__aps/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params, requestId: meta?.requestId, rpcVersion: RPC_VERSION }) });
      const r = await res.json();
      if (!r.ok) throw Object.assign(new Error(r.error?.message ?? 'Error'), r.error);
      return r.data;
    },
    on(channel, cb) {
      if (!es) connect();
      const set = listeners.get(channel) ?? listeners.set(channel, new Set()).get(channel)!;
      set.add(cb);
      return () => set.delete(cb);
    },
  };
}

const electronBridge = (aps: Bridge & { rpc?(method: string, params?: unknown, meta?: CallOptions): Promise<{ ok: boolean; data?: unknown; error?: NormalizedError }> }): Bridge =>
  aps.rpc
    ? {
        ...aps,
        async invoke(method, params, meta) {
          const r = await aps.rpc!(method, params, meta);
          // thrown here, on the page's side of the context bridge, the error keeps its kind, suggestions and details
          if (!r.ok) throw Object.assign(new Error(r.error?.message ?? 'Error'), r.error);
          return r.data;
        },
      }
    : aps;

export const bridge: Bridge = window.aps ? electronBridge(window.aps) : webBridge();

/** URL of an isolated tp.visualizer page (its own origin and security policy; see the backend). */
export function visualizationUrl(id: string): string {
  return bridge.kind === 'electron' ? `tpviz://${id}/` : `/__aps/viz/${id}`;
}

// browser development mode only: expose the bridge for debugging from the devtools console
if (bridge.kind === 'web' && import.meta.env.DEV) (window as unknown as { __aps: Bridge }).__aps = bridge;

/**
 * What a call the backend refused can do instead of failing: given the error, the method and the parameters, the
 * parameters to call again with (the production guard's confirmation adds allowProduction), or undefined to fail.
 * One for the whole window (lib/production-guard.ts registers it), so every view's sends and runs get the same answer.
 */
type Recovery = (e: unknown, method: string, params: unknown) => Promise<unknown | undefined> | undefined;
let recovery: Recovery | undefined;
export function setCallRecovery(fn: Recovery | undefined): void {
  recovery = fn;
}

/**
 * A whole-document save refused with a ConflictError (the file changed outside this window since it was read): the handler asks the
 * person and answers the parameters to save again with (Keep mine), what was taken instead (Take theirs, Open both: `taken` with the
 * version on disk), or undefined to fail (Cancel). One for the whole window (lib/save-conflict.ts).
 *
 * A save that ended with the version on disk did NOT save the caller's version: `call` rejects with a `ConflictResolved` error (see
 * `isConflictResolved`), so no caller goes on as if its own text were saved ("Saved", edits marked clean). The person was already told
 * by the handler: `toastError` and the unhandled-rejection net say nothing more. A caller that shows the item reloads it in its catch.
 */
type ConflictHandler = (info: { method: string; params: unknown; error: NormalizedError }) => Promise<{ params: unknown } | { taken: 'theirs' | 'both'; theirs: unknown } | undefined>;
let conflictHandler: ConflictHandler | undefined;
export function setConflictHandler(fn: ConflictHandler | undefined): void {
  conflictHandler = fn;
}

/** The error of a save whose conflict was settled by taking the version on disk (`details.theirs`); not a failure to report. */
export function conflictResolved(taken: 'theirs' | 'both', theirs: unknown): Error & NormalizedError {
  return Object.assign(new Error('The version on disk was kept'), { kind: 'ConflictResolved', what: 'The version on disk was kept', why: '', suggestions: [] as string[], details: { taken, theirs } as Record<string, unknown> });
}
export const isConflictResolved = (e: unknown): e is NormalizedError & { details: { taken: 'theirs' | 'both'; theirs: unknown } } => (e as { kind?: string } | undefined)?.kind === 'ConflictResolved';

export function call<M extends TypedRpcMethod>(method: M, params?: RpcParamsOf<M>, opts?: CallOptions): Promise<RpcResults[M]>;
export function call<T = any>(method: string, params?: unknown, opts?: CallOptions): Promise<T>;
export async function call(method: string, params?: unknown, opts?: CallOptions): Promise<any> {
  try {
    const r = await bridge.invoke(method, params, opts);
    if (method === 'app.info') checkRpcVersion(r?.rpcVersion);
    return r;
  } catch (e) {
    if ((e as { kind?: string })?.kind === 'ConflictError' && conflictHandler) {
      const answer = await conflictHandler({ method, params, error: asError(e) });
      if (!answer) throw e;
      if ('taken' in answer) throw conflictResolved(answer.taken, answer.theirs);
      return bridge.invoke(method, answer.params);
    }
    const again = recovery && (await recovery(e, method, params));
    if (again === undefined) throw e;
    return bridge.invoke(method, again);
  }
}

/** Stop a call that was made with `{ requestId }` (its work stops where it checks its signal; the call answers CancelledError). */
export function cancelCall(requestId: string): Promise<boolean> {
  return call<boolean>('rpc.cancel', { id: requestId });
}

/**
 * The window and the engine must speak the same RPC contract (RPC_VERSION): a hosted engine may be newer or older than the page that
 * is open. An engine that does not say (it predates the field) is accepted; a different version is refused with what to do.
 */
export function checkRpcVersion(engine: unknown): void {
  if (engine === undefined || engine === RPC_VERSION) return;
  throw Object.assign(new Error(`This window speaks version ${RPC_VERSION} of the TestPion interface and the engine speaks ${String(engine)}.`), {
    kind: 'ConfigurationError',
    what: 'The window and the engine do not match',
    why: 'They were built from different versions.',
    suggestions: ['Reload the page (or restart the app) so both load the same version.'],
  });
}

export function on<T = any>(channel: string, cb: (payload: T) => void): () => void {
  return bridge.on(channel, cb);
}

export function asError(e: unknown): NormalizedError {
  const x = e as Partial<NormalizedError> & { message?: string };
  return {
    kind: x?.kind ?? 'Error',
    message: x?.message ?? String(e),
    what: x?.what ?? x?.message ?? String(e),
    why: x?.why ?? '',
    suggestions: x?.suggestions ?? [],
    details: x?.details,
  };
}

export const isMac = bridge.platform === 'darwin';
export const modKey = isMac ? '⌘' : 'Ctrl';
