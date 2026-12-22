/**
 * A flow file as a load-test scenario: each virtual user runs the whole flow again and again (its steps with their
 * dependsOn, extracts, blocks and checks, its own variables and a cookie jar per user), and the load test counts every
 * step as a request of its own (per step: requests, errors, latency) and every run of the flow as an iteration (how
 * many, how many failed, how long they took). The steps' hosts go through the load safeguards before the test starts.
 */
import { isAbsolute, resolve } from 'node:path';
import { ResourceCache } from '../protocols/http/page-resources.js';
import type { TestCase } from '../model/types.js';
import { ApsError } from '../errors.js';
import { isInside } from '../storage/fsutil.js';
import { samplerOf } from '../runner/samplers.js';
import type { ExecServices } from '../runner/execute.js';
import { loadFlowSteps, runFlowOnce } from '../runner/flow-data-run.js';
import { CookieJar } from '../cookies/cookie-jar.js';
import { hasLoadChoices, iterationSteps, newUserLoadState, stepLocks, stepWaits, transactionsOf, type UserLoadState } from '../runner/load-keys.js';

export interface FlowLoadStepResult {
  name: string;
  status: string;
  ms: number;
  httpStatus?: number;
  /** A step that sends nothing (a delay, set, log, condition, assert or script step): it keeps its row, and stays out of the test's request numbers unless it failed. */
  logic?: true;
  /** A failed step: its error, else its first failing check. */
  problem?: string;
  /** A collection with its scripts: the time the request's scripts and checks took, beside `ms`. */
  scriptMs?: number;
  /** A page with its resources (`resources:`): what was fetched, and what the cache saved. */
  resources?: { fetched: number; notModified: number; fromCache: number; failed: number; bytes: number };
  /** A WebSocket, Socket.IO, MQTT or Kafka step: connecting, the first message after the first send, and the messages each way. */
  realtime?: { connectMs?: number; messageMs?: number; sent: number; received: number };
}

/** What the load engine runs for a flow target. */
export interface FlowLoadScenario {
  /** The steps, in file order (the per-step rows). */
  steps: string[];
  /** Groups of steps timed and reported as one row each (`load: { transaction }`). */
  transactions?: Array<{ name: string; steps: string[] }>;
  /** The URLs the steps send to, resolved as far as the variables allow (for the safeguards). */
  urls: string[];
  /** A collection run with its scripts (the rows are requests, the runs passes through the collection). */
  scripts?: true;
  /** Several scenarios behind this one (load/scenarios.ts): their names and shares; each run says which it was. */
  scenarios?: Array<{ name: string; share: number }>;
  order?: 'together' | 'sequence';
  /** The test starts now and lasts this long (scenarios in sequence share out the time). */
  begin?(totalSec: number): void;
  /**
   * One run of the flow for virtual user `vu`. `row`: the run's own variables: `$user` (1, 2, …), `$iteration` (this
   * user's 1st, 2nd … run) and, with a data feed, the row's fields, `$row` and `$index`.
   */
  iterate(vu: number, signal: AbortSignal, row?: Record<string, unknown>): Promise<{ ok: boolean; ms: number; steps: FlowLoadStepResult[]; scenario?: number }>;
}

/** The flow file of a load target: inside `testsDir` (relative paths; absolute ones must be inside it too). */
export function flowLoadFile(file: string, testsDir: string): string {
  const abs = isAbsolute(file) ? file : resolve(testsDir, file.replace(/^tests[\\/]/, ''));
  if (!isInside(testsDir, abs)) throw new ApsError('ValidationError', `The load test's flow file must be inside tests/: ${file}`);
  return abs;
}

/** Step types that send nothing: a think time (`delay`) or the flow's own logic. Their time is not a response time. */
const LOGIC_STEPS: ReadonlySet<string> = new Set(['delay', 'set', 'log', 'condition', 'assert', 'script']);

/** The URL a step sends to, if it is an HTTP-like step. */
function urlOf(t: TestCase): string | undefined {
  const x = t as unknown as { url?: unknown; endpoint?: unknown; request?: { url?: unknown } };
  const u = x.url ?? x.endpoint ?? x.request?.url;
  return typeof u === 'string' && u ? u : undefined;
}

/** A flow file as a load scenario with the services' variables (each iteration starts from a copy of them). */
export async function flowLoadScenario(o: { file: string; services: ExecServices; stepConcurrency?: number; generators?: number; freshUsers?: boolean }): Promise<FlowLoadScenario> {
  const tests = await loadFlowSteps(o.file);
  // the output: is not needed under load (nobody reads it): never read the file per iteration
  const output = null;
  const names = tests.map((t) => t.name);
  const urls = tests
    .map(urlOf)
    .filter((u): u is string => !!u)
    .map((u) => o.services.vars.resolve(u))
    // the steps on the sampler contract say where they send themselves (a database, a TCP address)
    .concat(tests.flatMap((t) => samplerOf(t.type)?.targets?.(t, (text) => o.services.vars.resolve(text)) ?? []))
    // a value only a step extracts ({{id}}) is not known yet: the host is what the safeguards look at
    .map((u) => (/^\{\{/.test(u) ? u : u.replace(/\{\{\s*([^}]+?)\s*\}\}/g, '$1')));
  const jars = new Map<number, CookieJar>();
  // pages with their resources: a cache for each user, like its cookies
  const caches = tests.some((t) => t.type === 'http' && t.resources) ? new Map<number, ResourceCache>() : undefined;
  // the steps' load: keys (runner/load-keys.ts): which steps a run has, locks across the users, transactions
  const choices = hasLoadChoices(tests);
  const once = tests.filter((t) => t.load?.once).map((t) => t.name);
  const users = new Map<number, UserLoadState & { carry?: Record<string, unknown> }>();
  /** When the test ends (performance clock), once it began: the steps' waits stop there. */
  let endsAt: number | undefined;
  const services: ExecServices = { ...o.services, ...(tests.some((t) => t.load?.lock) ? { stepLock: stepLocks() } : {}), ...(tests.some((t) => t.load?.rate || t.load?.together) ? { stepWait: stepWaits(o.generators, () => endsAt) } : {}) };
  const transactions = transactionsOf(tests);
  return {
    steps: names,
    ...(transactions.length ? { transactions } : {}),
    urls,
    begin: (totalSec) => void (endsAt = performance.now() + totalSec * 1000),
    iterate: async (vu, signal, row) => {
      let jar = jars.get(vu);
      // a new visitor each run: no cookies, nothing cached
      if (!jar || o.freshUsers) jars.set(vu, (jar = new CookieJar()));
      let cache = caches?.get(vu);
      if (caches && (!cache || o.freshUsers)) caches.set(vu, (cache = new ResourceCache()));
      let state = users.get(vu);
      if (choices && !state) users.set(vu, (state = newUserLoadState()));
      if (state) state.runs++;
      // a once step runs until it has passed; what that run left in the variables (a token) is where later runs start
      const learning = !!state && once.length > 0 && !state.onceDone;
      const r = await runFlowOnce({ file: o.file, tests: state ? iterationSteps(tests, state) : tests, output, services: cache ? { ...services, resourceCache: cache } : services, ...(row || state?.carry ? { inputs: { ...state?.carry, ...row } } : {}), keepRuntime: learning, signal, concurrency: o.stepConcurrency ?? 4, cookieJar: jar, name: 'load iteration' });
      if (learning && once.every((n) => r.steps.some((s) => s.name === n && s.status === 'passed'))) {
        state!.onceDone = true;
        state!.carry = Object.fromEntries(Object.entries(r.runtime ?? {}).filter(([k]) => !row || !(k in row)));
      }
      return {
        ok: r.status === 'passed',
        ms: r.durationMs,
        steps: r.steps.map((s) => {
          const st = (s.metadata as { status?: unknown } | undefined)?.status;
          const problem = s.status === 'failed' || s.status === 'error' ? (s.error?.message ?? s.checks.find((c) => !c.passed)?.message) : undefined;
          const res = (s.metadata as { resources?: FlowLoadStepResult['resources'] } | undefined)?.resources;
          const m = s.metadata as { mode?: unknown; connectMs?: number; messageMs?: number; sent?: number; received?: number } | undefined;
          const rt = m && typeof m.mode === 'string' && typeof m.received === 'number' ? { connectMs: m.connectMs, messageMs: m.messageMs, sent: m.sent ?? 0, received: m.received } : undefined;
          return { name: s.name, status: s.status, ms: s.latencyMs ?? s.durationMs, ...(LOGIC_STEPS.has(s.type) ? { logic: true as const } : {}), ...(typeof st === 'number' ? { httpStatus: st } : {}), ...(problem ? { problem } : {}), ...(res ? { resources: res } : {}), ...(rt ? { realtime: rt } : {}) };
        }),
      };
    },
  };
}
