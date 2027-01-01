import type { Collection, HttpRequestSpec, RunSummary, TestResult } from '../model/types.js';
import { CookieJar } from '../cookies/cookie-jar.js';
import type { VariableScope } from '../vars/variables.js';
import type { FlowLoadScenario } from './flow-load.js';
import type { ExecServices } from '../runner/execute.js';
import { collectionRequests, runCollection } from '../runner/collection-run.js';
import { folderVariables, withFolderDefaults } from '../runner/folder-defaults.js';
import { ApsError } from '../errors.js';
import type { LoadTarget } from './load.js';
import { rowScope } from './feed.js';

/**
 * A collection (or some folders / requests of it) as a load-test target: each virtual user sends its
 * HTTP and GraphQL requests in order, again and again, with what the collection and its folders
 * give them: authorization, headers, settings and variables.
 *
 * Scripts don't run under load unless asked (`collectionScriptScenario` below runs them for every user and
 * says what they cost). A `warmUp` pass runs the
 * selection once like the Collection Runner first, with scripts, so values they set (a login token, an
 * id) are in the variables the load test uses. Variables are resolved once, before the load starts; with
 * `rows` (a data feed, load/feed.ts) once more for each row, the row's fields being variables.
 */
export async function collectionLoadTarget(opts: {
  collection: Collection;
  selection?: string[];
  services: ExecServices;
  warmUp?: boolean;
  rows?: Array<Record<string, unknown>>;
  signal?: AbortSignal;
}): Promise<{ target: Extract<LoadTarget, { kind: 'sequence' }>; warmUp?: RunSummary; unresolved: string[] }> {
  const { collection, services } = opts;
  const refs = collectionRequests(collection, opts.selection);
  if (!refs.length) throw new ApsError('ConfigurationError', 'Nothing to load-test: the selection has no requests');
  let warmUp: RunSummary | undefined;
  if (opts.warmUp) warmUp = await runCollection({ name: `${collection.name} (warm-up)`, collection, selection: opts.selection, services, signal: opts.signal, traceMode: 'none' });

  const vars = services.vars.clone();
  const missing = new Set<string>();
  const resolved = (ref: (typeof refs)[number], scope: typeof services.vars): HttpRequestSpec => {
    const n = ref.node;
    // the folders' variables are this request's only
    const own = folderVariables(ref.folders);
    const vars = Object.keys(own).length ? scope.clone() : scope;
    if (vars !== scope) vars.setScope('request', own);
    let spec: HttpRequestSpec;
    if (n.kind === 'graphql') {
      const g = n.request;
      const variables = typeof g.variables === 'string' ? (g.variables.trim() ? JSON.parse(vars.resolve(g.variables)) : undefined) : g.variables;
      spec = {
        method: 'POST',
        url: g.endpoint,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }, ...(g.headers ?? [])],
        body: { type: 'json', content: JSON.stringify({ query: g.query, variables, operationName: g.operationName }) },
        auth: ref.auth ?? g.auth,
        ...(g.settings ? { settings: g.settings } : {}),
      };
    } else spec = { ...n.request, auth: ref.auth ?? n.request.auth };
    const out = vars.resolveDeep(withFolderDefaults(spec, collection, ref.folders));
    if (vars !== scope) for (const name of vars.unresolved) missing.add(name);
    return out;
  };
  const scopes = opts.rows?.map((row) => rowScope(services.vars, row));
  // with rows the request as written has the rows' variables in it: the first row's stands for it
  const requests = refs.map((ref) => {
    const variants = scopes?.map((s) => resolved(ref, s));
    return { name: [...ref.path, ref.name].join(' / '), request: variants?.[0] ?? resolved(ref, vars), ...(variants ? { variants } : {}) };
  });
  const unresolved = new Set<string>([...(scopes ? scopes.flatMap((s) => [...s.unresolved]) : vars.unresolved), ...missing]);
  return { target: { kind: 'sequence', name: collection.name, requests }, warmUp, unresolved: [...unresolved] };
}

/**
 * A collection as a load scenario with its scripts: every virtual user runs the selection like the Collection Runner
 * does (pre-request and test scripts, checks, `setNextRequest`), again and again, with its own variables and cookies.
 * What a script sets (a token) stays for that user's later passes. Each request reports the time its scripts and
 * checks took beside the request's own time, so the results can say what the scripts cost.
 */
export function collectionScriptScenario(opts: { collection: Collection; selection?: string[]; services: ExecServices }): FlowLoadScenario {
  const { collection, services } = opts;
  const refs = collectionRequests(collection, opts.selection);
  if (!refs.length) throw new ApsError('ConfigurationError', 'Nothing to load-test: the selection has no requests');
  const steps = [...new Set(refs.map((ref) => [...ref.path, ref.name].join(' / ')))];
  const urls = refs
    .map((ref) => (ref.node.kind === 'graphql' ? ref.node.request.endpoint : ref.node.request.url))
    .filter((u): u is string => typeof u === 'string' && !!u)
    .map((u) => services.vars.resolve(u))
    // a value only a script sets is not known yet: the host is what the safeguards look at
    .map((u) => (/^\{\{/.test(u) ? u : u.replace(/\{\{\s*([^}]+?)\s*\}\}/g, '$1')));
  const users = new Map<number, { vars: VariableScope; jar: CookieJar }>();
  return {
    steps,
    urls,
    scripts: true,
    iterate: async (vu, signal, row) => {
      let user = users.get(vu);
      if (!user) users.set(vu, (user = { vars: services.vars.clone(), jar: new CookieJar() }));
      for (const [k, v] of Object.entries(row ?? {})) user.vars.set(k, v, 'runtime');
      const got: TestResult[] = [];
      const data = row?.$row && typeof row.$row === 'object' ? [row.$row as Record<string, unknown>] : undefined;
      const summary = await runCollection({
        name: collection.name,
        collection,
        selection: opts.selection,
        services: { ...services, vars: user.vars, cookieJar: user.jar, persistVariable: undefined, pinned: undefined },
        ...(data ? { data } : {}),
        signal,
        traceMode: 'none',
        onEvent: (e) => void (e.type === 'test-end' && got.push(e.result)),
      });
      return {
        ok: summary.failed + summary.errors === 0 && !summary.cancelled,
        ms: summary.durationMs,
        steps: got.map((r) => {
          const st = (r.metadata as { status?: unknown } | undefined)?.status;
          const problem = r.status === 'failed' || r.status === 'error' ? (r.error?.message ?? r.checks.find((c) => !c.passed)?.message) : undefined;
          return {
            name: r.name,
            status: r.status,
            ms: r.latencyMs ?? r.durationMs,
            ...(typeof st === 'number' ? { httpStatus: st } : {}),
            ...(problem ? { problem } : {}),
            ...(r.latencyMs !== undefined ? { scriptMs: Math.max(0, r.durationMs - r.latencyMs) } : {}),
          };
        }),
      };
    },
  };
}
