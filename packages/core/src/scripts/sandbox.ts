import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from 'quickjs-emscripten-core';
import { EPILOGUE, PRELUDE } from './prelude.js';
import { dynamicValue } from '../vars/dynamic.js';
import { validateSchema } from '../eval/checks.js';
import { MOMENT_SOURCE } from './moment.js';
import { BRUNO_SOURCE, USES_BRUNO } from './bruno.js';
import { queryHtml } from './html.js';
import { currentScriptRunner } from './script-runner.js';
import { ApsError } from '../errors.js';
import { sleep } from '../util/concurrency.js';
import { withoutTypes } from './typescript.js';
import { MAX_TIMER_WAIT_MS } from './script-watchdog.js';

const USES_MOMENT = /\bmoment\b/;
const USES_LODASH = /(^|[^\w$.])_\s*[.(]|require\s*\(\s*['"]lodash['"]/;
import type { CookieJarOp, StoredCookie } from '../cookies/cookie-jar.js';

/**
 * User scripts run inside QuickJS compiled to WebAssembly — a separate JS engine with its
 * own heap. Scripts have no access to the filesystem, network, processes, Node APIs or the
 * host realm. Data is passed in and out as JSON only; the only host functions exposed are
 * pure crypto/encoding/uuid helpers. CPU time and memory are bounded.
 *
 * The API is Postman-compatible (`tp.*`, with `pm.*` and `postman.*` for Postman scripts, `tests[...]`, CryptoJS); `aps` is an alias.
 */

export type ScriptScope = 'environment' | 'globals' | 'collectionVariables';

export interface ScriptInput {
  /** Merged variables (all scopes) — `tp.variables`. */
  variables: Record<string, unknown>;
  environment?: Record<string, unknown>;
  globals?: Record<string, unknown>;
  collectionVariables?: Record<string, unknown>;
  iterationData?: Record<string, unknown>;
  request?: { method: string; url: string; headers: Array<{ key: string; value: string; enabled?: boolean }>; body?: string };
  response?: { status?: number; headers?: Array<[string, string]>; body?: string; time?: number };
  cookies?: Record<string, string>;
  /** Snapshot of the workspace cookie jar for `tp.cookies.jar()`. */
  jar?: StoredCookie[];
  /** Responses to `tp.sendRequest` calls from earlier passes (set by the host). */
  sent?: Array<{ key: string; response?: ScriptHttpResponse; error?: string }>;
  info?: { requestName?: string; requestId?: string; iteration?: number; iterationCount?: number; environmentName?: string };
  /** The clock, random and uuid values of the earlier passes of a script that sends requests (set by the host: they answer the same on every pass). */
  tape?: Record<string, unknown[]>;
  /** Arbitrary extra data exposed as `tp.data` (e.g. LLM output, MCP result). */
  data?: unknown;
}

export interface ScriptOutput {
  /** Local variables set via `tp.variables.set` (runtime scope). */
  vars: Record<string, unknown>;
  unset: string[];
  /** Values set via tp.environment / tp.globals / tp.collectionVariables. */
  scopeSets: Record<ScriptScope, Record<string, unknown>>;
  scopeUnsets: Record<ScriptScope, string[]>;
  tests: Array<{ name: string; passed: boolean; message?: string; skipped?: boolean }>;
  logs: string[];
  request?: ScriptInput['request'];
  /** `postman.setNextRequest(name)`: undefined = not called, null = stop the run. */
  nextRequest?: string | null;
  skipRequest?: boolean;
  /** Changes made through `tp.cookies.jar()` (apply with `applyCookieJarOps`). */
  jarOps?: CookieJarOp[];
  /** `tp.sendRequest` calls the host has not answered yet (internal to the replay loop). */
  pendingRequests?: Array<{ key: string; request: ScriptHttpRequest }>;
  /** The values of this pass that the next one answers again (internal to the replay loop). */
  tape?: Record<string, unknown[]>;
  /** `tp.visualizer.set(template, data)`: undefined = not called, null = `tp.visualizer.clear()`. */
  visualizer?: { template: string; data: unknown; options?: unknown } | null;
  /** Requests sent through `tp.sendRequest`, for logs and the console. */
  sentRequests?: Array<{ method: string; url: string; status?: number; error?: string; durationMs?: number }>;
  error?: string;
  durationMs: number;
}

/** A request made with `tp.sendRequest` (Postman request object or URL, normalised in the sandbox). */
export interface ScriptHttpRequest {
  method: string;
  url: string;
  headers: Array<{ key: string; value: string }>;
  body?: string | { urlencoded: Array<{ key: string; value: string }> };
}
export interface ScriptHttpResponse {
  status: number;
  statusText?: string;
  headers: Array<[string, string]>;
  body: string;
  time?: number;
}
/** Sends `tp.sendRequest` requests for the host (network, auth-free, with its own timeout). */
export type ScriptRequestSender = (req: ScriptHttpRequest) => Promise<ScriptHttpResponse>;

export interface ScriptOptions {
  timeoutMs?: number;
  memoryMb?: number;
  /** Enables `tp.sendRequest`. Without it, calls are reported as unavailable. */
  sendRequest?: ScriptRequestSender;
  /** Stops the script (a worker is ended; in this thread it is checked between passes). */
  signal?: AbortSignal;
  /** Most `tp.sendRequest` calls per script run (default 20). */
  maxRequests?: number;
  /** Source of a workspace script package, for `tp.require(name)`. */
  requirePackage?: (name: string) => string | undefined;
  /** Told before the engine waits for a timer the script awaits (a worker's watchdog does not count the wait as work). */
  onSleep?: (ms: number) => void;
}

/** The most timer callbacks of one script. */
const MAX_TIMERS = 1000;

/**
 * One at a time: every entry point uses the one runtime of the process (its memory limit, its interrupt handler, the pooled
 * context), and a script that awaits a timer gives the thread back while it waits. The next call starts when this one has ended.
 */
let engineQueue: Promise<unknown> = Promise.resolve(); // bounded: one promise, the end of the queue of the one engine of this thread
function withEngine<T>(fn: () => Promise<T>): Promise<T> {
  const run = engineQueue.then(fn, fn);
  engineQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** A workspace script package, without its types when it is TypeScript; one that cannot run throws where it is required. */
function packageSource(name: string): string | undefined {
  const source = current.requirePackage?.(name);
  if (source === undefined) return undefined;
  const { code, error } = withoutTypes(source);
  return error ? `throw new Error(${JSON.stringify(error)})` : code;
}

const emptyScopes = () => ({
  scopeSets: { environment: {}, globals: {}, collectionVariables: {} } as ScriptOutput['scopeSets'],
  scopeUnsets: { environment: [], globals: [], collectionVariables: [] } as ScriptOutput['scopeUnsets'],
});

// QuickJS (an 800 KB wasm blob) loads on the first script, not at startup.
let modulePromise: Promise<QuickJSWASMModule> | undefined;
function getModule(): Promise<QuickJSWASMModule> {
  return (modulePromise ??= (async () => {
    const [core, variant] = await Promise.all([import('quickjs-emscripten-core'), import('@jitl/quickjs-singlefile-mjs-release-sync')]);
    return core.newQuickJSWASMModuleFromVariant(variant.default as never);
  })());
}

/*
 * One runtime per process and one long-lived context: parsing the 44 KB prelude costs ~4.5 ms and lodash
 * ~13 ms, so they are evaluated once per context. The prelude is wrapped in a factory that rebuilds every
 * per-run object (tp, pm, tests, the scopes …) and assigns them to global `let` bindings before each script,
 * so no script sees another's variables, tests or logs. After a script the guard deletes globals it added and
 * verifies that the intrinsics (and the shared libraries) are untouched; a script that changed them, timed
 * out, ran out of memory or failed in the engine spends the context and the next script gets a fresh one.
 */
const PRELUDE_NAMES = [...new Set([...PRELUDE.matchAll(/^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]))];
const PRELUDE_SCRIPT = `let ${PRELUDE_NAMES.join(', ')};
(function () {
  const setup = function (__input_json) {
${PRELUDE}
return { ${PRELUDE_NAMES.join(', ')} };
  };
  return function (json) { ({ ${PRELUDE_NAMES.join(', ')} } = setup(json)); };
})();`;
/**
 * The clock and the random numbers of a context go through the run's tape (prelude.ts `__tape`), so a script that is run again
 * for tp.sendRequest sees the values of its first pass. Installed once per context, before the guard's snapshot.
 */
const TAPED_SCRIPT = String.raw`(function () {
  const D = Date, now = D.now, random = Math.random;
  const tapeNow = () => (typeof __tape === 'function' ? __tape(() => now()) : now());
  function TapedDate(...a) {
    if (!new.target) return new D(tapeNow()).toString();
    return Reflect.construct(D, a.length ? a : [tapeNow()], new.target);
  }
  TapedDate.prototype = D.prototype;
  const hide = (o, k, value) => Object.defineProperty(o, k, { value, writable: true, enumerable: false, configurable: true });
  Object.defineProperty(TapedDate, 'prototype', { writable: false, enumerable: false, configurable: false });
  Object.defineProperty(TapedDate, 'name', { value: 'Date', configurable: true });
  Object.defineProperty(TapedDate, 'length', { value: 7, configurable: true });
  hide(TapedDate, 'now', function now() { return tapeNow(); });
  hide(TapedDate, 'parse', D.parse);
  hide(TapedDate, 'UTC', D.UTC);
  hide(D.prototype, 'constructor', TapedDate);
  hide(globalThis, 'Date', TapedDate);
  hide(Math, 'random', function random() { return typeof __tape === 'function' ? __tape(() => random0()) : random0(); });
  function random0() { return random.call(Math); }
})()`;
const GUARD_SCRIPT = String.raw`(function () {
  const listed = () => [globalThis, Object, Object.prototype, Function, Function.prototype, Array, Array.prototype, String, String.prototype, Number, Number.prototype, Boolean, Boolean.prototype, Symbol, Symbol.prototype, Date, Date.prototype, RegExp, RegExp.prototype, Error, Error.prototype, EvalError.prototype, RangeError.prototype, ReferenceError.prototype, SyntaxError.prototype, TypeError.prototype, URIError.prototype, Map, Map.prototype, Set, Set.prototype, WeakMap.prototype, WeakSet.prototype, Promise, Promise.prototype, Reflect, JSON, Math, BigInt, BigInt.prototype, ArrayBuffer, ArrayBuffer.prototype, DataView.prototype, Object.getPrototypeOf(Uint8Array), Object.getPrototypeOf(Uint8Array.prototype), Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())), Object.getPrototypeOf([][Symbol.iterator]()), Object.getPrototypeOf(new Map()[Symbol.iterator]()), Object.getPrototypeOf(new Set()[Symbol.iterator]()), Object.getPrototypeOf(''[Symbol.iterator]()), Object.getPrototypeOf(function* () {}), Object.getPrototypeOf(function* () {}).prototype, Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(async function* () {}), Object.getPrototypeOf(async function* () {}).prototype];
  // the listed intrinsics, then everything the global object holds (every constructor and namespace) with its prototype
  const baseRoots = () => {
    const out = [];
    const add = (o) => { if (o !== null && (typeof o === 'object' || typeof o === 'function') && out.indexOf(o) < 0) out.push(o); };
    for (const o of listed()) add(o);
    for (const k of Reflect.ownKeys(globalThis)) {
      const d = Object.getOwnPropertyDescriptor(globalThis, k);
      const v = d ? d.value : undefined;
      add(v);
      if (typeof v === 'function') { const p = Object.getOwnPropertyDescriptor(v, 'prototype'); add(p ? p.value : undefined); }
    }
    return out;
  };
  // a library's shared objects: the global, its prototype, and what scripts conventionally mutate
  const libRoots = (name) => {
    const v = globalThis[name];
    if (!v || (typeof v !== 'object' && typeof v !== 'function')) return [];
    const r = [v];
    if (v.prototype) r.push(v.prototype);
    if (name === '_' && v.templateSettings) r.push(v.templateSettings, v.templateSettings.imports);
    if (name === 'moment') r.push(Object.getPrototypeOf(v(0)));
    return r;
  };
  // of each object: its prototype, whether it can still be extended, and every own property (value or accessors, and its flags:
  // a frozen or sealed intrinsic has the same values but would fail the next script)
  const flags = (d) => (d.writable ? 1 : 0) + (d.enumerable ? 2 : 0) + (d.configurable ? 4 : 0);
  const snapOf = (roots) => {
    const snap = [];
    for (const o of roots) { const keys = Reflect.ownKeys(o); snap.push(o, Object.getPrototypeOf(o), Object.isExtensible(o), keys.length); for (const k of keys) { const d = Object.getOwnPropertyDescriptor(o, k); snap.push(k, d.value, d.get, d.set, flags(d)); } }
    return snap;
  };
  const same = (roots, snap) => {
    let i = 0;
    for (const o of roots) {
      const keys = Reflect.ownKeys(o);
      if (o !== snap[i++] || Object.getPrototypeOf(o) !== snap[i++] || Object.isExtensible(o) !== snap[i++] || keys.length !== snap[i++]) return false;
      for (const k of keys) { const d = Object.getOwnPropertyDescriptor(o, k); if (k !== snap[i++] || !Object.is(d.value, snap[i++]) || d.get !== snap[i++] || d.set !== snap[i++] || flags(d) !== snap[i++]) return false; }
    }
    return i === snap.length;
  };
  let base = [];
  let globalKeys = new Set();
  const libs = {};
  const take = () => { base = snapOf(baseRoots()); globalKeys = new Set(Reflect.ownKeys(globalThis)); };
  const takeLib = (name) => { libs[name] = snapOf(libRoots(name)); };
  const check = () => {
    for (const name of Object.keys(libs)) if (globalThis[name] !== undefined && !same(libRoots(name), libs[name])) return false;
    for (const k of Reflect.ownKeys(globalThis)) if (!globalKeys.has(k)) { try { delete globalThis[k]; } catch (e) {} if (Object.prototype.hasOwnProperty.call(globalThis, k)) return false; }
    return same(baseRoots(), base);
  };
  return { take, takeLib, check };
})()`;

interface Slot {
  vm: QuickJSContext;
  /** `reset(inputJson)`: rebuilds the per-run API objects. */
  reset: QuickJSHandle;
  /** Guard: `take()` snapshots the shared state, `check()` verifies it and removes added globals. */
  take: QuickJSHandle;
  takeLib: QuickJSHandle;
  check: QuickJSHandle;
  /** Loaded libraries' globals, held by the host and installed only for the scripts that use them. */
  libs: Map<string, Array<[name: string, handle: QuickJSHandle]>>;
  /** Scripts run in this context; it is replaced after MAX_SLOT_USES to bound what unreachable leftovers it can hold. */
  uses: number;
  /** Heap in use after the first run (the prelude and libraries); what grows past it is what scripts left behind. */
  baseline?: number;
}
const MAX_SLOT_USES = 2000;
/** A context is replaced when scripts left more than this share of the memory limit in its heap (unreachable garbage counts against the next script). */
const SLOT_RETAIN_SHARE = 0.25;

/** Heap bytes in use in the runtime now, or undefined when the engine cannot say. */
function heapUsed(rt: QuickJSRuntime, vm: QuickJSContext): number | undefined {
  try {
    const h = rt.computeMemoryUsage();
    const u = vm.dump(h) as { memory_used_size?: number } | undefined;
    h.dispose();
    return typeof u?.memory_used_size === 'number' ? u.memory_used_size : undefined;
  } catch {
    return undefined;
  }
}
let runtime: QuickJSRuntime | undefined;
let pooled: Slot | undefined;
/** Options of the script running now, read by the host functions. */
let current: ScriptOptions = {};

function getRuntime(mod: QuickJSWASMModule): QuickJSRuntime {
  if (!runtime) {
    runtime = mod.newRuntime();
    runtime.setMaxStackSize(1024 * 1024);
  }
  return runtime;
}

function unwrap(vm: QuickJSContext, r: { error: QuickJSHandle } | { value: QuickJSHandle }, what: string): QuickJSHandle {
  if ('error' in r) {
    const err = vm.dump(r.error);
    r.error.dispose();
    throw new Error(`${what}: ${typeof err === 'object' && err ? `${(err as { name?: string }).name}: ${(err as { message?: string }).message}` : String(err)}`);
  }
  return r.value;
}

function newSlot(rt: QuickJSRuntime): Slot {
  const vm = rt.newContext();
  try {
    const fn = (name: string, impl: (...args: string[]) => string) => {
      const h = vm.newFunction(name, (...args) => vm.newString(impl(...args.map((a) => String(vm.dump(a))))));
      vm.setProp(vm.global, name, h);
      h.dispose();
    };
    const alg = (a: string) => (HASHES.has(a) ? a : 'sha256');
    fn('__host_uuid', () => randomUUID());
    fn('__host_bytelen', (s) => String(Buffer.byteLength(s ?? '', 'utf8')));
    fn('__host_schema', (schema, data) => {
      try {
        const r = validateSchema(JSON.parse(schema ?? '{}'), JSON.parse(data ?? 'null'));
        return JSON.stringify({ valid: r.valid, errors: r.errors.slice(0, 5) });
      } catch (e) {
        return JSON.stringify({ valid: false, errors: [`invalid schema: ${(e as Error).message}`] });
      }
    });
    fn('__host_dynamic', (name) => JSON.stringify(dynamicValue(name ?? '') ?? null));
    // cheerio: CSS selectors over HTML, parsed on the host
    fn('__host_html', (html, path, op, selector) => {
      try {
        return JSON.stringify(queryHtml(html ?? '', JSON.parse(path || '[]') as number[], op ?? 'find', selector ?? ''));
      } catch (e) {
        return JSON.stringify({ error: (e as Error).message });
      }
    });
    fn('__host_package', (name) => {
      try {
        return JSON.stringify(packageSource(name ?? '') ?? null);
      } catch (e) {
        return JSON.stringify({ __error: (e as Error).message }); // the host failed (a worker: the main thread did not answer); not the same as "no such package"
      }
    });
    fn('__host_hash', (a, s) => createHash(alg(a)).update(s ?? '').digest('hex'));
    fn('__host_hmac', (a, key, s) => createHmac(alg(a), key ?? '').update(s ?? '').digest('hex'));
    fn('__host_b64', (s) => Buffer.from(s ?? '', 'utf8').toString('base64'));
    fn('__host_unb64', (s) => Buffer.from(s ?? '', 'base64').toString('utf8'));
    fn('__host_hex2b64', (h) => Buffer.from(h ?? '', 'hex').toString('base64'));
    fn('__host_b642hex', (s) => Buffer.from(s ?? '', 'base64').toString('hex'));
    fn('__host_hex2utf8', (h) => Buffer.from(h ?? '', 'hex').toString('utf8'));
    const reset = unwrap(vm, vm.evalCode(PRELUDE_SCRIPT, 'prelude.js'), 'script prelude');
    unwrap(vm, vm.evalCode(TAPED_SCRIPT, 'taped.js'), 'script clock').dispose();
    const guard = unwrap(vm, vm.evalCode(GUARD_SCRIPT, 'guard.js'), 'script guard');
    const take = vm.getProp(guard, 'take');
    const takeLib = vm.getProp(guard, 'takeLib');
    const check = vm.getProp(guard, 'check');
    guard.dispose();
    const slot: Slot = { vm, reset, take, takeLib, check, libs: new Map(), uses: 0 };
    snapshot(slot);
    return slot;
  } catch (e) {
    vm.dispose();
    throw e;
  }
}

function snapshot(slot: Slot) {
  const r = slot.vm.callFunction(slot.take, slot.vm.undefined);
  if (r.error) r.error.dispose();
  else r.value.dispose();
}

function disposeSlot(slot: Slot) {
  for (const h of [slot.reset, slot.take, slot.takeLib, slot.check]) if (h.alive) h.dispose();
  for (const lib of slot.libs.values()) for (const [, h] of lib) if (h.alive) h.dispose();
  slot.vm.dispose();
}

/** 74 KB of source that only a script with `_.` needs: read before the first one runs (`runScriptInThread`). */
let lodashSource = '';

/** Lodash, moment and Bruno's API: parsed once per context, present only in scripts that use them. */
const LIBS = [
  [USES_LODASH, () => lodashSource, 'lodash.js', ['_']],
  [USES_MOMENT, () => MOMENT_SOURCE, 'moment.js', ['moment']],
  [USES_BRUNO, () => BRUNO_SOURCE, 'bruno.js', ['bru', 'req', 'res', 'test']],
] as const;

/** Loads a library once: evaluates it, snapshots its objects for the guard, then takes its globals off the global object. */
function loadLib(slot: Slot, source: string, file: string, names: readonly string[]) {
  const vm = slot.vm;
  const lib = vm.evalCode(source, file);
  if (lib.error) lib.error.dispose();
  else lib.value.dispose();
  const handles: Array<[string, QuickJSHandle]> = [];
  for (const name of names) {
    const n = vm.newString(name);
    const r = vm.callFunction(slot.takeLib, vm.undefined, n);
    n.dispose();
    if (r.error) r.error.dispose();
    else r.value.dispose();
    handles.push([name, vm.getProp(vm.global, name)]);
  }
  slot.libs.set(file, handles);
  const del = vm.evalCode(`for (const n of ${JSON.stringify(names)}) delete globalThis[n];`);
  if (del.error) del.error.dispose();
  else del.value.dispose();
}

const HASHES = new Set(['md5', 'sha1', 'sha256', 'sha512']);

/**
 * Run a script. `tp.sendRequest` is supported by replaying: when a pass records requests the host
 * hasn't answered, they are sent and the script runs again from the start with the responses, so
 * callbacks run synchronously with real data. Only the last pass's results are kept.
 */
export async function runScriptInThread(source: string, input: ScriptInput, opts: ScriptOptions = {}): Promise<ScriptOutput> {
  const { code, error } = withoutTypes(source);
  if (error) return { vars: {}, unset: [], ...emptyScopes(), tests: [], logs: [], request: input.request, error, durationMs: 0 };
  if (opts.signal?.aborted) throw new ApsError('CancelledError', 'The script was cancelled');
  if (!lodashSource && USES_LODASH.test(code)) lodashSource = (await import('./lodash.generated.js')).LODASH_SOURCE;
  const max = opts.maxRequests ?? 20;
  const sent: NonNullable<ScriptInput['sent']> = [];
  const log: NonNullable<ScriptOutput['sentRequests']> = [];
  const t0 = performance.now();
  let tape: ScriptInput['tape'];
  for (let pass = 0; ; pass++) {
    const out = await runScriptOnce(code, { ...input, sent, ...(tape ? { tape } : {}) }, opts);
    const pending = out.pendingRequests ?? [];
    delete out.pendingRequests;
    // the next pass answers the clock, random numbers and uuids as this one did: the requests it builds are the same ones
    tape = out.tape ?? tape;
    delete out.tape;
    if (!pending.length) return { ...out, ...(log.length ? { sentRequests: log } : {}), durationMs: Math.round(performance.now() - t0) };
    if (!opts.sendRequest) {
      out.logs.push('tp.sendRequest is not available here: the callback did not run.');
      return out;
    }
    if (sent.length + pending.length > max || pass >= max) {
      out.error ??= `tp.sendRequest: more than ${max} requests in one script`;
      return { ...out, sentRequests: log };
    }
    for (const p of pending) {
      const r0 = performance.now();
      try {
        const response = await opts.sendRequest(p.request);
        sent.push({ key: p.key, response });
        log.push({ method: p.request.method, url: p.request.url, status: response.status, durationMs: Math.round(performance.now() - r0) });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        sent.push({ key: p.key, error });
        log.push({ method: p.request.method, url: p.request.url, error });
      }
    }
  }
}

/** Lines before the user's code in the evaluated source: the wrapper's first line (the prelude is a separate script). */
const USER_LINE_OFFSET = 1;

/**
 * Stack frames point into the evaluated source (prelude + wrapper + script). Keep the message and the
 * frames in the user's script, numbered as the user sees them ("at line 3:12").
 */
export function userErrorLines(error: string, offset: number, lines = Infinity): string {
  const [message, ...frames] = error.split('\n');
  const own = frames
    .map((f) => /user-script\.js:(\d+):(\d+)/.exec(f))
    .filter((m): m is RegExpExecArray => !!m && Number(m[1]) > offset && Number(m[1]) <= offset + lines)
    .map((m) => `    at line ${Number(m[1]) - offset}:${m[2]}`);
  return [message, ...own].join('\n');
}

function runScriptOnce(code: string, input: ScriptInput, opts: ScriptOptions = {}): Promise<ScriptOutput> {
  return withEngine(() => runScriptPass(code, input, opts));
}

async function runScriptPass(code: string, input: ScriptInput, opts: ScriptOptions = {}): Promise<ScriptOutput> {
  const t0 = performance.now();
  if (!code?.trim()) return { vars: {}, unset: [], ...emptyScopes(), tests: [], logs: [], request: input.request, durationMs: 0 };
  const mod = await getModule();
  const rt = getRuntime(mod);
  rt.setMemoryLimit((opts.memoryMb ?? 32) * 1024 * 1024);
  // (the time a script waits for a timer it awaits is not engine time: the deadline moves by it)
  let deadline = Date.now() + (opts.timeoutMs ?? 2000);
  let waited = 0;
  let waitCut = false;
  rt.setInterruptHandler(() => Date.now() > deadline);
  // One script at a time has the engine (withEngine), so one pooled context serves every script in turn.
  const slot = pooled ?? newSlot(rt);
  pooled = undefined;
  slot.uses++;
  let keep = false;
  try {
    current = opts;
    const vm = slot.vm;
    for (const [uses, source, file, names] of LIBS) {
      if (!uses.test(code)) continue;
      if (!slot.libs.has(file)) loadLib(slot, source(), file, names);
      for (const [name, h] of slot.libs.get(file)!) vm.setProp(vm.global, name, h);
    }
    let failure: QuickJSHandle | undefined;
    let json = '';
    const inputHandle = vm.newString(JSON.stringify(input));
    const reset = vm.callFunction(slot.reset, vm.undefined, inputHandle);
    inputHandle.dispose();
    if (reset.error) failure = reset.error;
    else reset.value.dispose();

    // The script is the body of an async function, so `await tp.sendRequest(…)` and `await tp.vault.get(…)`
    // work. A request that hasn't been sent yet leaves its promise pending: the run stops there, the host
    // sends it, and the next pass (a replay) goes on with the response.
    const wrapped = `(async function(){\n${code}\n})().then(() => { __main.done = true; }, (e) => { __main.done = true; __out.error = e && e.stack ? String(e) + '\\n' + e.stack : String(e); });`;
    if (!failure) {
      const started = vm.evalCode(wrapped, 'user-script.js');
      if (started.error) failure = started.error;
      else {
        started.value.dispose();
        const jobs = rt.executePendingJobs();
        if (jobs.error) failure = jobs.error;
      }
    }
    // The timers, one at a time in delay order, each followed by the promise jobs it started. A timer the script's body still
    // waits for (await new Promise((r) => setTimeout(r, 500))) is really waited for, MAX_TIMER_WAIT_MS in all; the others run at once.
    for (let n = 0; !failure && n < MAX_TIMERS; n++) {
      const poll = vm.evalCode('__timerPoll()', 'timers.js');
      if (poll.error) {
        failure = poll.error;
        break;
      }
      const [wait = -1, done = 1, replaying = 0] = vm.getString(poll.value).split('|').map(Number);
      poll.value.dispose();
      if (wait < 0) break;
      if (!done && !replaying && wait > 0) {
        const ms = Math.min(wait, MAX_TIMER_WAIT_MS - waited);
        if (ms < wait) waitCut = true;
        if (ms > 0) {
          opts.onSleep?.(ms);
          const before = Date.now();
          await sleep(ms, opts.signal);
          waited += ms;
          deadline += Date.now() - before;
        }
      }
      const ran = vm.evalCode('__timerRun()', 'timers.js');
      if (ran.error) failure = ran.error;
      else {
        ran.value.dispose();
        const jobs = rt.executePendingJobs();
        if (jobs.error) failure = jobs.error;
      }
    }
    if (!failure) {
      const finished = vm.evalCode(`${EPILOGUE}\nJSON.stringify(__out);`, 'epilogue.js');
      if (finished.error) failure = finished.error;
      else {
        json = vm.getString(finished.value);
        finished.value.dispose();
      }
    }
    if (failure) {
      const err = vm.dump(failure);
      failure.dispose();
      const msg = typeof err === 'object' && err ? `${(err as { name?: string }).name ?? 'Error'}: ${(err as { message?: string }).message ?? JSON.stringify(err)}` : String(err);
      return {
        vars: {},
        unset: [],
        ...emptyScopes(),
        tests: [],
        logs: [],
        request: input.request,
        error: /interrupted/i.test(msg) ? `Script timed out after ${opts.timeoutMs ?? 2000} ms` : msg,
        durationMs: Math.round(performance.now() - t0),
      };
    }
    // the context is reused only when the script left the shared state as it found it
    const checked = vm.callFunction(slot.check, vm.undefined);
    if (checked.error) checked.error.dispose();
    else {
      keep = vm.dump(checked.value) === true;
      checked.value.dispose();
    }
    if (Date.now() > deadline) keep = false;
    // memory a script left reachable only to the garbage collector counts against the next script: a context that holds much more
    // than it did after its first run is replaced instead of reused
    if (keep) {
      const gc = rt.executePendingJobs();
      if (gc.error) gc.error.dispose();
      const used = heapUsed(rt, vm);
      if (used !== undefined) {
        if (slot.baseline === undefined) slot.baseline = used;
        else if (used - slot.baseline > ((opts.memoryMb ?? 32) * 1024 * 1024) * SLOT_RETAIN_SHARE) keep = false;
      }
    }
    const out = JSON.parse(json) as Omit<ScriptOutput, 'durationMs'> & { error: string | null };
    if (waitCut) out.logs.push(`The script's timers waited ${MAX_TIMER_WAIT_MS / 1000} s in all, the most a script waits: the later ones ran without waiting.`);
    // an interrupt inside the async body is caught by its rejection handler
    if (out.error && /^InternalError: interrupted/.test(out.error)) out.error = `Script timed out after ${opts.timeoutMs ?? 2000} ms`;
    return { ...out, error: out.error ? userErrorLines(out.error, USER_LINE_OFFSET, code.split('\n').length) : undefined, request: out.request ?? undefined, durationMs: Math.round(performance.now() - t0) };
  } finally {
    rt.removeInterruptHandler();
    current = {};
    if (keep && !pooled && slot.uses < MAX_SLOT_USES) pooled = slot;
    else {
      disposeSlot(slot);
      // jobs an interrupted script left queued would run in the next script: start a clean runtime
      if (rt.hasPendingJob()) {
        rt.dispose();
        runtime = undefined;
      }
    }
  }
}

/** What an `if:` expression sees: the previous step's response and the variables. */
export interface ExpressionInput {
  status?: number;
  /** Header names in lower case. */
  headers?: Record<string, string>;
  body?: unknown;
  text?: string;
  vars?: Record<string, unknown>;
}

/**
 * Evaluate a flow's `if:` expression (`status == 200 && $.role == 'admin'`) in the script runtime, in a fresh context
 * of its own: no tp API, no host functions (no network, files, processes or require), only the data passed in as JSON,
 * a few milliseconds of CPU and a small heap. `$` and `body` are the response body, `status`, `headers`, `text` and
 * `vars` the rest. Answers the value, or the error (a syntax error, a timeout).
 */
export function evaluateExpressionInThread(expr: string, input: ExpressionInput, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<{ value?: unknown; error?: string }> {
  return withEngine(() => evaluateExpressionNow(expr, input, opts));
}

/**
 * Run a whole program (a PAC file with the functions it may call) the same way: a fresh context, no host functions, its own
 * time and memory. Answers its last value when that is text, or the error.
 */
export function evaluateSourceInThread(source: string, file: string, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<{ value?: string; error?: string }> {
  return withEngine(() => evaluateSourceNow(source, file, opts));
}

async function evaluateSourceNow(source: string, file: string, opts: { timeoutMs?: number; memoryMb?: number }, what = 'It'): Promise<{ value?: string; error?: string }> {
  const mod = await getModule();
  const rt = getRuntime(mod);
  const timeoutMs = opts.timeoutMs ?? 250;
  rt.setMemoryLimit((opts.memoryMb ?? 16) * 1024 * 1024);
  const deadline = Date.now() + timeoutMs;
  rt.setInterruptHandler(() => Date.now() > deadline);
  const vm = rt.newContext();
  try {
    const r = vm.evalCode(source, file);
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      const msg = typeof err === 'object' && err ? `${(err as { name?: string }).name ?? 'Error'}: ${(err as { message?: string }).message ?? JSON.stringify(err)}` : String(err);
      return { error: /interrupted/i.test(msg) ? `${what} took longer than ${timeoutMs} ms` : msg };
    }
    const value = vm.typeof(r.value) === 'string' ? vm.getString(r.value) : undefined;
    r.value.dispose();
    return { value };
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    // jobs of promises an expression made run out within its time (an endless one is interrupted), then the context goes
    if (rt.hasPendingJob()) {
      const j = rt.executePendingJobs();
      if (j.error) j.error.dispose();
    }
    rt.removeInterruptHandler();
    vm.dispose();
    if (rt.hasPendingJob()) {
      if (pooled) disposeSlot(pooled);
      pooled = undefined;
      rt.dispose();
      runtime = undefined;
    }
  }
}

async function evaluateExpressionNow(expr: string, input: ExpressionInput, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<{ value?: unknown; error?: string }> {
  if (!expr?.trim()) return { error: 'The expression is empty' };
  const source = `"use strict";
const __d = JSON.parse(${JSON.stringify(JSON.stringify(input ?? {}))});
const status = __d.status, headers = __d.headers || {}, body = __d.body, $ = __d.body, text = __d.text, vars = __d.vars || {};
JSON.stringify({ v: (function () { return (
${expr}
); })() });`;
  const r = await evaluateSourceNow(source, 'expression.js', opts, 'The expression');
  if (r.error !== undefined) return { error: r.error };
  return { value: r.value === undefined ? undefined : (JSON.parse(r.value) as { v?: unknown }).v };
}

/**
 * Render a Handlebars template with its data inside the script engine, in a context of its own: the template comes from a
 * workspace script (`tp.visualizer.set`), and Handlebars compiles it to JavaScript, so the compile and the render happen
 * where nothing reaches the process, `require`, files or the network. The engine is the embedded Handlebars (see
 * scripts/make-handlebars.cjs); the template and data go in as text/JSON, the page comes out as a string. A second of CPU,
 * 64 MB of heap, and the template, data and page sizes are capped. Answers the page, or the error.
 */
export function renderTemplateInThread(template: string, data: unknown, opts: { timeoutMs?: number; memoryMb?: number; maxTemplateBytes?: number; maxDataBytes?: number; maxOutputBytes?: number } = {}): Promise<{ html?: string; error?: string }> {
  return withEngine(() => renderTemplateNow(template, data, opts));
}

async function renderTemplateNow(template: string, data: unknown, opts: { timeoutMs?: number; memoryMb?: number; maxTemplateBytes?: number; maxDataBytes?: number; maxOutputBytes?: number } = {}): Promise<{ html?: string; error?: string }> {
  const maxTemplate = opts.maxTemplateBytes ?? 256 * 1024;
  const maxData = opts.maxDataBytes ?? 8 * 1024 * 1024;
  const maxOut = opts.maxOutputBytes ?? 8 * 1024 * 1024;
  if (typeof template !== 'string') return { error: 'The template is not text' };
  if (template.length > maxTemplate) return { error: `The template is longer than ${Math.round(maxTemplate / 1024)} KB` };
  let dataJson: string;
  try {
    dataJson = JSON.stringify(data ?? {}) ?? '{}';
  } catch (e) {
    return { error: `The data cannot be read: ${(e as Error).message}` };
  }
  if (dataJson.length > maxData) return { error: `The data is larger than ${Math.round(maxData / (1024 * 1024))} MB` };
  // 90 KB of source that only a visualizer template needs: read with the first one
  const { HANDLEBARS_SOURCE } = await import('./handlebars.generated.js');
  const mod = await getModule();
  const rt = getRuntime(mod);
  const timeoutMs = opts.timeoutMs ?? 1000;
  rt.setMemoryLimit((opts.memoryMb ?? 64) * 1024 * 1024);
  const deadline = Date.now() + timeoutMs;
  rt.setInterruptHandler(() => Date.now() > deadline);
  const vm = rt.newContext();
  try {
    const lib = vm.evalCode(HANDLEBARS_SOURCE, 'handlebars.js');
    if (lib.error) {
      lib.error.dispose();
      return { error: 'The template engine did not start' };
    }
    lib.value.dispose();
    const source = `"use strict";
const __d = JSON.parse(${JSON.stringify(JSON.stringify({ template, data: JSON.parse(dataJson) }))});
const __hb = globalThis.Handlebars.create();
__hb.registerHelper('json', function (v) { return JSON.stringify(v, null, 2); });
const __html = __hb.compile(__d.template, { strict: false })(__d.data === null || __d.data === undefined ? {} : __d.data);
JSON.stringify({ html: String(__html).slice(0, ${maxOut + 1}) });`;
    const r = vm.evalCode(source, 'visualizer.js');
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      const msg = typeof err === 'object' && err ? String((err as { message?: string }).message ?? JSON.stringify(err)) : String(err);
      return { error: /interrupted/i.test(msg) ? `The template took longer than ${timeoutMs} ms` : /out of memory/i.test(msg) ? `The template used more than ${opts.memoryMb ?? 64} MB of memory` : msg };
    }
    const json = vm.typeof(r.value) === 'string' ? vm.getString(r.value) : undefined;
    r.value.dispose();
    if (json === undefined) return { error: 'The template produced nothing that can be read' };
    const html = (JSON.parse(json) as { html?: string }).html ?? '';
    return html.length > maxOut ? { html: html.slice(0, maxOut), error: `The page was cut to ${maxOut.toLocaleString('en-US')} characters` } : { html };
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    if (rt.hasPendingJob()) {
      const j = rt.executePendingJobs();
      if (j.error) j.error.dispose();
    }
    rt.removeInterruptHandler();
    vm.dispose();
    if (rt.hasPendingJob()) {
      if (pooled) disposeSlot(pooled);
      pooled = undefined;
      rt.dispose();
      runtime = undefined;
    }
  }
}

/**
 * Run the body of a script metric (a function of `sample` that returns { score, reason?, items? }) in a fresh context of
 * the same engine, with the same walls as an `if:` expression: no tp API of the request scripts, no host functions (no
 * network, files, processes, require or import), only the sample passed in as JSON; a second of CPU, 32 MB of heap and
 * 64 KB of result by default. `tp.log(...)` keeps a few lines. Answers the value it returned, or the error (a syntax error,
 * a thrown error, a timeout, memory, a result that is too large).
 */
export function runMetricScriptInThread(code: string, sample: unknown, opts: { timeoutMs?: number; memoryMb?: number; maxOutputBytes?: number; options?: unknown } = {}): Promise<{ value?: unknown; error?: string; logs: string[] }> {
  const plain = withoutTypes(code);
  if (plain.error) return Promise.resolve({ error: plain.error, logs: [] });
  return withEngine(() => runMetricScriptNow(plain.code, sample, opts));
}

async function runMetricScriptNow(code: string, sample: unknown, opts: { timeoutMs?: number; memoryMb?: number; maxOutputBytes?: number; options?: unknown } = {}): Promise<{ value?: unknown; error?: string; logs: string[] }> {
  if (!code?.trim()) return { error: 'The script is empty', logs: [] };
  const mod = await getModule();
  const rt = getRuntime(mod);
  const timeoutMs = opts.timeoutMs ?? 1000;
  const maxOut = opts.maxOutputBytes ?? 64 * 1024;
  rt.setMemoryLimit((opts.memoryMb ?? 32) * 1024 * 1024);
  const deadline = Date.now() + timeoutMs;
  rt.setInterruptHandler(() => Date.now() > deadline);
  const vm = rt.newContext();
  try {
    const source = `"use strict";
const __d = JSON.parse(${JSON.stringify(JSON.stringify({ sample, options: opts.options ?? {} }))});
const __logs = [];
const __tp = { sample: __d.sample, options: __d.options, log: function () { if (__logs.length < 50) __logs.push(Array.prototype.map.call(arguments, String).join(' ').slice(0, 500)); } };
const __r = (function (sample, tp) {
${code}
}).call(undefined, __d.sample, __tp);
JSON.stringify({ v: __r === undefined ? null : __r, logs: __logs });`;
    const r = vm.evalCode(source, 'metric.js');
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      const msg = typeof err === 'object' && err ? `${(err as { name?: string }).name ?? 'Error'}: ${(err as { message?: string }).message ?? JSON.stringify(err)}` : String(err);
      return { error: /interrupted/i.test(msg) ? `The script took longer than ${timeoutMs} ms` : /out of memory/i.test(msg) ? `The script used more than ${opts.memoryMb ?? 32} MB of memory` : msg, logs: [] };
    }
    const json = vm.typeof(r.value) === 'string' ? vm.getString(r.value) : undefined;
    r.value.dispose();
    if (json === undefined) return { error: 'The script returned nothing that can be read', logs: [] };
    if (json.length > maxOut) return { error: `The script returned more than ${Math.round(maxOut / 1024)} KB`, logs: [] };
    const parsed = JSON.parse(json) as { v?: unknown; logs?: string[] };
    return { value: parsed.v, logs: parsed.logs ?? [] };
  } catch (e) {
    return { error: (e as Error).message, logs: [] };
  } finally {
    if (rt.hasPendingJob()) {
      const j = rt.executePendingJobs();
      if (j.error) j.error.dispose();
    }
    rt.removeInterruptHandler();
    vm.dispose();
    if (rt.hasPendingJob()) {
      if (pooled) disposeSlot(pooled);
      pooled = undefined;
      rt.dispose();
      runtime = undefined;
    }
  }
}

/*
 * The entry points the engine calls. Each goes to the runner of the call (a worker pool on a server) and, without one, runs the
 * engine in this thread (script-runner.ts).
 */
export function runScript(code: string, input: ScriptInput, opts: ScriptOptions = {}): Promise<ScriptOutput> {
  const r = currentScriptRunner();
  return r ? r.runScript(code, input, opts) : runScriptInThread(code, input, opts);
}
export function evaluateExpression(expr: string, input: ExpressionInput, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<{ value?: unknown; error?: string }> {
  const r = currentScriptRunner();
  return r ? r.evaluateExpression(expr, input, opts) : evaluateExpressionInThread(expr, input, opts);
}
export function renderTemplate(template: string, data: unknown, opts: Parameters<typeof renderTemplateInThread>[2] = {}): Promise<{ html?: string; error?: string }> {
  const r = currentScriptRunner();
  return r ? r.renderTemplate(template, data, opts) : renderTemplateInThread(template, data, opts);
}
export function runMetricScript(code: string, sample: unknown, opts: Parameters<typeof runMetricScriptInThread>[2] = {}): Promise<{ value?: unknown; error?: string; logs: string[] }> {
  const r = currentScriptRunner();
  return r ? r.runMetricScript(code, sample, opts) : runMetricScriptInThread(code, sample, opts);
}
