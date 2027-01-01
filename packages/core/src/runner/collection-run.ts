import type { AuthConfig, Collection, CollectionFolder, CollectionNode, RunSummary, SavedGraphQLRequest, SavedHttpRequest, TestCase, TestResult } from '../model/types.js';
import { ApsError } from '../errors.js';
import { sleep } from '../util/concurrency.js';
import { folderVariables, inheritedHeaders, joinScripts, withFolderDefaults, withInheritedHeaders } from './folder-defaults.js';
import { runTests, type RunEvent, type RunOptions } from './runner.js';
import type { DatasetRecord } from './datasets.js';
import { namesSetByScripts, scriptsOf, templatedText, templateVariables } from '@testpion/shared';

/** A runnable request in a collection, with its folder path and effective auth. */
export interface CollectionRequestRef {
  id: string;
  name: string;
  /** Folder names from the collection root to the request. */
  path: string[];
  node: SavedHttpRequest | SavedGraphQLRequest;
  auth?: AuthConfig;
  /** The folders around the request, outermost first. */
  folders: CollectionFolder[];
}

/**
 * Requests in collection order. `selection` holds folder and/or request ids (a folder selects everything
 * inside it); when empty, the whole collection is returned.
 */
export function collectionRequests(collection: Collection, selection?: string[]): CollectionRequestRef[] {
  const wanted = selection?.length ? new Set(selection) : undefined;
  const out: CollectionRequestRef[] = [];
  const walk = (nodes: CollectionNode[], path: string[], folders: CollectionFolder[], auth: AuthConfig | undefined, selected: boolean) => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        walk(n.items, [...path, n.name], [...folders, n], n.auth && n.auth.type !== 'inherit' ? n.auth : auth, selected || !!wanted?.has(n.id));
      } else if (!wanted || selected || wanted.has(n.id)) {
        const own = n.request.auth;
        out.push({ id: n.id, name: n.name, path, folders, node: n, auth: !own || own.type === 'inherit' ? auth : own });
      }
    }
  };
  walk(collection.items, [], [], collection.auth, false);
  return out;
}

/**
 * The setup a rerun of some requests needs: the earlier requests (collection order) whose scripts set a variable the
 * rerun ones use (`{{token}}` in their URL, headers, body, auth or assertions), and in turn what those need. A variable
 * a request's own scripts set, or one set by a request that runs anyway, needs nothing more. Returns request ids in
 * collection order, none of them in `selection`.
 */
export function rerunSetupRequests(collection: Collection, selection: string[]): string[] {
  const all = collectionRequests(collection);
  const sets = all.map((r) => namesSetByScripts(scriptsOf(r.node).join('\n')));
  const uses = all.map((r, i) => templateVariables(templatedText({ request: r.node.request, auth: r.auth, assertions: r.node.assertions })).filter((n) => !sets[i]!.has(n)));
  const running = new Set(collectionRequests(collection, selection).map((r) => r.id));
  const setup = new Set<string>();
  const queue = all.map((r, i) => (running.has(r.id) ? i : -1)).filter((i) => i >= 0);
  // for each variable the requests that set it, in collection order: "the latest one before this request" is a binary search, not a walk back
  const settersOf = new Map<string, number[]>();
  sets.forEach((names, i) => names.forEach((n) => (settersOf.get(n) ?? settersOf.set(n, []).get(n)!).push(i)));
  const latestBefore = (name: string, i: number): number => {
    const at = settersOf.get(name);
    if (!at) return -1;
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid]! < i) lo = mid + 1;
      else hi = mid;
    }
    return lo ? at[lo - 1]! : -1;
  };
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head]!;
    for (const name of uses[i]!) {
      // the latest request before this one that sets it
      const j = latestBefore(name, i);
      if (j < 0 || running.has(all[j]!.id) || setup.has(all[j]!.id)) continue;
      setup.add(all[j]!.id);
      queue.push(j);
    }
  }
  return all.filter((r) => setup.has(r.id)).map((r) => r.id);
}

/** The folders around a request, outermost first ([] for a top-level request or an unknown id). */
export function folderChain(collection: Collection, requestId: string): CollectionFolder[] {
  const find = (nodes: CollectionNode[], chain: CollectionFolder[]): CollectionFolder[] | undefined => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        const r = find(n.items, [...chain, n]);
        if (r) return r;
      } else if (n.id === requestId) return chain;
    }
    return undefined;
  };
  return find(collection.items, []) ?? [];
}

/** A folder of a collection and the folders around it (outer to inner). */
export function folderById(collection: Pick<Collection, 'items'>, id: string): { folder: CollectionFolder; parents: CollectionFolder[] } | undefined {
  const find = (nodes: CollectionNode[], parents: CollectionFolder[]): { folder: CollectionFolder; parents: CollectionFolder[] } | undefined => {
    for (const n of nodes) {
      if (n.kind !== 'folder') continue;
      const r = n.id === id ? { folder: n, parents } : find(n.items, [...parents, n]);
      if (r) return r;
    }
    return undefined;
  };
  return find(collection.items, []);
}

/** Folder variables of a chain as one map (inner folders win). */
export { folderVariables };

/** Convert a collection request into a test case the runner can execute. */
export function collectionRequestToTest(collection: Collection, ref: CollectionRequestRef, extra: { id?: string; name?: string; data?: DatasetRecord } = {}): TestCase {
  const base = {
    id: extra.id ?? ref.id,
    name: extra.name ?? [...ref.path, ref.name].join(' / '),
    location: [collection.name, ...ref.path, ref.name],
    // folder variables sit under the iteration's data row
    variables: ref.folders.some((f) => f.variables?.length) ? { ...folderVariables(ref.folders), ...(extra.data ?? {}) } : extra.data,
    assertions: ref.node.assertions,
    ...(extra.data ? { dataKeys: Object.keys(extra.data) } : {}),
  };
  // collection, folder (outer to inner) and request scripts run for GraphQL requests too, as in Postman
  const scripts = {
    preRequestScript: joinScripts(collection.preRequestScript, ...ref.folders.map((f) => f.preRequestScript), ref.node.preRequestScript),
    testScript: joinScripts(collection.testScript, ...ref.folders.map((f) => f.testScript), ref.node.testScript),
  };
  if (ref.node.kind === 'graphql') {
    const r = ref.node.request;
    return { ...base, ...scripts, type: 'graphql', endpoint: r.endpoint, query: r.query, graphqlVariables: r.variables, operationName: r.operationName, ...withFolderDefaults({ headers: r.headers, settings: r.settings }, collection, ref.folders), auth: ref.auth ?? r.auth, ...(r.connectionParams ? { connectionParams: r.connectionParams } : {}), ...(r.persistedQueries ? { persistedQueries: true } : {}), ...(r.subscriptionTransport === 'sse' ? { subscriptionTransport: 'sse' as const } : {}) };
  }
  return { ...base, ...scripts, type: 'http', request: withFolderDefaults({ ...ref.node.request, auth: ref.auth ?? { type: 'none' } }, collection, ref.folders) };
}

interface CollectionRunOptions extends Omit<RunOptions, 'tests' | 'concurrency' | 'setup' | 'teardown' | 'resume'> {
  collection: Collection;
  /** Folder and/or request ids; empty runs the whole collection. */
  selection?: string[];
  /** Defaults to the number of data rows, or 1. */
  iterations?: number;
  /** One row per iteration (`tp.iterationData`, and `{{column}}` in requests). Rows repeat when there are more iterations. */
  data?: DatasetRecord[];
  /** Pause between requests. */
  delayMs?: number;
  /** Safety limit on requests per iteration, so a `setNextRequest` loop can't run forever. Default: 1000, or four times the requests of the collection when it has more than 250. */
  maxRequestsPerIteration?: number;
  /**
   * The collection's gRPC calls and WebSocket / MQTT connections (see `collectionRealtimeTests`): they run
   * after its requests in every iteration, with the iteration's data row as variables.
   */
  realtime?: TestCase[];
  /**
   * The selection is a rerun of failed requests: the earlier requests they need (`rerunSetupRequests`, e.g. the one
   * whose script sets the token) run first as setup. Setup results are reported (`metadata.setup`, named `[setup] …`)
   * but do not count toward the run's totals.
   */
  rerun?: boolean;
}

/**
 * Run a collection like Postman's Collection Runner: requests run one at a time in order, variables set by
 * scripts carry over to later requests, `tp.execution.setNextRequest(name|id|null)` changes the order, and
 * each iteration gets one data row.
 */
export async function runCollection(opts: CollectionRunOptions): Promise<RunSummary> {
  const { collection, selection, data, delayMs = 0 } = opts;
  const setupIds = new Set(opts.rerun && selection?.length ? rerunSetupRequests(collection, selection) : []);
  const refs = collectionRequests(collection, setupIds.size ? [...selection!, ...setupIds] : selection);
  const realtime = opts.realtime ?? [];
  if (!refs.length && !realtime.length) throw new ApsError('ValidationError', 'Nothing to run: the selection has no requests');
  const iterations = Math.max(1, opts.iterations ?? (data?.length || 1));
  // (a collection of thousands of requests runs them all once; only a loop takes it past four times that)
  const maxSteps = opts.maxRequestsPerIteration ?? Math.max(1000, refs.length * 4);

  // the generator waits for each result before choosing the next request
  const waiters = new Map<string, (r: TestResult | undefined) => void>();
  const onEvent = (e: RunEvent) => {
    if (e.type === 'test-end') {
      waiters.get(e.result.id)?.(e.result);
      waiters.delete(e.result.id);
    }
    opts.onEvent?.(e);
  };
  // the run stopped (cancelled, bailed, its results file failed): a request not run never reports, so nothing waits
  // for it and no further request is chosen (else the run would wait forever for a result that does not come)
  let stopped = false;
  const onAbort = () => {
    stopped = true;
    for (const w of waiters.values()) w(undefined);
    waiters.clear();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const waitFor = (id: string) => new Promise<TestResult | undefined>((resolve) => (stopped || opts.signal?.aborted ? resolve(undefined) : waiters.set(id, resolve)));
  // setNextRequest takes a request id or name
  const indexById = new Map<string, number>();
  const indexByName = new Map<string, number>();
  refs.forEach((r, i) => {
    if (!indexById.has(r.id)) indexById.set(r.id, i);
    if (!indexByName.has(r.name)) indexByName.set(r.name, i);
  });
  const find = (target: string) => indexById.get(target) ?? indexByName.get(target) ?? -1;
  // any kind of request in any folder: a gRPC call or a connection runs where the collection shows it, right after the
  // request it follows there (`runAfter`; '' or none: before the first request). When that request is not part of this
  // run (a selection), it follows the nearest request before it that is.
  const order = refs.length ? collectionRequests(collection).map((r) => r.id) : [];
  const callsAfter = new Map<string, TestCase[]>();
  for (const t of realtime) {
    let at = (t as { runAfter?: string }).runAfter ?? '';
    for (let k = order.indexOf(at); at && !indexById.has(at); ) at = k > 0 ? order[--k]! : '';
    const list = callsAfter.get(at);
    if (list) list.push(t);
    else callsAfter.set(at, [t]);
  }

  const tests = async function* (): AsyncGenerator<TestCase> {
    let first = true;
    for (let it = 0; it < iterations; it++) {
      const row = data?.length ? data[it % data.length] : undefined;
      const seen = new Map<string, number>();
      let i = 0;
      let steps = 0;
      /** Run the calls placed after a request (or before the first one); false: the run stopped. */
      const calls = async function* (after: string): AsyncGenerator<TestCase, boolean> {
        for (const t of callsAfter.get(after) ?? []) {
          if (stopped || opts.signal?.aborted) return false;
          if (++steps > maxSteps) throw new ApsError('ValidationError', `Stopped iteration ${it + 1}: more than ${maxSteps} requests — check for a setNextRequest loop`);
          if (!first && delayMs > 0) await sleep(delayMs, opts.signal).catch(() => undefined);
          first = false;
          const n = (seen.get(t.id!) ?? 0) + 1;
          seen.set(t.id!, n);
          const id = `${t.id}@${it + 1}${n > 1 ? `#${n}` : ''}`;
          const done = waitFor(id);
          yield { ...t, id, name: iterations > 1 ? `#${it + 1} ${t.name}` : t.name, variables: row ? { ...(t.variables ?? {}), ...row } : t.variables, ...(row ? { dataKeys: [...(t.dataKeys ?? []), ...Object.keys(row)] } : {}) };
          if (!(await done)) return false;
        }
        return true;
      };
      if (!(yield* calls(''))) return;
      while (i < refs.length) {
        if (stopped || opts.signal?.aborted) return;
        if (++steps > maxSteps) throw new ApsError('ValidationError', `Stopped iteration ${it + 1}: more than ${maxSteps} requests — check for a setNextRequest loop`);
        if (!first && delayMs > 0) await sleep(delayMs, opts.signal).catch(() => undefined);
        first = false;
        const ref = refs[i]!;
        const n = (seen.get(ref.id) ?? 0) + 1;
        seen.set(ref.id, n);
        const id = `${ref.id}@${it + 1}${n > 1 ? `#${n}` : ''}`;
        const label = `${setupIds.has(ref.id) ? '[setup] ' : ''}${[...ref.path, ref.name].join(' / ')}`;
        const done = waitFor(id);
        yield collectionRequestToTest(collection, ref, { id, name: iterations > 1 ? `#${it + 1} ${label}` : label, data: row });
        const result = await done;
        if (!result) return;
        if (!(yield* calls(ref.id))) return;
        const next = result.metadata?.nextRequest;
        if (next === null) break; // setNextRequest(null): end this iteration
        if (typeof next === 'string') {
          const j = find(next);
          i = j >= 0 ? j : refs.length; // unknown name ends the iteration, like Postman
        } else i++;
      }
    }
  };

  try {
    return await runTests({
      ...opts,
      name: opts.name,
      tests: tests(),
      concurrency: 1,
      ...(setupIds.size ? { isSetup: (id: string) => setupIds.has(id.replace(/@\d+(#\d+)?$/, '')) } : {}),
      onEvent,
      onStop: () => {
        onAbort();
        opts.onStop?.();
      },
    });
  } finally {
    // the caller's signal (the app's AbortController) must not keep a finished run reachable
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
